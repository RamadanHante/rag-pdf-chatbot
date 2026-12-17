"""Tests for per-guest document, PDF, chat, and vector namespaces."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import guest_sessions, routes
from app import guest_data
from app.config import settings
from app.guest_sessions import GuestSessionStore
from app.storage import DocumentStore


class GuestDataIsolationTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.data_patch = patch.object(settings, "DATA_DIR", Path(self.temp_dir.name))
        self.data_patch.start()
        self.addCleanup(self.data_patch.stop)

    def test_guest_namespaces_do_not_share_documents_or_files(self):
        first = guest_data._create_context(uuid.uuid4().hex)
        second = guest_data._create_context(uuid.uuid4().hex)
        document = first.document_store.create(
            "private.pdf",
            100,
            settings.EMBEDDING_PROVIDER,
            first.collection_name,
        )
        first.document_store.pdf_path(document["id"]).write_bytes(b"%PDF-1.4")

        self.assertIsNotNone(first.document_store.get(document["id"]))
        self.assertIsNone(second.document_store.get(document["id"]))
        self.assertTrue(first.document_store.pdf_path(document["id"]).is_file())
        self.assertFalse(second.document_store.pdf_path(document["id"]).exists())
        self.assertNotEqual(first.collection_name, second.collection_name)

    def test_every_non_public_data_route_requires_guest_context(self):
        public_routes = {"/api/health", "/api/settings"}
        protected_routes = {
            route.path: route
            for route in routes.router.routes
            if route.path not in public_routes
        }

        self.assertTrue(protected_routes)
        for path, route in protected_routes.items():
            with self.subTest(path=path):
                self.assertTrue(
                    any(
                        dependency.call is guest_data.get_guest_data_context
                        for dependency in route.dependant.dependencies
                    )
                )

    def test_legacy_ownerless_registry_is_not_loaded_into_guest_namespace(self):
        legacy_store = DocumentStore(settings.registry_path)
        legacy_document = legacy_store.create(
            "legacy.pdf",
            100,
            settings.EMBEDDING_PROVIDER,
            "legacy_collection",
        )
        guest = guest_data._create_context(uuid.uuid4().hex)

        self.assertIsNotNone(legacy_store.get(legacy_document["id"]))
        self.assertIsNone(guest.document_store.get(legacy_document["id"]))
        self.assertNotEqual(guest.document_store._path, settings.registry_path)

    def test_api_documents_and_chat_are_isolated_by_guest_cookie(self):
        guest_data._contexts.clear()
        session_store = GuestSessionStore(
            Path(self.temp_dir.name) / "guest_sessions.sqlite3"
        )
        with patch(
            "app.guest_sessions.get_guest_session_store",
            return_value=session_store,
        ):
            app = FastAPI()
            app.include_router(guest_sessions.router)
            app.include_router(routes.router)
            anonymous_client = TestClient(app, base_url="https://testserver")
            first_client = TestClient(app, base_url="https://testserver")
            second_client = TestClient(app, base_url="https://testserver")
            self.assertEqual(anonymous_client.get("/api/documents").status_code, 401)
            self.assertEqual(
                anonymous_client.get(
                    "/api/documents",
                    headers={"Authorization": "Bearer account-token"},
                ).status_code,
                400,
            )
            first_client.headers["Origin"] = settings.CORS_ORIGINS[0]
            second_client.headers["Origin"] = settings.CORS_ORIGINS[0]

            first_bootstrap = first_client.post("/api/guest/session")
            self.assertEqual(first_bootstrap.status_code, 200)
            first_token = first_client.cookies.get(
                settings.GUEST_SESSION_COOKIE_NAME
            )
            first_principal = session_store.validate_and_refresh(first_token)
            first_context = guest_data.get_guest_data_context(first_principal)
            document = first_context.document_store.create(
                "private.pdf",
                100,
                settings.EMBEDDING_PROVIDER,
                first_context.collection_name,
            )
            first_context.document_store.update(
                document["id"],
                status="ready",
                progress=100,
                pages=1,
                chunks=1,
            )
            first_context.document_store.pdf_path(document["id"]).write_bytes(
                b"%PDF-1.4"
            )
            first_context.chat_store.append_pair(
                "private-chat",
                document["id"],
                "question",
                "answer",
                [],
            )

            second_bootstrap = second_client.post("/api/guest/session")
            self.assertEqual(second_bootstrap.status_code, 200)
            self.assertEqual(
                [item["id"] for item in first_client.get("/api/documents").json()],
                [document["id"]],
            )
            self.assertEqual(second_client.get("/api/documents").json(), [])
            self.assertEqual(
                first_client.get("/api/chat/session/private-chat").status_code,
                200,
            )
            self.assertEqual(
                second_client.get("/api/chat/session/private-chat").status_code,
                404,
            )
            self.assertEqual(
                second_client.get(f"/api/documents/{document['id']}").status_code,
                404,
            )
            self.assertEqual(
                first_client.get(f"/api/documents/{document['id']}").status_code,
                200,
            )
            self.assertEqual(
                second_client.delete(f"/api/documents/{document['id']}").status_code,
                404,
            )
            self.assertEqual(
                second_client.post(
                    "/api/chat",
                    json={
                        "document_id": document["id"],
                        "question": "Can you find the answer?",
                        "session_id": "foreign-chat",
                    },
                ).status_code,
                404,
            )
            self.assertEqual(
                second_client.post(
                    "/api/quiz",
                    headers={"X-Selected-Document-ID": document["id"]},
                    json={"source": "selected_pdf", "question_count": 1},
                ).status_code,
                404,
            )
            self.assertEqual(
                second_client.post(
                    "/api/agent",
                    json={
                        "question": "Summarize this document.",
                        "document_id": document["id"],
                    },
                ).status_code,
                404,
            )
            self.assertEqual(
                second_client.post(
                    "/api/code/improve",
                    json={
                        "instructions": "Improve this code",
                        "language": "HTML",
                        "current_code": "<p>text</p>",
                        "document_id": document["id"],
                    },
                ).status_code,
                404,
            )
            self.assertEqual(
                first_client.get(
                    "/api/documents",
                    headers={"Authorization": "Bearer account-token"},
                ).status_code,
                400,
            )
            anonymous_client.close()
            first_client.close()
            second_client.close()


if __name__ == "__main__":
    unittest.main()
