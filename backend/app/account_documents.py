"""Account PDF upload, ingestion, and retrieval backed by Supabase."""
from __future__ import annotations

import hashlib
import logging
import math
import os
import tempfile
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from uuid import uuid4

from .account_data import (
    AccountDataConflict,
    AccountDataError,
    AccountDataNotFound,
    AccountDataUnavailable,
    SupabaseUserData,
)
from .auth import AccountPrincipal
from .chunking import chunk_pages
from .config import settings
from .embeddings import EmbeddingError, embed_documents, embed_query
from .pdf_processing import PdfProcessingError, extract_pages

log = logging.getLogger("rag.account_documents")
BATCH_SIZE = 16
PROCESSING_STALE_SECONDS = 10 * 60


def public_document(document: dict[str, Any]) -> dict[str, Any]:
    fields = (
        "id",
        "name",
        "size_bytes",
        "status",
        "progress",
        "pages",
        "chunks",
        "embedding_provider",
        "error",
        "created_at",
        "updated_at",
    )
    result = {key: document[key] for key in fields if key in document}
    if "size_bytes" in document:
        result["size"] = document["size_bytes"]
    if "created_at" in document:
        result["uploaded_at"] = document["created_at"]
    return result


def _request_stale_before() -> str:
    return (
        datetime.now(timezone.utc)
        - timedelta(seconds=PROCESSING_STALE_SECONDS)
    ).isoformat()


def start_account_pdf(
    data: SupabaseUserData,
    *,
    request_id: str,
    name: str,
    content: bytes,
) -> tuple[dict[str, Any], bool]:
    """Create or safely resume the idempotent upload; return whether to process."""
    digest = hashlib.sha256(content).hexdigest()
    existing = data.find_document_by_request(request_id)
    created = False
    if existing is None:
        document_id = str(uuid4())
        storage_path = f"{data.principal.user_id}/{document_id}.pdf"
        row = {
            "id": document_id,
            "request_id": request_id,
            "name": name,
            "storage_path": storage_path,
            "content_sha256": digest,
            "content_type": "application/pdf",
            "size_bytes": len(content),
            "status": "uploading",
            "progress": 0,
            "embedding_provider": settings.EMBEDDING_PROVIDER,
        }
        try:
            existing = data.create_document(row)
            created = True
        except AccountDataConflict:
            existing = data.find_document_by_request(request_id)
            if existing is None:
                raise

    saved_digest = existing.get("content_sha256")
    if saved_digest is None:
        stored = data.download_pdf(existing["storage_path"])
        saved_digest = hashlib.sha256(stored).hexdigest()
        if saved_digest != digest:
            raise AccountDataConflict(
                "This upload request ID was already used for a different PDF."
            )
        data.update_document(existing["id"], {"content_sha256": saved_digest})
        existing["content_sha256"] = saved_digest
    elif saved_digest != digest:
        raise AccountDataConflict(
            "This upload request ID was already used for a different PDF."
        )

    status = existing.get("status")
    if status == "ready":
        return existing, False
    if status == "deleting":
        raise AccountDataConflict("This document is being deleted.")
    if status == "processing":
        stale = data.claim_document_processing(
            existing["id"],
            "eq.processing",
            updated_before=_request_stale_before(),
        )
        if stale is None:
            return existing, False
        return stale, True

    data.upload_pdf(existing["storage_path"], content, upsert=not created)
    claimed = data.claim_document_processing(
        existing["id"],
        "in.(uploading,failed)",
    )
    if claimed is None:
        latest = data.get_document(existing["id"])
        return latest, False
    return claimed, True


def retry_account_pdf(
    data: SupabaseUserData, document_id: str
) -> tuple[dict[str, Any], bool]:
    document = data.get_document(document_id)
    status = document.get("status")
    if status in ("uploading", "failed"):
        claimed = data.claim_document_processing(
            document_id, f"eq.{status}"
        )
    elif status == "processing":
        claimed = data.claim_document_processing(
            document_id,
            "eq.processing",
            updated_before=_request_stale_before(),
        )
    else:
        claimed = None

    if claimed is None:
        latest = data.get_document(document_id)
        if latest.get("status") == "ready":
            raise AccountDataConflict("This document is already ready.")
        if latest.get("status") == "deleting":
            raise AccountDataConflict("This document is being deleted.")
        raise AccountDataConflict(
            "This document is already processing or is not ready to retry."
        )
    return claimed, True


def delete_account_pdf(data: SupabaseUserData, document_id: str) -> None:
    document = data.get_document(document_id)
    marked = data.update_document(
        document_id,
        {"status": "deleting", "error": None},
    )
    if marked is None:
        raise AccountDataNotFound("The requested document was not found.")
    data.delete_pdf(document["storage_path"])
    if not data.delete_document_record(document_id):
        raise AccountDataNotFound("The requested document was not found.")


class _AccountProgress:
    def __init__(
        self, data: SupabaseUserData, document_id: str, attempt_id: str
    ):
        self.data = data
        self.document_id = document_id
        self.attempt_id = attempt_id
        self.last = 0

    def report(self, progress: int) -> None:
        progress = max(0, min(99, progress))
        if progress - self.last < 2:
            return
        updated = self.data.update_document(
            self.document_id,
            {"progress": progress},
            status_filter="eq.processing",
            attempt_id=self.attempt_id,
        )
        if updated:
            self.last = progress


def process_account_pdf(
    principal: AccountPrincipal, document_id: str, attempt_id: str
) -> None:
    """Ingest into durable account chunks; Chroma is not an account authority."""
    temp_path: Optional[str] = None
    try:
        data = SupabaseUserData(principal)
        document = data.get_document(document_id)
        if (
            document.get("status") != "processing"
            or document.get("processing_attempt_id") != attempt_id
        ):
            return

        data.delete_chunks(document_id)
        pdf_content = data.download_pdf(document["storage_path"])
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as temp:
            temp.write(pdf_content)
            temp_path = temp.name
        del pdf_content

        progress = _AccountProgress(data, document_id, attempt_id)
        pages = extract_pages(
            temp_path,
            on_page_processed=lambda completed, total: progress.report(
                int(10 * completed / total) if total else 1
            ),
        )
        data.update_document(
            document_id,
            {"progress": 10, "pages": len(pages)},
            status_filter="eq.processing",
            attempt_id=attempt_id,
        )
        chunks = chunk_pages(
            pages,
            settings.CHUNK_SIZE,
            settings.CHUNK_OVERLAP,
            on_page_chunked=lambda completed, total: progress.report(
                10 + int(10 * completed / total) if total else 10
            ),
        )
        del pages
        if not chunks:
            raise PdfProcessingError("No readable text was found in this PDF.")

        for offset in range(0, len(chunks), BATCH_SIZE):
            current = data.get_document(document_id)
            if (
                current.get("status") != "processing"
                or current.get("processing_attempt_id") != attempt_id
            ):
                return
            batch = chunks[offset : offset + BATCH_SIZE]
            vectors = embed_documents([chunk["text"] for chunk in batch])
            if len(vectors) != len(batch):
                raise EmbeddingError("The embedding service returned an invalid result.")
            if not vectors or not vectors[0]:
                raise EmbeddingError("The embedding service returned an invalid result.")
            dimensions = len(vectors[0])
            rows = []
            for index, (chunk, vector) in enumerate(zip(batch, vectors), start=offset):
                if len(vector) != dimensions or any(
                    not math.isfinite(float(value)) for value in vector
                ):
                    raise EmbeddingError("The embedding service returned an invalid result.")
                rows.append(
                    {
                        "chunk_index": index,
                        "page": chunk["page"],
                        "content": chunk["text"],
                        "embedding": [float(value) for value in vector],
                    }
                )
            data.insert_chunks(document_id, attempt_id, rows)
            completed = min(offset + len(batch), len(chunks))
            progress.report(20 + int(79 * completed / len(chunks)))
            del batch, vectors, rows

        current = data.get_document(document_id)
        if (
            current.get("status") != "processing"
            or current.get("processing_attempt_id") != attempt_id
        ):
            return
        ready = data.update_document(
            document_id,
            {
                "status": "ready",
                "progress": 100,
                "chunks": len(chunks),
                "error": None,
            },
            status_filter="eq.processing",
            attempt_id=attempt_id,
        )
        if ready:
            log.info(
                "Account document %s is ready with %s persisted chunks",
                document_id,
                len(chunks),
            )
    except Exception as exc:
        log.error(
            "Account document %s processing failed (%s)",
            document_id,
            type(exc).__name__,
        )
        try:
            data = SupabaseUserData(principal)
            data.update_document(
                document_id,
                {
                    "status": "failed",
                    "error": "The PDF could not be processed. Retry processing.",
                },
                status_filter="eq.processing",
                attempt_id=attempt_id,
            )
        except AccountDataError as status_error:
            log.warning(
                "Could not persist failed status for account document %s (%s)",
                document_id,
                type(status_error).__name__,
            )
    finally:
        if temp_path:
            try:
                os.unlink(temp_path)
            except OSError:
                log.warning("Could not remove temporary PDF for %s", document_id)


def _validated_vector(value: Any, dimensions: int) -> list[float]:
    if not isinstance(value, list) or len(value) != dimensions:
        raise AccountDataUnavailable("A stored document embedding is invalid.")
    vector: list[float] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise AccountDataUnavailable("A stored document embedding is invalid.")
        number = float(item)
        if not math.isfinite(number):
            raise AccountDataUnavailable("A stored document embedding is invalid.")
        vector.append(number)
    return vector


def retrieve_account_chunks(
    data: SupabaseUserData,
    document_id: str,
    query: str,
    top_k: Optional[int] = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    document = data.get_document(document_id)
    if document.get("status") != "ready":
        raise AccountDataConflict("The selected PDF is not ready yet.")
    if document.get("embedding_provider") != settings.EMBEDDING_PROVIDER:
        raise AccountDataConflict(
            "The selected PDF uses an incompatible embedding model."
        )

    query_vector = embed_query(query)
    dimensions = len(query_vector)
    if dimensions == 0:
        raise AccountDataUnavailable("The embedding service returned an invalid query.")
    query_vector = _validated_vector(query_vector, dimensions)
    attempt_id = document.get("processing_attempt_id")
    if not isinstance(attempt_id, str) or not attempt_id:
        raise AccountDataUnavailable("The document processing state is invalid.")
    stored = data.list_chunks(document_id, attempt_id)
    ranked: list[tuple[float, dict[str, Any]]] = []
    query_norm = math.sqrt(sum(value * value for value in query_vector))
    if query_norm == 0:
        raise AccountDataUnavailable("The embedding service returned an invalid query.")

    for row in stored:
        vector = _validated_vector(row.get("embedding"), dimensions)
        norm = math.sqrt(sum(value * value for value in vector))
        if norm == 0:
            continue
        similarity = sum(a * b for a, b in zip(query_vector, vector)) / (
            query_norm * norm
        )
        ranked.append(
            (
                similarity,
                {
                    "source": document["name"],
                    "text": row.get("content", ""),
                    "page": row.get("page"),
                    "chunk_index": row.get("chunk_index"),
                },
            )
        )

    count = max(1, min(top_k or settings.TOP_K, 20))
    ranked.sort(key=lambda item: item[0], reverse=True)
    return document, [item for _, item in ranked[:count]]
