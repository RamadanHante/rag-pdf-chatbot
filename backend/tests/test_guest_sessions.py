"""Guest-session storage and dependency tests."""
import hashlib
import sqlite3
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from app import guest_sessions
from app.config import _bool, _guest_session_cookie_secure, settings


class GuestSessionConfigTests(unittest.TestCase):
    def test_invalid_boolean_configuration_is_rejected(self):
        with patch.dict("os.environ", {"TEST_BOOLEAN_SETTING": "tru"}):
            with self.assertRaises(ValueError):
                _bool("TEST_BOOLEAN_SETTING", True)

    def test_insecure_cookie_requires_development_environment(self):
        with patch.dict(
            "os.environ",
            {
                "APP_ENV": "production",
                "GUEST_SESSION_COOKIE_SECURE": "false",
            },
        ):
            with self.assertRaises(ValueError):
                _guest_session_cookie_secure()

    def test_insecure_cookie_is_allowed_for_development(self):
        with patch.dict(
            "os.environ",
            {
                "APP_ENV": "development",
                "GUEST_SESSION_COOKIE_SECURE": "false",
            },
        ):
            self.assertFalse(_guest_session_cookie_secure())


class GuestSessionStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.now = 1_000_000.0
        self.store = guest_sessions.GuestSessionStore(
            Path(self.temp_dir.name) / "guest_sessions.sqlite3",
            clock=lambda: self.now,
        )

    def test_only_token_hash_is_stored(self):
        issued = self.store.create()

        with closing(sqlite3.connect(self.store._path)) as connection:
            row = connection.execute(
                "SELECT token_hash, session_id FROM guest_sessions"
            ).fetchone()

        self.assertEqual(
            row[0],
            hashlib.sha256(issued.token.encode("ascii")).hexdigest(),
        )
        self.assertNotIn(issued.token.encode("ascii"), self.store._path.read_bytes())
        self.assertEqual(row[1], issued.principal.session_id)

    def test_valid_activity_refreshes_the_30_day_expiry(self):
        issued = self.store.create()
        self.now += 29 * 24 * 60 * 60

        principal = self.store.validate_and_refresh(issued.token)

        self.assertEqual(principal, issued.principal)
        with closing(sqlite3.connect(self.store._path)) as connection:
            expires_at = connection.execute(
                "SELECT expires_at FROM guest_sessions"
            ).fetchone()[0]
        self.assertEqual(expires_at, self.now + settings.GUEST_SESSION_IDLE_SECONDS)

    def test_expired_session_is_rejected(self):
        issued = self.store.create()
        self.now += settings.GUEST_SESSION_IDLE_SECONDS

        self.assertIsNone(self.store.validate_and_refresh(issued.token))

    def test_unknown_and_malformed_tokens_are_rejected(self):
        self.assertIsNone(self.store.validate_and_refresh("unknown-token"))
        self.assertIsNone(self.store.validate_and_refresh("x" * 43))

    def test_concurrent_session_creation_returns_distinct_identities(self):
        with ThreadPoolExecutor(max_workers=8) as executor:
            sessions = list(executor.map(lambda _: self.store.create(), range(16)))

        self.assertEqual(len({session.token for session in sessions}), 16)
        self.assertEqual(
            len({session.principal.session_id for session in sessions}), 16
        )

    def test_concurrent_refresh_preserves_the_session_identity(self):
        issued = self.store.create()

        with ThreadPoolExecutor(max_workers=8) as executor:
            principals = list(
                executor.map(
                    lambda _: self.store.validate_and_refresh(issued.token),
                    range(16),
                )
            )

        self.assertEqual(principals, [issued.principal] * 16)

    def test_missing_server_registry_does_not_restore_a_session(self):
        issued = self.store.create()
        self.store._path.unlink()
        restarted_store = guest_sessions.GuestSessionStore(
            self.store._path,
            clock=lambda: self.now,
        )

        self.assertIsNone(restarted_store.validate_and_refresh(issued.token))


class GuestSessionRouteTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.store = guest_sessions.GuestSessionStore(
            Path(self.temp_dir.name) / "guest_sessions.sqlite3"
        )
        self.store_patch = patch(
            "app.guest_sessions.get_guest_session_store",
            return_value=self.store,
        )
        self.store_patch.start()
        self.addCleanup(self.store_patch.stop)

        app = FastAPI()
        app.include_router(guest_sessions.router)

        @app.get("/api/guest/protected")
        def protected_guest_route(
            principal: guest_sessions.GuestPrincipal = Depends(
                guest_sessions.require_guest_session
            ),
        ):
            return {"active": True, "session_id": principal.session_id}

        @app.post("/api/guest/protected")
        def mutate_guest_data(
            principal: guest_sessions.GuestPrincipal = Depends(
                guest_sessions.require_guest_session
            ),
        ):
            return {"active": True, "session_id": principal.session_id}

        self.client = TestClient(app, base_url="https://testserver")
        self.client.headers["Origin"] = settings.CORS_ORIGINS[0]

    def test_bootstrap_issues_secure_http_only_host_cookie(self):
        response = self.client.post("/api/guest/session")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"active": True})
        cookie = response.headers["set-cookie"]
        self.assertIn("HttpOnly", cookie)
        self.assertIn("Secure", cookie)
        self.assertIn("SameSite=lax", cookie)
        self.assertIn("Path=/api", cookie)
        self.assertNotIn("Domain=", cookie)
        self.assertNotIn("session_id", response.text)

    def test_guest_dependency_accepts_issued_cookie_and_refreshes_it(self):
        self.client.post("/api/guest/session")

        response = self.client.get("/api/guest/protected")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertIn("max-age=2592000", response.headers["set-cookie"].lower())

    def test_missing_cookie_is_rejected(self):
        response = self.client.get("/api/guest/protected")

        self.assertEqual(response.status_code, 401)

    def test_unknown_cookie_is_rejected(self):
        self.client.cookies.set(
            settings.GUEST_SESSION_COOKIE_NAME,
            "A" * 43,
            path=settings.GUEST_SESSION_COOKIE_PATH,
        )

        response = self.client.get("/api/guest/protected")

        self.assertEqual(response.status_code, 401)

    def test_guest_dependency_rejects_account_bearer(self):
        response = self.client.get(
            "/api/guest/protected",
            headers={"Authorization": "Bearer account-token"},
        )

        self.assertEqual(response.status_code, 400)

    def test_cookie_authenticated_mutation_requires_an_origin(self):
        self.client.post("/api/guest/session")

        response = self.client.post(
            "/api/guest/protected",
            headers={"Origin": ""},
        )

        self.assertEqual(response.status_code, 403)

    def test_cookie_authenticated_mutation_rejects_disallowed_origin(self):
        self.client.post("/api/guest/session")

        response = self.client.post(
            "/api/guest/protected",
            headers={"Origin": "https://attacker.example"},
        )

        self.assertEqual(response.status_code, 403)

    def test_cookie_authenticated_mutation_accepts_configured_origin(self):
        self.client.post("/api/guest/session")

        response = self.client.post("/api/guest/protected")

        self.assertEqual(response.status_code, 200, response.text)

    def test_expired_cookie_requires_explicit_recovery(self):
        self.client.post("/api/guest/session")
        cookie_name = settings.GUEST_SESSION_COOKIE_NAME
        expired_token = self.client.cookies.get(cookie_name)
        with closing(sqlite3.connect(self.store._path)) as connection:
            connection.execute(
                "UPDATE guest_sessions SET expires_at = 0 WHERE token_hash = ?",
                (hashlib.sha256(expired_token.encode("ascii")).hexdigest(),),
            )
            connection.commit()

        denied = self.client.post("/api/guest/session")
        recovered = self.client.post("/api/guest/session/recover")

        self.assertEqual(denied.status_code, 401)
        self.assertEqual(recovered.status_code, 200)
        self.assertEqual(
            recovered.json(),
            {"active": True, "previous_session_unavailable": True},
        )
        self.assertNotEqual(self.client.cookies.get(cookie_name), expired_token)

    def test_recovery_keeps_a_valid_session(self):
        self.client.post("/api/guest/session")
        token = self.client.cookies.get(settings.GUEST_SESSION_COOKIE_NAME)

        response = self.client.post("/api/guest/session/recover")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"active": True, "previous_session_unavailable": False},
        )
        self.assertEqual(
            self.client.cookies.get(settings.GUEST_SESSION_COOKIE_NAME), token
        )

    def test_recovery_does_not_delete_previous_guest_files(self):
        guest_data = Path(self.temp_dir.name) / "guest_data" / "unavailable"
        guest_data.mkdir(parents=True)
        previous_pdf = guest_data / "previous.pdf"
        previous_pdf.write_bytes(b"existing guest PDF")
        self.client.cookies.set(
            settings.GUEST_SESSION_COOKIE_NAME,
            "A" * 43,
            path=settings.GUEST_SESSION_COOKIE_PATH,
        )

        response = self.client.post("/api/guest/session/recover")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(previous_pdf.read_bytes(), b"existing guest PDF")

    def test_logout_revokes_session_and_expires_cookie(self):
        self.client.post("/api/guest/session")
        token = self.client.cookies.get(settings.GUEST_SESSION_COOKIE_NAME)

        response = self.client.delete("/api/guest/session")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"active": False})
        self.assertIn("max-age=0", response.headers["set-cookie"].lower())
        self.assertIsNone(self.client.cookies.get(settings.GUEST_SESSION_COOKIE_NAME))
        self.assertIsNone(self.store.validate_and_refresh(token))

    def test_session_bootstrap_rejects_missing_origin(self):
        response = self.client.post(
            "/api/guest/session",
            headers={"Origin": ""},
        )

        self.assertEqual(response.status_code, 403)


if __name__ == "__main__":
    unittest.main()
