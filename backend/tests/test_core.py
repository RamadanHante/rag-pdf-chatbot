"""Dependency-light tests: python -m unittest discover -s tests (run from backend/)."""
import asyncio
import io
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
import json
from unittest.mock import patch
from fastapi import HTTPException
import httpx
from starlette.background import BackgroundTasks
from starlette.datastructures import UploadFile

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())

from app.chunking import chunk_pages, split_text  # noqa: E402
from app.storage import (  # noqa: E402
    ChatStore,
    DocumentNotFound,
    DocumentStore,
    FAILED,
    PROCESSING,
    RequestIdConflict,
    SessionCleared,
    SessionDocumentMismatch,
)
from app.guest_data import GuestDataContext  # noqa: E402
from app import rag, routes  # noqa: E402
from app.config import settings  # noqa: E402
from app.ingestion import _ProgressReporter, ingest_document  # noqa: E402
from app.llm import LLMError  # noqa: E402
from app.pdf_processing import PdfProcessingError, extract_pages  # noqa: E402


class ChunkingTests(unittest.TestCase):
    def test_respects_size_and_overlap(self):
        text = " ".join(f"Sentence number {i}." for i in range(300))
        chunks = split_text(text, 200, 40)
        self.assertGreater(len(chunks), 5)
        self.assertTrue(all(len(c) <= 200 for c in chunks))
        # consecutive chunks share some text
        shared = sum(1 for a, b in zip(chunks, chunks[1:]) if a.split()[-1] in b)
        self.assertGreater(shared, len(chunks) // 2)

    def test_no_text_lost(self):
        text = "alpha beta gamma delta " * 100
        chunks = split_text(text, 120, 30)
        joined = " ".join(chunks)
        for w in ("alpha", "beta", "gamma", "delta"):
            self.assertIn(w, joined)

    def test_long_unbroken_string(self):
        chunks = split_text("x" * 5000, 1000, 100)
        self.assertTrue(all(len(c) <= 1000 for c in chunks))
        self.assertGreaterEqual(sum(len(c) for c in chunks), 5000)

    def test_empty(self):
        self.assertEqual(split_text("   \n ", 100, 10), [])

    def test_page_numbers_kept(self):
        chunks = chunk_pages([(3, "hello world " * 50), (7, "other page " * 50)], 100, 20)
        self.assertEqual({c["page"] for c in chunks}, {3, 7})
        self.assertEqual([c["chunk_index"] for c in chunks], list(range(len(chunks))))

    def test_chunk_preparation_reports_each_completed_page(self):
        reported = []
        chunks = chunk_pages(
            [(1, "hello world " * 20), (2, "second page " * 20)],
            100,
            20,
            on_page_chunked=lambda completed, total: reported.append((completed, total)),
        )
        self.assertGreater(len(chunks), 0)
        self.assertEqual(reported, [(1, 2), (2, 2)])

    def test_page_extraction_reports_each_processed_page(self):
        class FakePage:
            def __init__(self, text):
                self.text = text

            def extract_text(self):
                return self.text

        class FakeReader:
            is_encrypted = False
            pages = [
                FakePage("Readable page text " * 10),
                FakePage("More readable text " * 10),
                FakePage("Final readable text " * 10),
                FakePage("Another readable page " * 10),
            ]

        reported = []
        with patch("app.pdf_processing.PdfReader", return_value=FakeReader()):
            pages = extract_pages(
                Path("fake.pdf"),
                on_page_processed=lambda completed, total: reported.append((completed, total)),
            )

        self.assertEqual(len(pages), 4)
        self.assertEqual(reported, [(1, 4), (2, 4), (3, 4), (4, 4)])

    def test_empty_pdf_has_no_pages_error(self):
        class EmptyReader:
            is_encrypted = False
            pages = []

        with patch("app.pdf_processing.PdfReader", return_value=EmptyReader()):
            with self.assertRaisesRegex(PdfProcessingError, "no pages"):
                extract_pages(Path("empty.pdf"))


class StoreTests(unittest.TestCase):
    def test_lifecycle_and_restart_recovery(self):
        path = Path(tempfile.mkdtemp()) / "docs.json"
        s = DocumentStore(path)
        d = s.create("book.pdf", 10, "local", "docs_local")
        self.assertEqual(d["status"], PROCESSING)
        s2 = DocumentStore(path)  # simulated restart mid-processing
        self.assertEqual(s2.get(d["id"])["status"], FAILED)
        s2.delete(d["id"])
        self.assertIsNone(s2.get(d["id"]))

    def test_malformed_registry_fails_closed_without_overwriting_file(self):
        path = Path(tempfile.mkdtemp()) / "docs.json"
        path.write_text("{broken", encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "refusing to start"):
            DocumentStore(path)
        self.assertEqual(path.read_text(encoding="utf-8"), "{broken")

    def test_failed_registry_writes_roll_back_memory(self):
        path = Path(tempfile.mkdtemp()) / "docs.json"
        store = DocumentStore(path)
        with patch.object(store, "_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                store.create("book.pdf", 10, "local", "collection")
        self.assertEqual(store.list(), [])

        doc = store.create("book.pdf", 10, "local", "collection")
        with patch.object(store, "_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                store.update(doc["id"], status="ready")
        self.assertEqual(store.get(doc["id"])["status"], PROCESSING)
        with patch.object(store, "_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                store.delete(doc["id"])
        self.assertIsNotNone(store.get(doc["id"]))

    def test_progress_updates_are_monotonic_and_bounded(self):
        path = Path(tempfile.mkdtemp()) / "docs.json"
        store = DocumentStore(path)
        doc = store.create("book.pdf", 10, "local", "collection")

        store.update(doc["id"], progress=15)
        store.update(doc["id"], progress=5)
        store.update(doc["id"], progress=150)

        updated = store.get(doc["id"])
        self.assertEqual(updated["progress"], 100)

    def test_identical_progress_update_does_not_write_registry(self):
        path = Path(tempfile.mkdtemp()) / "docs.json"
        store = DocumentStore(path)
        doc = store.create("book.pdf", 10, "local", "collection")

        with patch.object(store, "_save", wraps=store._save) as save:
            store.update(doc["id"], progress=15)
            write_count_after_change = save.call_count
            store.update(doc["id"], progress=15)

        self.assertEqual(save.call_count, write_count_after_change)

    def test_intermediate_progress_is_throttled_but_threshold_is_persisted(self):
        path = Path(tempfile.mkdtemp()) / "docs.json"
        store = DocumentStore(path)
        doc = store.create("book.pdf", 10, "local", "collection")
        reporter = _ProgressReporter(store, doc["id"], minimum_delta=2)

        reporter.report(1)
        reporter.report(2)
        reporter.report(3)

        updated = store.get(doc["id"])
        self.assertEqual(updated["progress"], 2)


class GeminiRetryTests(unittest.TestCase):
    def setUp(self):
        self.api_key = patch.object(settings, "GEMINI_API_KEY", "test-key")
        self.api_key.start()
        self.addCleanup(self.api_key.stop)

    @staticmethod
    def success_response():
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": "Answer"}]}}]},
        )

    def test_retries_transient_server_error_then_succeeds(self):
        from app import llm

        with (
            patch("app.llm.httpx.post", side_effect=[httpx.Response(503), self.success_response()]) as post,
            patch("app.llm.time.sleep") as sleep,
        ):
            answer = llm._generate_gemini("Question", [], [])
        self.assertEqual(answer, "Answer")
        self.assertEqual(post.call_count, 2)
        sleep.assert_called_once_with(0.5)

    def test_retries_rate_limit_and_respects_bounded_retry_after(self):
        from app import llm

        with (
            patch(
                "app.llm.httpx.post",
                side_effect=[
                    httpx.Response(429, headers={"Retry-After": "20"}),
                    self.success_response(),
                ],
            ) as post,
            patch("app.llm.time.sleep") as sleep,
        ):
            answer = llm._generate_gemini("Question", [], [])
        self.assertEqual(answer, "Answer")
        self.assertEqual(post.call_count, 2)
        sleep.assert_called_once_with(4)

    def test_rate_limit_exhaustion_returns_specific_error(self):
        from app import llm

        with (
            patch("app.llm.httpx.post", return_value=httpx.Response(429)) as post,
            patch("app.llm.time.sleep"),
        ):
            with self.assertRaises(LLMError) as caught:
                llm._generate_gemini("Question", [], [])
        self.assertEqual(post.call_count, 3)
        self.assertEqual(caught.exception.status_code, 429)
        self.assertIn("quota", caught.exception.message)

    def test_does_not_retry_permanent_invalid_request(self):
        from app import llm

        with (
            patch("app.llm.httpx.post", return_value=httpx.Response(400)) as post,
            patch("app.llm.time.sleep") as sleep,
        ):
            with self.assertRaises(LLMError) as caught:
                llm._generate_gemini("Question", [], [])
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("rejected the request", caught.exception.message)
        post.assert_called_once()
        sleep.assert_not_called()

    def test_retries_transient_connection_error_with_bounded_attempts(self):
        from app import llm

        with (
            patch(
                "app.llm.httpx.post",
                side_effect=[httpx.ConnectError("offline"), httpx.ConnectError("offline"), httpx.ConnectError("offline")],
            ) as post,
            patch("app.llm.time.sleep"),
        ):
            with self.assertRaises(LLMError) as caught:
                llm._generate_gemini("Question", [], [])
        self.assertEqual(post.call_count, 3)
        self.assertIn("after automatic retries", caught.exception.message)


class UploadReliabilityTests(unittest.TestCase):
    def setUp(self):
        self.data_dir = Path(tempfile.mkdtemp())
        self.data_patch = patch.object(settings, "DATA_DIR", self.data_dir)
        self.data_patch.start()
        self.addCleanup(self.data_patch.stop)
        routes.init_store()
        self.guest_context = GuestDataContext(
            session_id="a" * 32,
            document_store=routes.store,
            chat_store=routes.chat_store,
            collection_name="test_guest_collection",
        )

    def test_interrupted_upload_rolls_back_record_and_partial_file(self):
        class InterruptedUpload:
            filename = "interrupted.pdf"

            def __init__(self):
                self.read_count = 0

            async def read(self, _size):
                self.read_count += 1
                if self.read_count == 1:
                    return b"%PDF-"
                raise OSError("connection interrupted")

        with self.assertRaises(HTTPException) as caught:
            asyncio.run(
                routes.upload_document(
                    BackgroundTasks(),
                    InterruptedUpload(),
                    self.guest_context,
                )
            )
        self.assertEqual(caught.exception.status_code, 500)
        self.assertEqual(routes.store.list(), [])
        self.assertEqual(list(settings.pdf_dir.iterdir()), [])

    def test_malformed_pdf_is_rejected_by_parser(self):
        path = settings.pdf_dir / "malformed.pdf"
        path.write_bytes(b"%PDF-1.4\nnot a valid PDF")
        with self.assertRaises(PdfProcessingError):
            extract_pages(path)

    def test_three_uploads_are_isolated_when_one_ingestion_fails(self):
        payloads = [b"%PDF-1.4\nfirst", b"%PDF-1.4\nsecond", b"%PDF-1.4\nthird"]
        backgrounds = [BackgroundTasks() for _ in payloads]

        async def submit_uploads():
            return await asyncio.gather(
                *[
                    routes.upload_document(
                        backgrounds[index],
                        UploadFile(filename=f"doc-{index}.pdf", file=io.BytesIO(payload)),
                        self.guest_context,
                    )
                    for index, payload in enumerate(payloads)
                ]
            )

        documents = asyncio.run(submit_uploads())
        self.assertEqual(len(routes.store.list()), 3)
        self.assertTrue(all(routes.store.pdf_path(doc["id"]).is_file() for doc in documents))
        successful_ids = {doc["id"] for doc in documents[:2]}

        async def run_ingestion_tasks():
            for background in backgrounds:
                await background()

        with (
            patch(
                "app.ingestion.extract_pages",
                side_effect=[
                    [(1, "First document text " * 10)],
                    [(1, "Second document text " * 10)],
                    PdfProcessingError("Malformed PDF."),
                ],
            ),
            patch("app.ingestion.embed_documents", return_value=[[0.1]]),
            patch("app.ingestion.vectorstore.add_chunks") as add_chunks,
            patch("app.ingestion.vectorstore.delete_document"),
        ):
            asyncio.run(run_ingestion_tasks())

        statuses = {doc["name"]: doc["status"] for doc in routes.store.list()}
        self.assertEqual(statuses["doc-0.pdf"], "ready")
        self.assertEqual(statuses["doc-1.pdf"], "ready")
        self.assertEqual(statuses["doc-2.pdf"], FAILED)
        failed_doc = next(doc for doc in routes.store.list() if doc["name"] == "doc-2.pdf")
        self.assertNotEqual(failed_doc["progress"], 100)
        self.assertEqual(add_chunks.call_count, 2)
        self.assertTrue(all(routes.store.pdf_path(doc["id"]).is_file() for doc in documents))
        self.assertTrue(
            all(routes.store.get(doc_id)["status"] == "ready" for doc_id in successful_ids)
        )

    def test_ingestion_is_serialized_across_documents(self):
        documents = []
        for index in range(2):
            doc = routes.store.create(f"doc-{index}.pdf", 10, "local", "collection")
            routes.store.pdf_path(doc["id"]).write_bytes(b"%PDF-1.4")
            documents.append(doc)

        active = 0
        max_active = 0
        state_lock = threading.Lock()

        def embed(_texts):
            nonlocal active, max_active
            with state_lock:
                active += 1
                max_active = max(max_active, active)
            time.sleep(0.03)
            with state_lock:
                active -= 1
            return [[0.1]]

        with (
            patch("app.ingestion.extract_pages", return_value=[(1, "Document content " * 10)]),
            patch("app.ingestion.embed_documents", side_effect=embed),
            patch("app.ingestion.vectorstore.add_chunks"),
        ):
            workers = [
                threading.Thread(
                    target=ingest_document,
                    args=(routes.store, doc["id"]),
                )
                for doc in documents
            ]
            for worker in workers:
                worker.start()
            for worker in workers:
                worker.join(timeout=5)

        self.assertTrue(all(not worker.is_alive() for worker in workers))
        self.assertEqual(max_active, 1)
        self.assertTrue(
            all(routes.store.get(doc["id"])["status"] == "ready" for doc in documents)
        )

    def test_ingestion_persists_bounded_embedding_batches(self):
        from app.storage import READY

        doc = routes.store.create("many-chunks.pdf", 10, "local", "collection")
        routes.store.pdf_path(doc["id"]).write_bytes(b"%PDF-1.4")
        texts = []

        def embed(batch):
            texts.append(batch)
            return [[0.1, 0.2] for _ in batch]

        with (
            patch("app.ingestion.extract_pages", return_value=[(4, "abcdefghij " * 8)]),
            patch("app.ingestion.settings.CHUNK_SIZE", 10),
            patch("app.ingestion.settings.CHUNK_OVERLAP", 0),
            patch("app.ingestion.BATCH", 2),
            patch("app.ingestion.embed_documents", side_effect=embed),
            patch("app.ingestion.vectorstore.add_chunks") as add_chunks,
        ):
            ingest_document(routes.store, doc["id"])

        stored_chunks = [
            chunk
            for call in add_chunks.call_args_list
            for chunk in call.args[3]
        ]
        self.assertGreater(len(stored_chunks), 2)
        self.assertTrue(all(len(batch) <= 2 for batch in texts))
        self.assertTrue(all(len(call.args[3]) <= 2 for call in add_chunks.call_args_list))
        self.assertEqual(
            [chunk["chunk_index"] for chunk in stored_chunks],
            list(range(len(stored_chunks))),
        )
        self.assertTrue(all(chunk["page"] == 4 for chunk in stored_chunks))
        self.assertEqual(routes.store.get(doc["id"])["status"], READY)

    def test_ingestion_progress_is_monotonic_across_all_stages(self):
        from app.storage import READY

        doc = routes.store.create("progress.pdf", 10, "local", "collection")
        routes.store.pdf_path(doc["id"]).write_bytes(b"%PDF-1.4")

        def fake_extract(_path, on_page_processed=None):
            if on_page_processed is not None:
                for completed in range(1, 4):
                    on_page_processed(completed, 3)
            return [(1, "First " * 30), (2, "Second " * 30), (3, "Third " * 30)]

        def fake_chunk(pages, _size, _overlap, on_page_chunked=None):
            chunks = []
            for completed, (page_number, text) in enumerate(pages, start=1):
                chunks.append({"text": text, "page": page_number, "chunk_index": len(chunks)})
                if on_page_chunked is not None:
                    on_page_chunked(completed, len(pages))
            return chunks

        with (
            patch("app.ingestion.extract_pages", side_effect=fake_extract),
            patch("app.ingestion.chunk_pages", side_effect=fake_chunk),
            patch("app.ingestion.BATCH", 1),
            patch(
                "app.ingestion.embed_documents",
                side_effect=lambda batch: [[0.1] for _ in batch],
            ),
            patch("app.ingestion.vectorstore.add_chunks"),
            patch.object(routes.store, "update", wraps=routes.store.update) as update,
        ):
            ingest_document(routes.store, doc["id"])

        progress_values = [
            call.kwargs["progress"]
            for call in update.call_args_list
            if "progress" in call.kwargs
        ]
        self.assertTrue(progress_values)
        self.assertEqual(progress_values, sorted(progress_values))
        self.assertEqual(progress_values[-1], 100)
        self.assertTrue(all(0 <= progress <= 100 for progress in progress_values))
        stored = routes.store.get(doc["id"])
        self.assertEqual(stored["status"], READY)
        self.assertEqual(stored["progress"], 100)

    def test_vector_indexing_failure_never_reaches_ready_or_100(self):
        doc = routes.store.create("index-failure.pdf", 10, "local", "collection")
        routes.store.pdf_path(doc["id"]).write_bytes(b"%PDF-1.4")

        with (
            patch(
                "app.ingestion.extract_pages",
                return_value=[(1, "Document content " * 20)],
            ),
            patch("app.ingestion.embed_documents", return_value=[[0.1]]),
            patch("app.ingestion.vectorstore.add_chunks", side_effect=RuntimeError("index write failed")),
            patch("app.ingestion.vectorstore.delete_document"),
        ):
            ingest_document(routes.store, doc["id"])

        stored = routes.store.get(doc["id"])
        self.assertEqual(stored["status"], FAILED)
        self.assertNotEqual(stored["progress"], 100)

    def test_ingestion_failure_removes_already_persisted_batches(self):
        from app.embeddings import EmbeddingError

        doc = routes.store.create("partial.pdf", 10, "local", "collection")
        routes.store.pdf_path(doc["id"]).write_bytes(b"%PDF-1.4")

        with (
            patch("app.ingestion.extract_pages", return_value=[(1, "abcdefghij " * 8)]),
            patch("app.ingestion.settings.CHUNK_SIZE", 10),
            patch("app.ingestion.settings.CHUNK_OVERLAP", 0),
            patch("app.ingestion.BATCH", 2),
            patch(
                "app.ingestion.embed_documents",
                side_effect=[[[0.1, 0.2], [0.3, 0.4]], EmbeddingError("embedding failed")],
            ),
            patch("app.ingestion.vectorstore.add_chunks") as add_chunks,
            patch("app.ingestion.vectorstore.delete_document") as delete_document,
        ):
            ingest_document(routes.store, doc["id"])

        self.assertEqual(add_chunks.call_count, 1)
        delete_document.assert_called_once_with("collection", doc["id"])
        self.assertEqual(routes.store.get(doc["id"])["status"], FAILED)
        self.assertNotEqual(routes.store.get(doc["id"])["progress"], 100)


class ChatStoreTests(unittest.TestCase):
    def setUp(self):
        self.path = Path(tempfile.mkdtemp()) / "chat_history.json"
        self.store = ChatStore(self.path)

    def test_pair_order_sources_and_restart_recovery(self):
        sources = [{"document_id": "doc-1", "document_name": "book.pdf", "page": 4, "snippet": "text"}]
        self.store.append_pair("session-1", "doc-1", "First question", "First answer", sources)
        self.store.append_pair("session-1", "doc-1", "Follow-up", "Follow-up answer", [])

        restarted = ChatStore(self.path)
        session = restarted.history("session-1", "doc-1")
        self.assertEqual(
            [m["role"] for m in session["messages"]],
            ["user", "assistant", "user", "assistant"],
        )
        self.assertEqual(session["messages"][1]["sources"], sources)

    def test_clear_removes_history(self):
        self.store.append_pair("session-1", "doc-1", "Question", "Answer", [])
        self.assertTrue(self.store.clear("session-1"))
        self.assertIsNone(ChatStore(self.path).history("session-1"))

    def test_document_mismatch_and_delete_document(self):
        self.store.append_pair("session-1", "doc-1", "Question", "Answer", [])
        with self.assertRaises(SessionDocumentMismatch):
            self.store.history("session-1", "doc-2")
        self.assertEqual(self.store.delete_document("doc-1"), 1)
        self.assertIsNone(self.store.history("session-1"))

    def test_unknown_session_is_safe(self):
        self.assertIsNone(self.store.history("missing"))
        self.assertFalse(self.store.clear("missing"))

    def test_clear_blocks_append_in_flight(self):
        self.store.append_pair("session-1", "doc-1", "Question", "Answer", [])
        self.store.clear("session-1")
        with self.assertRaises(SessionCleared):
            self.store.append_pair("session-1", "doc-1", "Late question", "Late answer", [])
        self.assertIsNone(ChatStore(self.path).history("session-1"))

    def test_document_delete_blocks_append_in_flight(self):
        self.store.append_pair("session-1", "doc-1", "Question", "Answer", [])
        self.assertEqual(self.store.delete_document("doc-1"), 1)
        with self.assertRaises(SessionCleared):
            self.store.append_pair("session-1", "doc-1", "Late question", "Late answer", [])

    def test_malformed_json_preserves_empty_store_safely(self):
        self.path.write_text("{broken", encoding="utf-8")
        restarted = ChatStore(self.path)
        self.assertIsNone(restarted.history("missing"))

    def test_malformed_records_are_skipped_but_valid_records_remain(self):
        valid = {
            "session_id": "good",
            "document_id": "doc-1",
            "created_at": "now",
            "updated_at": "now",
            "messages": [
                {
                    "role": "user",
                    "content": "Question",
                    "created_at": "now",
                }
            ],
        }
        self.path.write_text(
            json.dumps({
                "good": valid,
                "bad": {"session_id": "bad", "document_id": "doc-2"},
            }),
            encoding="utf-8",
        )
        restarted = ChatStore(self.path)
        self.assertIsNotNone(restarted.history("good", "doc-1"))
        self.assertIsNone(restarted.history("bad"))

    def test_failed_disk_write_rolls_back_memory(self):
        self.store.append_pair("session-1", "doc-1", "Question", "Answer", [])
        before = self.store.history("session-1")
        with patch.object(self.store, "_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.store.append_pair("session-1", "doc-1", "New question", "New answer", [])
        self.assertEqual(self.store.history("session-1"), before)

        with patch.object(self.store, "_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.store.append_pair("new-session", "doc-1", "Question", "Answer", [])
        self.assertIsNone(self.store.history("new-session"))

        with patch.object(self.store, "_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.store.clear("session-1")
        self.assertIsNotNone(self.store.history("session-1"))

        with patch.object(self.store, "_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.store.delete_document("doc-1")
        self.assertIsNotNone(self.store.history("session-1"))

    def test_atomic_replace_failure_rolls_back_append(self):
        self.store.append_pair("session-1", "doc-1", "Question", "Answer", [])
        before = self.store.history("session-1")
        with patch("app.storage.os.replace", side_effect=OSError("replace failed")):
            with self.assertRaises(OSError):
                self.store.append_pair("session-1", "doc-1", "New question", "New answer", [])
        self.assertEqual(self.store.history("session-1"), before)

    def test_clear_api_failure_is_not_reported_as_success(self):
        chat_path = Path(tempfile.mkdtemp()) / "chat.json"
        routes.chat_store = rag.init_chat_store(chat_path)
        routes.chat_store.append_pair("session-1", "doc-1", "Question", "Answer", [])
        context = GuestDataContext(
            session_id="a" * 32,
            document_store=DocumentStore(Path(tempfile.mkdtemp()) / "docs.json"),
            chat_store=routes.chat_store,
            collection_name="test_guest_collection",
        )
        with patch.object(routes.chat_store, "_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                routes.clear_session("session-1", context)


class RagChatTests(unittest.TestCase):
    def test_chat_request_accepts_existing_payload_shape(self):
        req = routes.ChatRequest(document_id="doc-1", question="Question")
        self.assertIsNone(req.request_id)

    def test_missing_document_passed_directly(self):
        store = DocumentStore(Path(tempfile.mkdtemp()) / "docs.json")
        rag.init_chat_store(Path(tempfile.mkdtemp()) / "chat.json")
        with self.assertRaises(DocumentNotFound):
            rag.answer_question(store, "missing", "Question", None, None)

    def test_failed_llm_does_not_save_pair(self):
        data_dir = Path(tempfile.mkdtemp())
        store = DocumentStore(data_dir / "docs.json")
        doc = store.create("book.pdf", 10, "local", "collection")
        doc = store.update(doc["id"], status="ready")
        chat = rag.init_chat_store(data_dir / "chat.json")

        with (
            patch("app.rag.embed_query", return_value=[0.1]),
            patch("app.rag.vectorstore.query", return_value=[{"text": "Context", "page": 1, "source": "book.pdf"}]),
            patch("app.rag.generate_answer", side_effect=LLMError("provider failed", 502)),
        ):
            with self.assertRaises(LLMError):
                rag.answer_question(store, doc["id"], "Question", "session-1", None)
        self.assertIsNone(chat.history("session-1"))

    def test_empty_retrieval_answer_is_persisted(self):
        data_dir = Path(tempfile.mkdtemp())
        store = DocumentStore(data_dir / "docs.json")
        doc = store.create("book.pdf", 10, "local", "collection")
        doc = store.update(doc["id"], status="ready")
        chat = rag.init_chat_store(data_dir / "chat.json")

        with (
            patch("app.rag.embed_query", return_value=[0.1]),
            patch("app.rag.vectorstore.query", return_value=[]),
        ):
            result = rag.answer_question(store, doc["id"], "Unknown", "session-1", None)

        self.assertEqual(result["sources"], [])
        session = chat.history("session-1", doc["id"])
        self.assertEqual(len(session["messages"]), 2)
        self.assertEqual(session["messages"][1]["content"], rag.NOT_FOUND)

    def test_retried_request_id_returns_saved_answer_without_duplicate_generation(self):
        data_dir = Path(tempfile.mkdtemp())
        store = DocumentStore(data_dir / "docs.json")
        doc = store.create("book.pdf", 10, "local", "collection")
        store.update(doc["id"], status="ready")
        chat = rag.init_chat_store(data_dir / "chat.json")

        with (
            patch("app.rag.embed_query", return_value=[0.1]) as embed_query,
            patch(
                "app.rag.vectorstore.query",
                return_value=[{"text": "Context", "page": 1, "source": "book.pdf"}],
            ),
            patch("app.rag.generate_answer", return_value="Answer") as generate,
        ):
            first = rag.answer_question(
                store, doc["id"], "Question", "session-1", None, "request-1"
            )
            retry = rag.answer_question(
                store, doc["id"], "Question", "session-1", None, "request-1"
            )
            with self.assertRaises(RequestIdConflict):
                rag.answer_question(
                    store, doc["id"], "Different question", "session-1", None, "request-1"
                )

        self.assertEqual(first, retry)
        self.assertEqual(set(first), {"answer", "sources", "session_id"})
        embed_query.assert_called_once()
        generate.assert_called_once()
        self.assertEqual(len(chat.history("session-1")["messages"]), 2)
        restarted = ChatStore(data_dir / "chat.json")
        self.assertEqual(
            restarted.request_result(
                "session-1", doc["id"], "Question", "request-1"
            ),
            first,
        )

    def test_session_document_mismatch_is_exposed_by_api_routes(self):
        data_dir = Path(tempfile.mkdtemp())
        routes.chat_store = ChatStore(data_dir / "chat.json")
        routes.chat_store.append_pair("session-1", "doc-1", "Question", "Answer", [])
        context = GuestDataContext(
            session_id="a" * 32,
            document_store=DocumentStore(data_dir / "docs.json"),
            chat_store=routes.chat_store,
            collection_name="test_guest_collection",
        )
        with self.assertRaises(HTTPException) as caught:
            routes.get_session_history("session-1", "doc-2", context)
        self.assertEqual(caught.exception.status_code, 409)


if __name__ == "__main__":
    unittest.main()
