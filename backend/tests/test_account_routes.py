import sys
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import account_routes
from app.auth import AccountPrincipal, require_account
from app.quiz_models import QuizResponse


class AccountRouteTests(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(account_routes.router)
        self.app = app
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def test_account_feature_routes_require_verified_account_dependency(self):
        self.assertEqual(
            self.client.post(
                "/api/account/quiz",
                json={
                    "source": "general",
                    "topic": "geography",
                    "question_count": 1,
                },
            ).status_code,
            401,
        )
        self.assertEqual(
            self.client.post(
                "/api/account/code",
                json={"instructions": "create a page", "language": "HTML"},
            ).status_code,
            401,
        )

    def test_general_quiz_uses_existing_generator_and_pdf_quiz_requires_selection(self):
        self.app.dependency_overrides[require_account] = lambda: AccountPrincipal(
            user_id=str(uuid.uuid4())
        )
        quiz = QuizResponse.model_validate(
            {
                "title": "Geography",
                "source": {"type": "general", "topic": "geography"},
                "questions": [
                    {
                        "id": "q1",
                        "prompt": "Question?",
                        "explanation": "Explanation.",
                        "source_pages": [],
                        "type": "true_false",
                        "correct_answer": True,
                    }
                ],
            }
        )
        with patch.object(account_routes, "generate_quiz", return_value=quiz) as generate:
            response = self.client.post(
                "/api/account/quiz",
                json={
                    "source": "general",
                    "topic": "geography",
                    "question_count": 1,
                },
            )
            self.assertEqual(response.status_code, 200)
            generate.assert_called_once()

            unavailable = self.client.post(
                "/api/account/quiz",
                json={"source": "selected_pdf", "question_count": 1},
            )
            self.assertEqual(unavailable.status_code, 400)
            generate.assert_called_once()

    def test_account_code_routes_use_existing_generator_and_validate_pdf_id(self):
        self.app.dependency_overrides[require_account] = lambda: AccountPrincipal(
            user_id=str(uuid.uuid4())
        )
        with patch.object(
            account_routes,
            "generate_code",
            new=AsyncMock(return_value=("<h1>Hi</h1>", "HTML")),
        ) as generate:
            response = self.client.post(
                "/api/account/code",
                json={"instructions": "create a page", "language": "HTML"},
            )
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["code"], "<h1>Hi</h1>")
            generate.assert_awaited_once()

            unavailable = self.client.post(
                "/api/account/code/improve",
                json={
                    "instructions": "improve this",
                    "language": "HTML",
                    "current_code": "<h1>Hi</h1>",
                    "document_id": "foreign-document",
                },
            )
            self.assertEqual(unavailable.status_code, 422)
            generate.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
