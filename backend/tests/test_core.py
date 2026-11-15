"""Dependency-light tests: python -m unittest discover -s tests (run from backend/)."""
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())

from app.chunking import chunk_pages, split_text  # noqa: E402
from app.storage import DocumentStore, FAILED, PROCESSING  # noqa: E402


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


if __name__ == "__main__":
    unittest.main()
