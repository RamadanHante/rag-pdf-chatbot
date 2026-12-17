"""Supabase access-token verification and account request dependency."""
from dataclasses import dataclass, field
from functools import lru_cache
import math
import threading
import time
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

import httpx
import jwt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from jwt.exceptions import PyJWTError

from .config import settings

AUDIENCE = "authenticated"
ASYMMETRIC_ALGORITHMS = frozenset({"ES256", "RS256"})
AUTH_SERVER_ALGORITHM = "HS256"
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
JWKS_CACHE_SECONDS = 600
UNKNOWN_KEY_REFRESH_SECONDS = 1
MAX_ACCESS_TOKEN_LENGTH = 16_384


class InvalidAccessToken(ValueError):
    """The supplied bearer token is not a valid account access token."""


class AuthenticationUnavailable(RuntimeError):
    """Token verification cannot be completed with the current configuration."""


@dataclass(frozen=True)
class AccountPrincipal:
    user_id: str
    access_token: str = field(default="", repr=False, compare=False)


class _JwksKeyCache:
    def __init__(self, jwks_url: str, timeout: float = 5.0):
        self._jwks_url = jwks_url
        self._timeout = timeout
        self._lock = threading.Lock()
        self._keys: dict[str, dict[str, Any]] = {}
        self._expires_at = 0.0
        self._last_refresh_at = 0.0

    def get_key(self, kid: str, algorithm: str) -> Any:
        with self._lock:
            now = time.monotonic()
            cached = self._keys.get(kid)
            if now >= self._expires_at or (
                cached is None
                and now - self._last_refresh_at >= UNKNOWN_KEY_REFRESH_SECONDS
            ):
                self._refresh(now)
                cached = self._keys.get(kid)

            if cached is None or cached.get("alg") != algorithm:
                raise InvalidAccessToken("The token signing key is not recognized.")
            if cached.get("use") not in (None, "sig"):
                raise InvalidAccessToken("The token signing key cannot sign tokens.")
            key_ops = cached.get("key_ops")
            if key_ops is not None and "verify" not in key_ops:
                raise InvalidAccessToken("The token signing key cannot verify tokens.")

            try:
                return jwt.PyJWK.from_dict(cached, algorithm=algorithm).key
            except (PyJWTError, TypeError, ValueError) as exc:
                raise InvalidAccessToken("The token signing key is invalid.") from exc

    def _refresh(self, now: float) -> None:
        try:
            response = httpx.get(self._jwks_url, timeout=self._timeout)
        except httpx.RequestError as exc:
            raise AuthenticationUnavailable(
                "The Supabase signing keys are temporarily unavailable."
            ) from exc

        if response.status_code != 200:
            raise AuthenticationUnavailable(
                "The Supabase signing keys are temporarily unavailable."
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise AuthenticationUnavailable(
                "The Supabase signing-key response is invalid."
            ) from exc

        raw_keys = payload.get("keys") if isinstance(payload, dict) else None
        if not isinstance(raw_keys, list):
            raise AuthenticationUnavailable(
                "The Supabase signing-key response is invalid."
            )

        keys = {}
        for item in raw_keys:
            if not isinstance(item, dict):
                continue
            kid = item.get("kid")
            algorithm = item.get("alg")
            if (
                isinstance(kid, str)
                and kid
                and isinstance(algorithm, str)
                and algorithm in ASYMMETRIC_ALGORITHMS
                and item.get("kty")
            ):
                keys[kid] = item

        self._keys = keys
        self._expires_at = now + JWKS_CACHE_SECONDS
        self._last_refresh_at = now


class SupabaseJWTVerifier:
    """Verify asymmetric JWTs locally and legacy HS256 tokens via Supabase Auth."""

    def __init__(
        self,
        supabase_url: str,
        publishable_key: str = "",
        issuer: str = "",
        timeout: float = 5.0,
    ):
        parsed_url = urlsplit(supabase_url)
        if (
            parsed_url.scheme not in {"https", "http"}
            or not parsed_url.hostname
            or (
                parsed_url.scheme != "https"
                and parsed_url.hostname not in _LOOPBACK_HOSTS
            )
            or parsed_url.username
            or parsed_url.password
            or parsed_url.path not in ("", "/")
            or parsed_url.query
            or parsed_url.fragment
        ):
            raise ValueError("SUPABASE_URL must be a valid HTTPS project URL.")

        self._auth_url = f"{supabase_url.rstrip('/')}/auth/v1"
        self._issuer = issuer or f"{self._auth_url}"
        parsed_issuer = urlsplit(self._issuer)
        if (
            parsed_issuer.scheme not in {"https", "http"}
            or not parsed_issuer.hostname
            or (
                parsed_issuer.scheme != "https"
                and parsed_issuer.hostname not in _LOOPBACK_HOSTS
            )
        ):
            raise ValueError("SUPABASE_JWT_ISSUER must use HTTPS.")
        self._publishable_key = publishable_key
        self._timeout = timeout
        self._jwks = _JwksKeyCache(
            f"{self._auth_url}/.well-known/jwks.json",
            timeout=timeout,
        )

    def verify(self, token: str) -> AccountPrincipal:
        if not isinstance(token, str) or not token or len(token) > MAX_ACCESS_TOKEN_LENGTH:
            raise InvalidAccessToken("The bearer token is invalid.")

        try:
            header = jwt.get_unverified_header(token)
        except PyJWTError as exc:
            raise InvalidAccessToken("The bearer token is malformed.") from exc

        algorithm = header.get("alg")
        if not isinstance(algorithm, str):
            raise InvalidAccessToken("The bearer token algorithm is not supported.")
        if header.get("typ") not in (None, "JWT"):
            raise InvalidAccessToken("The bearer token type is invalid.")

        if algorithm == AUTH_SERVER_ALGORITHM:
            return self._verify_with_auth_server(token)
        if algorithm not in ASYMMETRIC_ALGORITHMS:
            raise InvalidAccessToken("The bearer token algorithm is not supported.")

        kid = header.get("kid")
        if not isinstance(kid, str) or not kid or len(kid) > 256:
            raise InvalidAccessToken("The bearer token has no valid key identifier.")

        key = self._jwks.get_key(kid, algorithm)
        try:
            claims = jwt.decode(
                token,
                key,
                algorithms=[algorithm],
                issuer=self._issuer,
                audience=AUDIENCE,
                options={"require": ["exp", "iss", "aud", "sub"]},
            )
        except (PyJWTError, TypeError, ValueError, OverflowError) as exc:
            raise InvalidAccessToken("The bearer token is invalid or expired.") from exc
        return self._principal_from_claims(claims, token)

    def _verify_with_auth_server(self, token: str) -> AccountPrincipal:
        if not self._publishable_key:
            raise AuthenticationUnavailable(
                "SUPABASE_PUBLISHABLE_KEY is required to validate legacy HS256 tokens."
            )

        # These claims are only policy-checked here; Auth's /user response below
        # is still required to establish that the HS256 signature is valid.
        try:
            claims = jwt.decode(
                token,
                options={
                    "verify_signature": False,
                    "verify_exp": False,
                    "verify_nbf": False,
                    "verify_iss": False,
                    "verify_aud": False,
                },
                algorithms=[AUTH_SERVER_ALGORITHM],
            )
        except PyJWTError as exc:
            raise InvalidAccessToken("The bearer token is malformed.") from exc

        subject = self._validate_unverified_claims(claims)
        try:
            response = httpx.get(
                f"{self._auth_url}/user",
                headers={
                    "apikey": self._publishable_key,
                    "Authorization": f"Bearer {token}",
                },
                timeout=self._timeout,
            )
        except httpx.RequestError as exc:
            raise AuthenticationUnavailable(
                "Supabase Auth is temporarily unavailable."
            ) from exc

        if response.status_code in (401, 403):
            raise InvalidAccessToken("The bearer token is invalid or expired.")
        if response.status_code != 200:
            raise AuthenticationUnavailable(
                "Supabase Auth could not validate the bearer token."
            )
        try:
            user = response.json()
        except ValueError as exc:
            raise AuthenticationUnavailable(
                "Supabase Auth returned an invalid user response."
            ) from exc
        if not isinstance(user, dict) or user.get("id") != subject:
            raise InvalidAccessToken("The verified token subject does not match the user.")
        return AccountPrincipal(user_id=subject, access_token=token)

    def _validate_unverified_claims(self, claims: Any) -> str:
        if not isinstance(claims, dict):
            raise InvalidAccessToken("The bearer token claims are invalid.")
        if claims.get("iss") != self._issuer:
            raise InvalidAccessToken("The bearer token issuer is invalid.")

        audience = claims.get("aud")
        if audience != AUDIENCE and not (
            isinstance(audience, list) and AUDIENCE in audience
        ):
            raise InvalidAccessToken("The bearer token audience is invalid.")

        now = time.time()
        expires_at = claims.get("exp")
        if (
            isinstance(expires_at, bool)
            or not isinstance(expires_at, (int, float))
            or (isinstance(expires_at, float) and not math.isfinite(expires_at))
            or expires_at <= now
        ):
            raise InvalidAccessToken("The bearer token is expired or has no expiry.")

        not_before = claims.get("nbf")
        if not_before is not None and (
            isinstance(not_before, bool)
            or not isinstance(not_before, (int, float))
            or (isinstance(not_before, float) and not math.isfinite(not_before))
            or not_before > now
        ):
            raise InvalidAccessToken("The bearer token is not yet valid.")

        return self._validated_subject(claims)

    @staticmethod
    def _principal_from_claims(
        claims: Any, token: str = ""
    ) -> AccountPrincipal:
        if not isinstance(claims, dict):
            raise InvalidAccessToken("The bearer token claims are invalid.")
        return AccountPrincipal(
            user_id=SupabaseJWTVerifier._validated_subject(claims),
            access_token=token,
        )

    @staticmethod
    def _validated_subject(claims: dict[str, Any]) -> str:
        subject = claims.get("sub")
        if not isinstance(subject, str) or not subject:
            raise InvalidAccessToken("The bearer token has no subject.")
        if claims.get("role") != "authenticated":
            raise InvalidAccessToken("The bearer token is not an authenticated user token.")
        try:
            return str(UUID(subject))
        except ValueError as exc:
            raise InvalidAccessToken("The bearer token subject is invalid.") from exc


@lru_cache(maxsize=4)
def _configured_verifier(
    supabase_url: str, issuer: str, publishable_key: str
) -> SupabaseJWTVerifier:
    try:
        return SupabaseJWTVerifier(
            supabase_url=supabase_url,
            issuer=issuer,
            publishable_key=publishable_key,
        )
    except ValueError as exc:
        raise AuthenticationUnavailable(
            "Supabase token verification is not configured correctly."
        ) from exc


def get_supabase_jwt_verifier() -> SupabaseJWTVerifier:
    if not settings.SUPABASE_URL:
        raise AuthenticationUnavailable(
            "Supabase token verification is not configured."
        )
    return _configured_verifier(
        settings.SUPABASE_URL,
        settings.SUPABASE_JWT_ISSUER,
        settings.SUPABASE_PUBLISHABLE_KEY,
    )


_bearer_scheme = HTTPBearer(auto_error=False)


def require_account(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
) -> AccountPrincipal:
    if (
        credentials is None
        or credentials.scheme.lower() != "bearer"
        or not credentials.credentials
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="A valid Supabase access token is required.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if settings.GUEST_SESSION_COOKIE_NAME in request.cookies:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Use either account or guest authentication, not both.",
        )

    try:
        return get_supabase_jwt_verifier().verify(credentials.credentials)
    except InvalidAccessToken as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="The Supabase access token is invalid or expired.",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc
    except AuthenticationUnavailable as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Account authentication is temporarily unavailable.",
        ) from exc
