"""Tests for local embedding model lifecycle and diagnostics."""
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.embeddings import EmbeddingError, _LocalEmbedder  # noqa: E402


_MODEL_MODULE = "chromadb.utils.embedding_functions.ONNXMiniLM_L6_V2"


class LocalEmbedderTests(unittest.TestCase):
    def test_reuses_model_between_batches(self):
        model = Mock(return_value=[[0.1, 0.2]])
        embedder = _LocalEmbedder()

        with patch(_MODEL_MODULE, return_value=model) as model_factory:
            first = embedder.embed(["first chunk"], is_query=False)
            second = embedder.embed(["second chunk"], is_query=False)

        self.assertEqual(first, [[0.1, 0.2]])
        self.assertEqual(second, [[0.1, 0.2]])
        model_factory.assert_called_once_with()
        self.assertEqual(model.call_count, 2)

    def test_serializes_concurrent_model_calls(self):
        active_calls = 0
        max_active_calls = 0
        state_lock = threading.Lock()

        def embed(_texts):
            nonlocal active_calls, max_active_calls
            with state_lock:
                active_calls += 1
                max_active_calls = max(max_active_calls, active_calls)
            time.sleep(0.02)
            with state_lock:
                active_calls -= 1
            return [[0.1, 0.2]]

        embedder = _LocalEmbedder()
        with patch(_MODEL_MODULE, return_value=embed) as model_factory:
            workers = [
                threading.Thread(
                    target=embedder.embed,
                    args=([f"chunk {index}"], False),
                )
                for index in range(4)
            ]
            for worker in workers:
                worker.start()
            for worker in workers:
                worker.join(timeout=2)

        self.assertTrue(all(not worker.is_alive() for worker in workers))
        model_factory.assert_called_once_with()
        self.assertEqual(max_active_calls, 1)

    def test_initialization_failure_is_logged_and_preserves_cause(self):
        embedder = _LocalEmbedder()
        with (
            patch(_MODEL_MODULE, side_effect=RuntimeError("model dependency failed")),
            self.assertLogs("rag.embeddings", level="ERROR") as logs,
        ):
            with self.assertRaisesRegex(
                EmbeddingError, "could not be initialized"
            ) as raised:
                embedder.embed(["text"], is_query=False)

        self.assertIsInstance(raised.exception.__cause__, RuntimeError)
        self.assertIn("model dependency failed", "\n".join(logs.output))

    def test_generation_failure_is_logged_and_preserves_cause(self):
        model = Mock(side_effect=RuntimeError("inference failed"))
        embedder = _LocalEmbedder()
        with (
            patch(_MODEL_MODULE, return_value=model),
            self.assertLogs("rag.embeddings", level="ERROR") as logs,
        ):
            with self.assertRaisesRegex(
                EmbeddingError, "Creating embeddings with the local model failed"
            ) as raised:
                embedder.embed(["text"], is_query=False)

        self.assertIsInstance(raised.exception.__cause__, RuntimeError)
        self.assertIn("inference failed", "\n".join(logs.output))


if __name__ == "__main__":
    unittest.main()
