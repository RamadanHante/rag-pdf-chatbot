"""Document ingestion pipeline (SRS 8.1). Runs in a background task."""
import logging
import threading
from contextlib import contextmanager

from . import vectorstore
from .chunking import chunk_pages
from .config import settings
from .embeddings import EmbeddingError, embed_documents
from .pdf_processing import PdfProcessingError, extract_pages
from .storage import FAILED, READY, DocumentStore

log = logging.getLogger("rag.ingest")
BATCH = 16
_ingestion_lock = threading.Lock()


@contextmanager
def ingestion_lock():
    with _ingestion_lock:
        yield


class _ProgressReporter:
    def __init__(self, store: DocumentStore, doc_id: str, minimum_delta: int = 2):
        self.store = store
        self.doc_id = doc_id
        self.minimum_delta = max(1, minimum_delta)
        initial = store.get(doc_id)
        self.last_persisted = initial["progress"] if initial else 0

    def report(self, progress: int) -> None:
        progress = max(0, min(progress, 99))
        if progress - self.last_persisted < self.minimum_delta:
            return
        if self.store.update(self.doc_id, progress=progress):
            self.last_persisted = progress


def ingest_document(store: DocumentStore, doc_id: str) -> None:
    with ingestion_lock():
        _ingest_document(store, doc_id)


def _ingest_document(store: DocumentStore, doc_id: str) -> None:
    doc = store.get(doc_id)
    if not doc:
        return

    progress_reporter = _ProgressReporter(store, doc_id)

    try:
        log.info("Starting ingestion for document %s", doc_id)
        pages = extract_pages(
            store.pdf_path(doc_id),
            on_page_processed=lambda completed, total: progress_reporter.report(
                int(15 * completed / total) if total else 0
            ),
        )
        store.update(doc_id, progress=15, pages=len(pages))
        log.info("Extracted %s pages from document %s", len(pages), doc_id)

        chunks = chunk_pages(
            pages,
            settings.CHUNK_SIZE,
            settings.CHUNK_OVERLAP,
            on_page_chunked=lambda completed, total: progress_reporter.report(
                15 + int(10 * completed / total) if total else 15
            ),
        )
        del pages
        if not chunks:
            raise PdfProcessingError("No readable text was found in this PDF.")
        progress_reporter.report(25)
        log.info("Created %s chunks for document %s", len(chunks), doc_id)

        for i in range(0, len(chunks), BATCH):
            batch_chunks = chunks[i : i + BATCH]
            batch_texts = [chunk["text"] for chunk in batch_chunks]
            vectors = embed_documents(batch_texts)
            # Document may have been removed while processing.
            if not store.get(doc_id):
                return
            vectorstore.add_chunks(
                doc["collection"], doc_id, doc["name"], batch_chunks, vectors
            )
            completed_chunks = min(i + BATCH, len(chunks))
            progress_reporter.report(
                25 + int(74 * completed_chunks / len(chunks))
            )
            del batch_chunks, batch_texts, vectors

        # Document may have been removed while processing.
        if not store.get(doc_id):
            return
        if store.update(doc_id, status=READY, progress=100, chunks=len(chunks), error=None):
            log.info("Document %s is ready with %s indexed chunks", doc_id, len(chunks))
    except (PdfProcessingError, EmbeddingError) as exc:
        log.exception("Document %s ingestion failed", doc_id)
        _fail(store, doc, str(exc))
    except Exception:
        log.exception("Ingestion failed for %s", doc_id)
        _fail(store, doc, "Something went wrong while processing this PDF. Please try again.")


def _fail(store: DocumentStore, doc: dict, message: str) -> None:
    try:
        vectorstore.delete_document(doc["collection"], doc["id"])
    except Exception:
        log.exception("Could not remove partial vectors for failed document %s", doc["id"])
    try:
        store.update(doc["id"], status=FAILED, error=message)
    except Exception:
        log.exception("Could not persist failed status for document %s", doc["id"])
