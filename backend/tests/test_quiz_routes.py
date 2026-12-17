"""Route-level tests for the quiz API endpoint."""
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi import FastAPI
from api_test_helpers import guest_test_client as TestClient

from app import routes
from app.config import settings
from app.llm import LLMError
from app.quiz_models import QuizResponse
from app.storage import DocumentStore, PROCESSING, READY


def _quiz_response(source_type: str = "general", document: dict | None = None) -> QuizResponse:
    if source_type == "general":
        source = {"type": "general", "topic": "astronomy"}
        pages = []
    else:
        source = {
            "type": "selected_pdf",
            "document_id": document["id"],
            "document_name": document["name"],
        }
        pages = [2]

    return QuizResponse.model_validate(
        {
            "title": "Astronomy quiz",
            "source": source,
            "questions": [
                {
                    "id": "q1",
                    "type": "single_choice",
                    "prompt": "Which planet is closest to the Sun?",
                    "choices": [
                        {"id": "a", "text": "Mercury"},
                        {"id": "b", "text": "Mars"},
                    ],
                    "correct_answer": "a",
                    "explanation": "Mercury is the innermost planet.",
                    "source_pages": pages,
                },
                {
                    "id": "q2",
                    "type": "multiple_select",
                    "prompt": "Which are planets?",
                    "choices": [
                        {"id": "a", "text": "Earth"},
                        {"id": "b", "text": "Mars"},
                    ],
                    "correct_answer": ["a", "b"],
                    "explanation": "Both Earth and Mars are planets.",
                    "source_pages": pages,
                },
                {
                    "id": "q3",
                    "type": "true_false",
                    "prompt": "The Sun is a star.",
                    "correct_answer": True,
                    "explanation": "The Sun is the star at the center of our system.",
                    "source_pages": pages,
                },
            ],
        }
    )


class QuizRouteTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.previous_store = routes.store
        self.addCleanup(self._restore_store)
        self.store = DocumentStore(Path(self.temp_dir.name) / "documents.json")
        routes.store = self.store
        self.document = self._create_document("Astronomy notes.pdf")

        app = FastAPI()
        app.include_router(routes.router)
        self.client = TestClient(app, document_store=self.store)

    def _restore_store(self):
        routes.store = self.previous_store

    def _create_document(self, name: str, status: str = READY) -> dict:
        record = self.store.create(
            name,
            1024,
            settings.EMBEDDING_PROVIDER,
            f"collection-{name.replace(' ', '-').lower()}",
        )
        return self.store.update(record["id"], status=status, pages=5)

    @staticmethod
    def _general_request() -> dict:
        return {"source": "general", "topic": "astronomy", "question_count": 3}

    @staticmethod
    def _pdf_request() -> dict:
        return {"source": "selected_pdf", "question_count": 3}

    def test_general_quiz_needs_no_header_and_returns_quiz_response(self):
        quiz = _quiz_response()
        with patch("app.routes.generate_quiz", return_value=quiz) as generate:
            response = self.client.post("/api/quiz", json=self._general_request())

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), quiz.model_dump(mode="json"))
        generate.assert_called_once()
        self.assertIsNone(generate.call_args.kwargs["selected_document_id"])
        self.assertIsNone(generate.call_args.kwargs["document_store"])

    def test_selected_pdf_quiz_passes_header_and_existing_document_store(self):
        quiz = _quiz_response("selected_pdf", self.document)
        with patch("app.routes.generate_quiz", return_value=quiz) as generate:
            response = self.client.post(
                "/api/quiz",
                json=self._pdf_request(),
                headers={"X-Selected-Document-ID": self.document["id"]},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), quiz.model_dump(mode="json"))
        generate.assert_called_once()
        self.assertEqual(
            generate.call_args.kwargs["selected_document_id"], self.document["id"]
        )
        self.assertIs(generate.call_args.kwargs["document_store"], self.store)

    def test_requested_question_type_is_passed_to_generation_service(self):
        with patch("app.routes.generate_quiz", return_value=_quiz_response()) as generate:
            response = self.client.post(
                "/api/quiz",
                json={**self._general_request(), "question_type": "multiple_select"},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(generate.call_args.args[0].question_type, "multiple_select")

    def test_missing_or_blank_selected_document_header_is_rejected(self):
        with patch("app.routes.generate_quiz") as generate:
            missing = self.client.post("/api/quiz", json=self._pdf_request())
            blank = self.client.post(
                "/api/quiz",
                json=self._pdf_request(),
                headers={"X-Selected-Document-ID": "   "},
            )

        self.assertEqual(missing.status_code, 400)
        self.assertEqual(blank.status_code, 400)
        self.assertIn("Select a ready PDF", missing.json()["detail"])
        generate.assert_not_called()

    def test_unknown_selected_document_maps_to_404(self):
        with patch("app.rag.retrieve_chunks_for_document") as retrieve:
            response = self.client.post(
                "/api/quiz",
                json=self._pdf_request(),
                headers={"X-Selected-Document-ID": "unknown-document"},
            )

        self.assertEqual(response.status_code, 404)
        self.assertIn("no longer exists", response.json()["detail"])
        retrieve.assert_not_called()

    def test_unready_selected_document_maps_to_409(self):
        document = self._create_document("Processing notes.pdf", PROCESSING)
        with patch("app.rag.retrieve_chunks_for_document") as retrieve:
            response = self.client.post(
                "/api/quiz",
                json=self._pdf_request(),
                headers={"X-Selected-Document-ID": document["id"]},
            )

        self.assertEqual(response.status_code, 409)
        self.assertIn("not ready", response.json()["detail"])
        retrieve.assert_not_called()

    def test_embedding_provider_mismatch_maps_to_409(self):
        with (
            patch.object(settings, "EMBEDDING_PROVIDER", "different-provider"),
            patch("app.rag.retrieve_chunks_for_document") as retrieve,
        ):
            response = self.client.post(
                "/api/quiz",
                json=self._pdf_request(),
                headers={"X-Selected-Document-ID": self.document["id"]},
            )

        self.assertEqual(response.status_code, 409)
        self.assertIn("incompatible search index", response.json()["detail"])
        retrieve.assert_not_called()

    def test_invalid_body_and_missing_general_topic_return_422(self):
        extra_document_id = self.client.post(
            "/api/quiz",
            json={**self._general_request(), "document_id": self.document["id"]},
        )
        missing_topic = self.client.post("/api/quiz", json={"source": "general"})
        invalid_count = self.client.post(
            "/api/quiz",
            json={**self._general_request(), "question_count": 0},
        )
        invalid_question_type = self.client.post(
            "/api/quiz",
            json={**self._general_request(), "question_type": "mixed"},
        )

        self.assertEqual(extra_document_id.status_code, 422)
        self.assertEqual(missing_topic.status_code, 422)
        self.assertEqual(invalid_count.status_code, 422)
        self.assertEqual(invalid_question_type.status_code, 422)

    def test_empty_pdf_retrieval_maps_to_422(self):
        with patch("app.rag.retrieve_chunks_for_document", return_value=[]):
            response = self.client.post(
                "/api/quiz",
                json=self._pdf_request(),
                headers={"X-Selected-Document-ID": self.document["id"]},
            )

        self.assertEqual(response.status_code, 422)
        self.assertIn("No readable evidence", response.json()["detail"])

    def test_gemini_generation_failure_maps_to_502_without_provider_details(self):
        with patch(
            "app.quiz_service.generate_gemini_text",
            side_effect=LLMError("private provider details", 502),
        ):
            response = self.client.post("/api/quiz", json=self._general_request())

        self.assertEqual(response.status_code, 502)
        self.assertIn("temporarily unavailable", response.json()["detail"])
        self.assertNotIn("private provider details", response.text)

    def test_gemini_timeout_maps_to_504_without_provider_details(self):
        with patch(
            "app.quiz_service.generate_gemini_text",
            side_effect=LLMError("private timeout details", 504),
        ):
            response = self.client.post("/api/quiz", json=self._general_request())

        self.assertEqual(response.status_code, 504)
        self.assertIn("temporarily unavailable", response.json()["detail"])
        self.assertNotIn("private timeout details", response.text)

    def test_existing_chat_shape_and_agent_sources_shape(self):
        chat_response = {
            "answer": "Chat answer",
            "sources": [],
            "session_id": "session-1",
        }

        class FakeAgentController:
            async def run_with_result(self, question, history):
                self.question = question
                self.history = history
                return SimpleNamespace(answer="Agent answer", sources=[])

        controller = FakeAgentController()
        with (
            patch("app.routes.rag.answer_question", return_value=chat_response),
            patch("app.routes.get_agent_controller", return_value=controller),
        ):
            chat = self.client.post(
                "/api/chat",
                json={"document_id": self.document["id"], "question": "Question"},
            )
            agent = self.client.post("/api/agent", json={"question": "General question"})

        self.assertEqual(chat.status_code, 200)
        self.assertEqual(chat.json(), chat_response)
        self.assertEqual(agent.status_code, 200)
        self.assertEqual(agent.json(), {"answer": "Agent answer", "sources": []})
        self.assertEqual(controller.question, "General question")


if __name__ == "__main__":
    unittest.main()
