import hashlib
import sys
import unittest
import uuid
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import account_documents
from app.account_data import AccountDataConflict
from app.auth import AccountPrincipal
from app.config import settings


USER_ID = str(uuid.UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))


class UploadStore:
    def __init__(self):
        self.principal = AccountPrincipal(USER_ID, "verified-token")
        self.documents = {}
        self.uploads = []
        self.claims = 0

    def find_document_by_request(self, request_id):
        return next(
            (
                document
                for document in self.documents.values()
                if document["request_id"] == request_id
            ),
            None,
        )

    def create_document(self, row):
        document = {
            **row,
            "owner_id": USER_ID,
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "processing_attempt_id": str(uuid.uuid4()),
        }
        self.documents[document["id"]] = document
        return document

    def upload_pdf(self, storage_path, content, *, upsert):
        self.uploads.append((storage_path, content, upsert))

    def claim_document_processing(
        self, document_id, allowed_status, *, updated_before=None
    ):
        document = self.documents[document_id]
        if document["status"] not in ("uploading", "failed"):
            return None
        self.claims += 1
        document.update(
            status="processing",
            progress=0,
            updated_at=datetime.now(timezone.utc).isoformat(),
            processing_attempt_id=str(uuid.uuid4()),
        )
        return document

    def get_document(self, document_id):
        return dict(self.documents[document_id])


class ProcessingStore:
    def __init__(self, *, current_attempt=None):
        self.principal = AccountPrincipal(USER_ID, "verified-token")
        self.attempt = current_attempt or str(uuid.uuid4())
        self.document = {
            "id": str(uuid.uuid4()),
            "owner_id": USER_ID,
            "name": "sample.pdf",
            "storage_path": f"{USER_ID}/sample.pdf",
            "status": "processing",
            "processing_attempt_id": self.attempt,
            "embedding_provider": settings.EMBEDDING_PROVIDER,
        }
        self.chunks = []
        self.updates = []
        self.deleted_chunks = 0

    def get_document(self, _document_id):
        return dict(self.document)

    def download_pdf(self, _path):
        return b"%PDF-test"

    def delete_chunks(self, _document_id):
        self.deleted_chunks += 1
        self.chunks.clear()

    def update_document(
        self,
        _document_id,
        values,
        *,
        status_filter=None,
        attempt_id=None,
    ):
        self.updates.append(dict(values))
        if status_filter == "eq.processing" and self.document["status"] != "processing":
            return None
        if attempt_id and self.document["processing_attempt_id"] != attempt_id:
            return None
        self.document.update(values)
        return dict(self.document)

    def insert_chunks(self, document_id, attempt_id, chunks):
        self.assert_attempt(document_id, attempt_id)
        self.chunks.extend(chunks)

    def assert_attempt(self, document_id, attempt_id):
        if document_id != self.document["id"] or attempt_id != self.attempt:
            raise AssertionError("Chunks must be written only for the active attempt.")


class AccountDocumentTests(unittest.TestCase):
    def test_upload_is_owner_scoped_and_idempotent_by_request_and_content(self):
        store = UploadStore()
        content = b"%PDF-1.7 payload"

        document, should_process = account_documents.start_account_pdf(
            store,
            request_id=str(uuid.uuid4()),
            name="private.pdf",
            content=content,
        )

        self.assertTrue(should_process)
        self.assertEqual(document["status"], "processing")
        self.assertEqual(document["content_sha256"], hashlib.sha256(content).hexdigest())
        self.assertEqual(document["storage_path"], f"{USER_ID}/{document['id']}.pdf")
        self.assertEqual(len(store.uploads), 1)

        repeated, should_process = account_documents.start_account_pdf(
            store,
            request_id=document["request_id"],
            name="private.pdf",
            content=content,
        )
        self.assertFalse(should_process)
        self.assertEqual(repeated["id"], document["id"])
        self.assertEqual(len(store.uploads), 1)

        with self.assertRaises(AccountDataConflict):
            account_documents.start_account_pdf(
                store,
                request_id=document["request_id"],
                name="different.pdf",
                content=b"%PDF-other",
            )

    def test_processing_persists_chunks_before_ready_and_fences_old_attempt(self):
        store = ProcessingStore()
        attempt_id = store.attempt
        pages = [{"page": 1, "text": "Account-owned PDF evidence."}]
        chunks = [{"page": 1, "text": "Account-owned PDF evidence."}]

        with (
            patch.object(account_documents, "SupabaseUserData", return_value=store),
            patch.object(
                account_documents,
                "extract_pages",
                side_effect=lambda _path, on_page_processed: (
                    on_page_processed(1, 1) or pages
                ),
            ),
            patch.object(
                account_documents,
                "chunk_pages",
                side_effect=lambda *_args, on_page_chunked: (
                    on_page_chunked(1, 1) or chunks
                ),
            ),
            patch.object(
                account_documents, "embed_documents", return_value=[[1.0, 0.0]]
            ),
        ):
            account_documents.process_account_pdf(
                store.principal, store.document["id"], attempt_id
            )

        self.assertEqual(store.document["status"], "ready")
        self.assertEqual(store.document["progress"], 100)
        self.assertEqual(store.document["chunks"], 1)
        self.assertEqual(len(store.chunks), 1)
        self.assertEqual(store.chunks[0]["embedding"], [1.0, 0.0])

        stale = ProcessingStore(current_attempt=str(uuid.uuid4()))
        with (
            patch.object(account_documents, "SupabaseUserData", return_value=stale),
            patch.object(account_documents, "extract_pages") as extract,
        ):
            account_documents.process_account_pdf(
                stale.principal, stale.document["id"], "old-attempt"
            )
        extract.assert_not_called()
        self.assertEqual(stale.deleted_chunks, 0)


if __name__ == "__main__":
    unittest.main()
