import sys
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import account_documents, account_routes, llm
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

    def test_account_normal_chat_uses_account_document_retrieval(self):
        user_id = str(uuid.uuid4())
        document_id = str(uuid.uuid4())
        conversation_id = str(uuid.uuid4())
        document = {
            "id": document_id,
            "name": "account.pdf",
            "status": "ready",
            "embedding_provider": account_documents.settings.EMBEDDING_PROVIDER,
            "processing_attempt_id": str(uuid.uuid4()),
        }
        data = MagicMock()
        data.get_document.return_value = document
        data.find_conversation.return_value = {
            "id": conversation_id,
            "mode": "normal",
            "document_id": document_id,
        }
        data.messages_for_request.return_value = []
        data.list_messages.return_value = []
        data.list_chunks.return_value = [
            {
                "page": 1,
                "content": "Account PDF text",
                "embedding": [1.0, 0.0],
                "chunk_index": 0,
            }
        ]
        data.save_message.side_effect = lambda _conversation, _request, _role, content, sources=None: {
            "content": content,
            "sources": sources or [],
        }
        self.app.dependency_overrides[require_account] = lambda: AccountPrincipal(
            user_id=user_id,
            access_token="account-token",
        )

        def generate_with_real_prompt(question, chunks, history):
            llm._build_user_message(question, chunks)
            return "Account answer"

        with (
            patch.object(account_routes, "_data", return_value=data),
            patch.object(account_documents, "embed_query", return_value=[1.0, 0.0]),
            patch.object(
                account_routes,
                "generate_answer",
                side_effect=generate_with_real_prompt,
            ) as generate,
        ):
            response = self.client.post(
                "/api/account/chat",
                json={
                    "document_id": document_id,
                    "question": "Summarize",
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["answer"], "Account answer")
        self.assertEqual(response.json()["session_id"], conversation_id)
        generate.assert_called_once()
        self.assertEqual(
            generate.call_args.args[1][0]["source"],
            "account.pdf",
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
