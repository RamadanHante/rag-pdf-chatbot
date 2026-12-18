"""Opaque guest-session cookies and guest request dependency."""
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import secrets
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Callable, Iterator, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status

from .config import settings

router = APIRouter(prefix="/api/guest", tags=["guest-session"])
_SAFE_HTTP_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


@dataclass(frozen=True)
class GuestPrincipal:
    session_id: str


@dataclass(frozen=True)
class IssuedGuestSession:
    principal: GuestPrincipal
    token: str


class GuestSessionStore:
    """Store only token hashes and refresh their inactivity expiry atomically."""

    def __init__(
        self,
        path: Path,
        *,
        idle_seconds: int = 30 * 24 * 60 * 60,
        clock: Callable[[], float] = time.time,
    ):
        if idle_seconds <= 0:
            raise ValueError("Guest session lifetime must be positive.")
        self._path = path
        self._idle_seconds = idle_seconds
        self._clock = clock
        self._initialize_lock = threading.Lock()
        self._initialized = False

    def _connect(self) -> sqlite3.Connection:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(
            self._path,
            timeout=5,
            isolation_level=None,
        )
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 5000")
        return connection

    def _initialize(self) -> None:
        if self._initialized:
            return
        with self._initialize_lock:
            if self._initialized:
                return
            connection = self._connect()
            try:
                connection.execute("PRAGMA journal_mode = WAL")
                connection.execute(
                    """
                    CREATE TABLE IF NOT EXISTS guest_sessions (
                        token_hash TEXT PRIMARY KEY,
                        session_id TEXT NOT NULL UNIQUE,
                        expires_at REAL NOT NULL
                    )
                    """
                )
            finally:
                connection.close()
            self._initialized = True

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        self._initialize()
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            yield connection
        except Exception:
            connection.rollback()
            raise
        else:
            connection.commit()
        finally:
            connection.close()

    @staticmethod
    def _token_hash(token: str) -> Optional[str]:
        if (
            not isinstance(token, str)
            or len(token) != 43
            or any(character not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for character in token)
        ):
            return None
        return hashlib.sha256(token.encode("ascii")).hexdigest()

    def create(self) -> IssuedGuestSession:
        token = secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(token.encode("ascii")).hexdigest()
        session_id = uuid.uuid4().hex
        now = self._clock()
        expires_at = now + self._idle_seconds
        with self._transaction() as connection:
            connection.execute(
                "DELETE FROM guest_sessions WHERE expires_at <= ?", (now,)
            )
            connection.execute(
                """
                INSERT INTO guest_sessions (token_hash, session_id, expires_at)
                VALUES (?, ?, ?)
                """,
                (token_hash, session_id, expires_at),
            )
        return IssuedGuestSession(
            principal=GuestPrincipal(session_id=session_id),
            token=token,
        )

    def validate_and_refresh(self, token: str) -> Optional[GuestPrincipal]:
        token_hash = self._token_hash(token)
        if token_hash is None:
            return None

        now = self._clock()
        expires_at = now + self._idle_seconds
        with self._transaction() as connection:
            row = connection.execute(
                """
                SELECT session_id, expires_at
                FROM guest_sessions
                WHERE token_hash = ?
                """,
                (token_hash,),
            ).fetchone()
            if row is None:
                return None
            if row["expires_at"] <= now:
                connection.execute(
                    "DELETE FROM guest_sessions WHERE token_hash = ?",
                    (token_hash,),
                )
                return None
            connection.execute(
                "UPDATE guest_sessions SET expires_at = ? WHERE token_hash = ?",
                (expires_at, token_hash),
            )
            return GuestPrincipal(session_id=row["session_id"])

    def revoke(self, token: str) -> bool:
        token_hash = self._token_hash(token)
        if token_hash is None:
            return False
        with self._transaction() as connection:
            result = connection.execute(
                "DELETE FROM guest_sessions WHERE token_hash = ?",
                (token_hash,),
            )
            return result.rowcount > 0


_store: Optional[GuestSessionStore] = None
_store_lock = threading.Lock()


def get_guest_session_store() -> GuestSessionStore:
    global _store
    if _store is None:
        with _store_lock:
            if _store is None:
                _store = GuestSessionStore(
                    settings.guest_session_db_path,
                    idle_seconds=settings.GUEST_SESSION_IDLE_SECONDS,
                )
    return _store


def _set_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        key=settings.GUEST_SESSION_COOKIE_NAME,
        value=token,
        max_age=settings.GUEST_SESSION_IDLE_SECONDS,
        path=settings.GUEST_SESSION_COOKIE_PATH,
        secure=settings.GUEST_SESSION_COOKIE_SECURE,
        httponly=True,
        samesite="lax",
    )


def _reject_account_credentials(request: Request) -> None:
    if request.headers.get("authorization") is not None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Use either account or guest authentication, not both.",
        )


def _validate_origin(request: Request) -> None:
    origin = request.headers.get("origin")
    if not origin or origin not in settings.CORS_ORIGINS:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="A configured Origin is required for guest requests.",
        )


def require_guest_session(
    request: Request,
    response: Response,
) -> GuestPrincipal:
    _reject_account_credentials(request)
    if request.method.upper() not in _SAFE_HTTP_METHODS:
        _validate_origin(request)
    token = request.cookies.get(settings.GUEST_SESSION_COOKIE_NAME)
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="A valid guest session is required.",
        )

    principal = get_guest_session_store().validate_and_refresh(token)
    if principal is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="The guest session is unavailable or expired. Recover it to start a new guest session.",
        )
    _set_cookie(response, token)
    return principal


@router.post("/session")
def start_guest_session(request: Request, response: Response):
    """Create a session when absent, or refresh an existing valid session."""
    _reject_account_credentials(request)
    _validate_origin(request)

    token = request.cookies.get(settings.GUEST_SESSION_COOKIE_NAME)
    if token:
        principal = get_guest_session_store().validate_and_refresh(token)
        if principal is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="The guest session is unavailable or expired. Recover it to start a new guest session.",
            )
        _set_cookie(response, token)
        return {"active": True}

    issued = get_guest_session_store().create()
    _set_cookie(response, issued.token)
    return {"active": True}


@router.post("/session/recover")
def recover_guest_session(request: Request, response: Response):
    """Start a new isolated session without adopting any prior server data."""
    _reject_account_credentials(request)
    _validate_origin(request)

    token = request.cookies.get(settings.GUEST_SESSION_COOKIE_NAME)
    if token and get_guest_session_store().validate_and_refresh(token):
        _set_cookie(response, token)
        return {"active": True, "previous_session_unavailable": False}

    issued = get_guest_session_store().create()
    _set_cookie(response, issued.token)
    return {
        "active": True,
        "previous_session_unavailable": bool(token),
    }


@router.delete("/session")
def end_guest_session(request: Request, response: Response):
    _reject_account_credentials(request)
    _validate_origin(request)

    token = request.cookies.get(settings.GUEST_SESSION_COOKIE_NAME)
    if token:
        get_guest_session_store().revoke(token)
    response.delete_cookie(
        key=settings.GUEST_SESSION_COOKIE_NAME,
        path=settings.GUEST_SESSION_COOKIE_PATH,
        secure=settings.GUEST_SESSION_COOKIE_SECURE,
        httponly=True,
        samesite="lax",
    )
    return {"active": False}


@router.get("/session")
def get_guest_session(principal: GuestPrincipal = Depends(require_guest_session)):
    return {"active": True}
