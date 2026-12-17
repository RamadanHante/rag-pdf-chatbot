"""Authentication tests using generated keys and mocked Supabase responses."""
import json
import sys
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import jwt
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import account_routes, auth


class SupabaseJWTVerifierTests(unittest.TestCase):
    def setUp(self):
        self.private_key = ec.generate_private_key(ec.SECP256R1())
        self.jwk = json.loads(
            jwt.algorithms.ECAlgorithm.to_jwk(self.private_key.public_key())
        )
        self.jwk.update({"kid": "test-key", "alg": "ES256", "use": "sig"})
        self.subject = str(uuid.uuid4())
        self.issuer = "https://project.example.supabase.co/auth/v1"
        self.verifier = auth.SupabaseJWTVerifier(
            "https://project.example.supabase.co",
            issuer=self.issuer,
        )
        response = SimpleNamespace(
            status_code=200,
            json=lambda: {"keys": [self.jwk]},
        )
        self.jwks_patch = patch("app.auth.httpx.get", return_value=response)
        self.mock_get = self.jwks_patch.start()
        self.addCleanup(self.jwks_patch.stop)

    def _claims(self, **overrides):
        claims = {
            "iss": self.issuer,
            "aud": "authenticated",
            "sub": self.subject,
            "role": "authenticated",
            "iat": int(time.time()),
            "exp": int(time.time()) + 3600,
        }
        claims.update(overrides)
        return claims

    def _token(self, claims=None, private_key=None):
        return jwt.encode(
            claims or self._claims(),
            private_key or self.private_key,
            algorithm="ES256",
            headers={"kid": "test-key", "typ": "JWT"},
        )

    def test_valid_asymmetric_token_returns_subject(self):
        principal = self.verifier.verify(self._token())

        self.assertEqual(principal.user_id, self.subject)
        self.mock_get.assert_called_once_with(
            "https://project.example.supabase.co/auth/v1/.well-known/jwks.json",
            timeout=5.0,
        )

    def test_invalid_signature_is_rejected(self):
        other_key = ec.generate_private_key(ec.SECP256R1())

        with self.assertRaises(auth.InvalidAccessToken):
            self.verifier.verify(self._token(private_key=other_key))

    def test_expired_token_is_rejected(self):
        token = self._token(self._claims(exp=int(time.time()) - 1))

        with self.assertRaises(auth.InvalidAccessToken):
            self.verifier.verify(token)

    def test_wrong_issuer_is_rejected(self):
        token = self._token(self._claims(iss="https://other.example/auth/v1"))

        with self.assertRaises(auth.InvalidAccessToken):
            self.verifier.verify(token)

    def test_wrong_audience_is_rejected(self):
        token = self._token(self._claims(aud="anon"))

        with self.assertRaises(auth.InvalidAccessToken):
            self.verifier.verify(token)

    def test_valid_jwt_with_unsupported_signing_algorithm_is_rejected(self):
        token = jwt.encode(
            self._claims(),
            "test-only-signing-key-with-at-least-48-bytes-of-hmac-material",
            algorithm="HS384",
            headers={"kid": "test-key", "typ": "JWT"},
        )

        with self.assertRaises(auth.InvalidAccessToken):
            self.verifier.verify(token)

        self.mock_get.assert_not_called()

    def test_missing_subject_is_rejected(self):
        claims = self._claims()
        del claims["sub"]

        with self.assertRaises(auth.InvalidAccessToken):
            self.verifier.verify(self._token(claims))

    def test_not_before_is_enforced(self):
        token = self._token(self._claims(nbf=int(time.time()) + 3600))

        with self.assertRaises(auth.InvalidAccessToken):
            self.verifier.verify(token)

    def test_unknown_key_refreshes_jwks(self):
        token = self._token()
        rotated_private_key = ec.generate_private_key(ec.SECP256R1())
        rotated_jwk = json.loads(
            jwt.algorithms.ECAlgorithm.to_jwk(rotated_private_key.public_key())
        )
        rotated_jwk.update({"kid": "rotated-key", "alg": "ES256", "use": "sig"})
        rotated_token = jwt.encode(
            self._claims(),
            rotated_private_key,
            algorithm="ES256",
            headers={"kid": "rotated-key", "typ": "JWT"},
        )
        first_response = SimpleNamespace(
            status_code=200,
            json=lambda: {"keys": [self.jwk]},
        )
        rotated_response = SimpleNamespace(
            status_code=200,
            json=lambda: {"keys": [self.jwk, rotated_jwk]},
        )
        self.mock_get.side_effect = [first_response, rotated_response]

        with patch("app.auth.time.monotonic", side_effect=[100.0, 102.0]):
            self.verifier.verify(token)
            self.verifier.verify(rotated_token)

        self.assertEqual(self.mock_get.call_count, 2)

    def test_expired_jwks_cache_refreshes_before_verification(self):
        rotated_private_key = ec.generate_private_key(ec.SECP256R1())
        rotated_jwk = json.loads(
            jwt.algorithms.ECAlgorithm.to_jwk(rotated_private_key.public_key())
        )
        rotated_jwk.update({"kid": "test-key", "alg": "ES256", "use": "sig"})
        rotated_token = jwt.encode(
            self._claims(),
            rotated_private_key,
            algorithm="ES256",
            headers={"kid": "test-key", "typ": "JWT"},
        )
        self.mock_get.side_effect = [
            SimpleNamespace(status_code=200, json=lambda: {"keys": [self.jwk]}),
            SimpleNamespace(status_code=200, json=lambda: {"keys": [rotated_jwk]}),
        ]

        with patch(
            "app.auth.time.monotonic",
            side_effect=[100.0, 100.0 + auth.JWKS_CACHE_SECONDS + 1],
        ):
            self.verifier.verify(self._token())
            principal = self.verifier.verify(rotated_token)

        self.assertEqual(principal.user_id, self.subject)
        self.assertEqual(self.mock_get.call_count, 2)

    def test_malformed_jwks_key_is_rejected(self):
        self.mock_get.return_value = SimpleNamespace(
            status_code=200,
            json=lambda: {
                "keys": [{"kid": "test-key", "alg": "ES256", "kty": "EC"}]
            },
        )

        with self.assertRaises(auth.InvalidAccessToken):
            self.verifier.verify(self._token())

    def test_jwks_service_unavailable_fails_closed(self):
        self.mock_get.side_effect = httpx.ConnectError("unavailable")

        with self.assertRaises(auth.AuthenticationUnavailable):
            self.verifier.verify(self._token())

    def test_hs256_uses_auth_user_endpoint_without_signing_secret(self):
        verifier = auth.SupabaseJWTVerifier(
            "https://project.example.supabase.co",
            publishable_key="publishable-test-key",
            issuer=self.issuer,
        )
        token = jwt.encode(
            self._claims(),
            "test-only-signing-key-with-at-least-32-bytes",
            algorithm="HS256",
            headers={"typ": "JWT"},
        )
        response = SimpleNamespace(status_code=200, json=lambda: {"id": self.subject})

        with patch("app.auth.httpx.get", return_value=response) as auth_get:
            principal = verifier.verify(token)

        self.assertEqual(principal.user_id, self.subject)
        auth_get.assert_called_once_with(
            "https://project.example.supabase.co/auth/v1/user",
            headers={
                "apikey": "publishable-test-key",
                "Authorization": f"Bearer {token}",
            },
            timeout=5.0,
        )

    def test_hs256_invalid_signature_is_rejected_by_auth_server(self):
        verifier = auth.SupabaseJWTVerifier(
            "https://project.example.supabase.co",
            publishable_key="publishable-test-key",
            issuer=self.issuer,
        )
        token = jwt.encode(
            self._claims(),
            "incorrect-test-signing-key-with-at-least-32-bytes",
            algorithm="HS256",
            headers={"typ": "JWT"},
        )
        response = SimpleNamespace(status_code=401)

        with patch("app.auth.httpx.get", return_value=response):
            with self.assertRaises(auth.InvalidAccessToken):
                verifier.verify(token)

    def test_hs256_auth_service_unavailable_fails_closed(self):
        verifier = auth.SupabaseJWTVerifier(
            "https://project.example.supabase.co",
            publishable_key="publishable-test-key",
            issuer=self.issuer,
        )
        token = jwt.encode(
            self._claims(),
            "test-only-signing-key-with-at-least-32-bytes",
            algorithm="HS256",
            headers={"typ": "JWT"},
        )

        with patch(
            "app.auth.httpx.get",
            side_effect=httpx.ConnectError("unavailable"),
        ):
            with self.assertRaises(auth.AuthenticationUnavailable):
                verifier.verify(token)

    def test_hs256_wrong_claims_are_rejected_before_auth_request(self):
        verifier = auth.SupabaseJWTVerifier(
            "https://project.example.supabase.co",
            publishable_key="publishable-test-key",
            issuer=self.issuer,
        )
        token = jwt.encode(
            self._claims(aud="anon"),
            "test-only-signing-key-with-at-least-32-bytes",
            algorithm="HS256",
            headers={"typ": "JWT"},
        )

        with patch("app.auth.httpx.get") as auth_get:
            with self.assertRaises(auth.InvalidAccessToken):
                verifier.verify(token)

        auth_get.assert_not_called()

    def test_missing_bearer_is_rejected(self):
        app = FastAPI()
        app.include_router(account_routes.router)

        response = TestClient(app).get("/api/account/me")

        self.assertEqual(response.status_code, 401)

    def test_guest_only_request_cannot_authenticate_account_endpoint(self):
        app = FastAPI()
        app.include_router(account_routes.router)
        client = TestClient(app)
        client.cookies.set(
            "documind_guest",
            "guest-token",
            path="/api",
        )

        response = client.get("/api/account/me")

        self.assertEqual(response.status_code, 401)

    def test_mixed_account_and_guest_credentials_are_rejected(self):
        app = FastAPI()
        app.include_router(account_routes.router)
        client = TestClient(app)
        client.cookies.set(
            "documind_guest",
            "guest-token",
            path="/api",
        )

        response = client.get(
            "/api/account/me",
            headers={"Authorization": "Bearer account-token"},
        )

        self.assertEqual(response.status_code, 400)

    def test_account_endpoint_returns_only_verified_subject(self):
        app = FastAPI()
        app.include_router(account_routes.router)
        with patch(
            "app.auth.get_supabase_jwt_verifier",
            return_value=SimpleNamespace(
                verify=lambda token: auth.AccountPrincipal(self.subject)
            ),
        ):
            response = TestClient(app).get(
                "/api/account/me?account_id=attacker",
                headers={"Authorization": "Bearer verified-token"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"account_id": self.subject})

    def test_invalid_bearer_does_not_fall_back_to_guest_cookie(self):
        app = FastAPI()
        app.include_router(account_routes.router)
        with patch(
            "app.auth.get_supabase_jwt_verifier",
            return_value=SimpleNamespace(
                verify=lambda token: (_ for _ in ()).throw(auth.InvalidAccessToken())
            ),
        ):
            client = TestClient(app)
            client.cookies.set(
                "documind_guest",
                "valid-guest-cookie",
                path="/api",
            )
            response = client.get(
                "/api/account/me",
                headers={"Authorization": "Bearer invalid-token"},
            )

        self.assertEqual(response.status_code, 400)


if __name__ == "__main__":
    unittest.main()
