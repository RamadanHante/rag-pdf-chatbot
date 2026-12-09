"""Dependency-light tests: python -m unittest discover -s tests (run from backend/)."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
import json
from unittest.mock import patch
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())

from app.chunking import chunk_pages, split_text  # noqa: E402
from app.storage import (  # noqa: E402
    ChatStore,
    DocumentNotFound,
    DocumentStore,
    FAILED,
    PROCESSING,
    SessionCleared,
    SessionDocumentMismatch,
)
from app import rag, routes  # noqa: E402
from app.llm import LLMError  # noqa: E402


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
        with patch.object(routes.chat_store, "_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                routes.clear_session("session-1")


class RagChatTests(unittest.TestCase):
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

    def test_session_document_mismatch_is_exposed_by_api_routes(self):
        data_dir = Path(tempfile.mkdtemp())
        routes.chat_store = ChatStore(data_dir / "chat.json")
        routes.chat_store.append_pair("session-1", "doc-1", "Question", "Answer", [])
        with self.assertRaises(HTTPException) as caught:
            routes.get_session_history("session-1", "doc-2")
        self.assertEqual(caught.exception.status_code, 409)


if __name__ == "__main__":
    unittest.main()
