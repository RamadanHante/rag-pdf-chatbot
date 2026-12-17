import sys
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import account_routes
from app.auth import AccountPrincipal, require_account
from app.config import settings


USER_A = str(uuid.UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
USER_B = str(uuid.UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"))
DOCUMENT_A = str(uuid.UUID("11111111-1111-4111-8111-111111111111"))
DOCUMENT_B = str(uuid.UUID("22222222-2222-4222-8222-222222222222"))
CONVERSATION_B = str(uuid.UUID("33333333-3333-4333-8333-333333333333"))


class SupabaseRlsFixture:
    def __init__(self):
        self.documents = {
            DOCUMENT_A: {
                "id": DOCUMENT_A,
                "owner_id": USER_A,
                "name": "a.pdf",
                "status": "ready",
                "embedding_provider": settings.EMBEDDING_PROVIDER,
                "processing_attempt_id": str(uuid.uuid4()),
                "storage_path": f"{USER_A}/{DOCUMENT_A}.pdf",
            },
            DOCUMENT_B: {
                "id": DOCUMENT_B,
                "owner_id": USER_B,
                "name": "b.pdf",
                "status": "ready",
                "embedding_provider": settings.EMBEDDING_PROVIDER,
                "processing_attempt_id": str(uuid.uuid4()),
                "storage_path": f"{USER_B}/{DOCUMENT_B}.pdf",
            },
        }
        self.conversations = {
            CONVERSATION_B: {
                "id": CONVERSATION_B,
                "owner_id": USER_B,
                "mode": "normal",
                "document_id": DOCUMENT_B,
            }
        }
        self.calls = []

    def request(self, method, url, *, params=None, headers=None, **_kwargs):
        self.calls.append((method, url, params or {}, headers or {}))
        auth = (headers or {}).get("Authorization", "")
        user_id = {"Bearer token-a": USER_A, "Bearer token-b": USER_B}.get(auth)
        path = httpx.URL(url).path
        query = params or {}
        if path.endswith("/account_documents") and method == "GET":
            record = self.documents.get(query.get("id", "").removeprefix("eq."))
            owner_filter = query.get("owner_id")
            if (
                user_id
                and record
                and record["owner_id"] == user_id
                and owner_filter == f"eq.{user_id}"
            ):
                return httpx.Response(200, json=[record])
            return httpx.Response(200, json=[])
        if path.endswith("/account_conversations") and method == "GET":
            record = self.conversations.get(query.get("id", "").removeprefix("eq."))
            if user_id and record and record["owner_id"] == user_id:
                return httpx.Response(200, json=[record])
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=[])


class AccountOwnershipTests(unittest.TestCase):
    def setUp(self):
        self.app = FastAPI()
        self.app.include_router(account_routes.router)
        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)
        self.fixture = SupabaseRlsFixture()
        self.app.dependency_overrides[require_account] = lambda: AccountPrincipal(
            user_id=USER_A,
            access_token="token-a",
        )
        self.settings_patch = patch.multiple(
            settings,
            SUPABASE_URL="https://project.example",
            SUPABASE_PUBLISHABLE_KEY="publishable-test",
        )
        self.settings_patch.start()
        self.addCleanup(self.settings_patch.stop)
        self.request_patch = patch("app.account_data.httpx.request", self.fixture.request)
        self.request_patch.start()
        self.addCleanup(self.request_patch.stop)

    def test_account_a_can_read_own_pdf_but_not_account_b_pdf(self):
        own = self.client.get(f"/api/account/documents/{DOCUMENT_A}")
        foreign = self.client.get(f"/api/account/documents/{DOCUMENT_B}")

        self.assertEqual(own.status_code, 200)
        self.assertEqual(own.json()["id"], DOCUMENT_A)
        self.assertEqual(foreign.status_code, 404)
        self.assertTrue(
            all(call[3].get("Authorization") == "Bearer token-a" for call in self.fixture.calls)
        )
        self.assertTrue(
            all(call[3].get("apikey") == "publishable-test" for call in self.fixture.calls)
        )
        self.assertTrue(
            all("service_role" not in repr(call[3]).lower() for call in self.fixture.calls)
        )

    def test_account_a_cannot_restore_account_b_conversation(self):
        response = self.client.get(
            f"/api/account/chat/session/{CONVERSATION_B}",
            params={"document_id": DOCUMENT_B},
        )

        self.assertEqual(response.status_code, 404)

    def test_account_a_cannot_retrieve_account_b_pdf_chunks(self):
        with patch.object(
            account_routes, "retrieve_account_chunks"
        ) as retrieve, patch("app.account_documents.embed_query") as embed:
            response = self.client.post(
                "/api/account/chat",
                json={
                    "document_id": DOCUMENT_B,
                    "question": "What does this document say?",
                },
            )

        self.assertEqual(response.status_code, 404)
        retrieve.assert_not_called()
        embed.assert_not_called()


if __name__ == "__main__":
    unittest.main()
