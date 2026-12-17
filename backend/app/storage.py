"""Document registry persisted as JSON (survives restarts)."""
import json
import logging
import os
import threading
import uuid
import copy
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

from .config import settings

UPLOADING = "uploading"
PROCESSING = "processing"
READY = "ready"
FAILED = "failed"

log = logging.getLogger("rag.storage")


class DocumentStore:
    def __init__(self, path: Path, *, pdf_dir: Optional[Path] = None):
        self._path = path
        self._pdf_dir = pdf_dir or settings.pdf_dir
        self._lock = threading.RLock()
        self._docs: Dict[str, dict] = {}
        self._load()

    # ---- persistence ----
    def _load(self) -> None:
        if self._path.exists():
            try:
                data = json.loads(self._path.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError) as exc:
                log.exception("Could not read document registry at %s", self._path)
                raise RuntimeError(
                    "The document registry is unreadable; refusing to start with an empty registry."
                ) from exc
            if not isinstance(data, dict) or any(
                not isinstance(doc_id, str)
                or not isinstance(doc, dict)
                or doc.get("id") != doc_id
                or not isinstance(doc.get("status"), str)
                or not isinstance(doc.get("uploaded_at"), str)
                for doc_id, doc in data.items()
            ):
                raise RuntimeError(
                    "The document registry is invalid; refusing to start with an empty registry."
                )
            self._docs = data
        # Anything that was mid-processing when the server stopped cannot be trusted.
        changed = False
        for doc in self._docs.values():
            if doc["status"] in (UPLOADING, PROCESSING):
                doc["status"] = FAILED
                doc["error"] = "Processing was interrupted by a server restart. Please upload the file again."
                changed = True
        if changed:
            self._save()

    def _save(self) -> None:
        tmp = self._path.with_name(
            f".{self._path.name}.{uuid.uuid4().hex}.{os.getpid()}.tmp"
        )
        try:
            with open(tmp, "w", encoding="utf-8") as handle:
                json.dump(self._docs, handle, indent=2, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self._path)
        finally:
            tmp.unlink(missing_ok=True)

    # ---- API ----
    def create(self, name: str, size: int, embedding_provider: str, collection: str) -> dict:
        with self._lock:
            doc_id = uuid.uuid4().hex
            doc = {
                "id": doc_id,
                "name": name,
                "size": size,
                "uploaded_at": datetime.now(timezone.utc).isoformat(),
                "status": PROCESSING,
                "progress": 0,
                "error": None,
                "pages": 0,
                "chunks": 0,
                "embedding_provider": embedding_provider,
                "collection": collection,
            }
            self._docs[doc_id] = doc
            try:
                self._save()
            except Exception:
                del self._docs[doc_id]
                raise
            return dict(doc)

    def get(self, doc_id: str) -> Optional[dict]:
        with self._lock:
            doc = self._docs.get(doc_id)
            return dict(doc) if doc else None

    def list(self) -> List[dict]:
        with self._lock:
            return sorted(
                (dict(d) for d in self._docs.values()),
                key=lambda d: d["uploaded_at"],
                reverse=True,
            )

    def update(self, doc_id: str, **fields) -> Optional[dict]:
        with self._lock:
            doc = self._docs.get(doc_id)
            if not doc:
                return None
            previous = dict(doc)
            if "progress" in fields:
                try:
                    requested = int(fields["progress"])
                except (TypeError, ValueError):
                    return None
                requested = max(0, min(requested, 100))
                fields["progress"] = max(doc["progress"], requested)
            if all(doc.get(key) == value for key, value in fields.items()):
                return dict(doc)
            doc.update(fields)
            try:
                self._save()
            except Exception:
                self._docs[doc_id] = previous
                raise
            return dict(doc)

    def delete(self, doc_id: str) -> Optional[dict]:
        with self._lock:
            doc = self._docs.pop(doc_id, None)
            try:
                self._save()
            except Exception:
                if doc:
                    self._docs[doc_id] = doc
                raise
            return doc

    def pdf_path(self, doc_id: str) -> Path:
        # Internal, generated filename only; the uploaded name is never used on disk (NFR-05).
        return self._pdf_dir / f"{doc_id}.pdf"


class SessionDocumentMismatch(ValueError):
    pass


class SessionCleared(ValueError):
    pass


class RequestIdConflict(ValueError):
    pass


class DocumentNotFound(ValueError):
    pass


class ChatStore:
    """Persisted chat sessions. All access is protected by an atomic in-process lock."""

    def __init__(self, path: Path):
        self._path = path
        self._lock = threading.RLock()
        self._sessions: Dict[str, dict] = {}
        self._cleared_session_ids: set[str] = set()
        self._load()

    def _load(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        if not self._path.exists():
            return
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                self._sessions = {}
                return
            valid = {}
            for session_id, session in data.items():
                if self._valid_session(session_id, session):
                    valid[session_id] = copy.deepcopy(session)
            self._sessions = valid
        except (json.JSONDecodeError, OSError):
            self._sessions = {}

    @staticmethod
    def _valid_session(session_id: object, session: object) -> bool:
        if not isinstance(session_id, str) or not session_id:
            return False
        if not isinstance(session, dict):
            return False
        if session.get("session_id") != session_id:
            return False
        if not isinstance(session.get("document_id"), str) or not session["document_id"]:
            return False
        if not isinstance(session.get("created_at"), str):
            return False
        if not isinstance(session.get("updated_at"), str):
            return False
        messages = session.get("messages")
        if not isinstance(messages, list):
            return False
        for message in messages:
            if not isinstance(message, dict):
                return False
            if message.get("role") not in ("user", "assistant"):
                return False
            if not isinstance(message.get("content"), str):
                return False
            if not isinstance(message.get("created_at"), str):
                return False
            if "request_id" in message and not isinstance(message["request_id"], str):
                return False
            if message["role"] == "assistant":
                if not isinstance(message.get("sources", []), list):
                    return False
                for source in message.get("sources", []):
                    if not isinstance(source, dict):
                        return False
                    if not isinstance(source.get("document_id"), str):
                        return False
                    if not isinstance(source.get("document_name"), str):
                        return False
                    if not isinstance(source.get("page"), int):
                        return False
        return True

    def _save(self) -> None:
        tmp = self._path.with_name(
            f".{self._path.name}.{uuid.uuid4().hex}.{os.getpid()}.tmp"
        )
        try:
            with open(tmp, "w", encoding="utf-8") as handle:
                json.dump(self._sessions, handle, indent=2, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self._path)
        finally:
            tmp.unlink(missing_ok=True)

    def get(self, session_id: str) -> Optional[dict]:
        with self._lock:
            session = self._sessions.get(session_id)
            return json.loads(json.dumps(session)) if session else None

    def get_for_document(self, session_id: str, document_id: str) -> Optional[dict]:
        with self._lock:
            session = self._sessions.get(session_id)
            if not session:
                return None
            if session["document_id"] != document_id:
                raise SessionDocumentMismatch("This session belongs to a different document.")
            return json.loads(json.dumps(session))

    def append_pair(
        self,
        session_id: str,
        document_id: str,
        question: str,
        answer: str,
        sources: List[dict],
        request_id: Optional[str] = None,
    ) -> dict:
        with self._lock:
            if session_id in self._cleared_session_ids:
                raise SessionCleared("This conversation was cleared.")
            existing = self._sessions.get(session_id)
            if existing and existing["document_id"] != document_id:
                raise SessionDocumentMismatch("This session belongs to a different document.")
            if request_id:
                for message in (existing or {}).get("messages", []):
                    if message.get("request_id") == request_id:
                        if message["content"] != question:
                            raise RequestIdConflict("This request ID was already used for another question.")
                        return copy.deepcopy(existing)
            now = datetime.now(timezone.utc).isoformat()
            if existing:
                session = copy.deepcopy(existing)
                session["updated_at"] = now
            else:
                session = {
                    "session_id": session_id,
                    "document_id": document_id,
                    "created_at": now,
                    "updated_at": now,
                    "messages": [],
                }
            updated = copy.deepcopy(session)
            user_message = {"role": "user", "content": question, "created_at": now}
            if request_id:
                user_message["request_id"] = request_id
            updated["messages"].append(user_message)
            updated["messages"].append(
                {
                    "role": "assistant",
                    "content": answer,
                    "sources": sources,
                    "created_at": now,
                }
            )
            next_sessions = copy.deepcopy(self._sessions)
            next_sessions[session_id] = updated
            previous_sessions = self._sessions
            self._sessions = next_sessions
            try:
                self._save()
            except Exception:
                self._sessions = previous_sessions
                raise
            return copy.deepcopy(updated)

    def request_result(
        self, session_id: str, document_id: str, question: str, request_id: Optional[str]
    ) -> Optional[dict]:
        if not request_id:
            return None
        with self._lock:
            session = self._sessions.get(session_id)
            if not session:
                return None
            if session["document_id"] != document_id:
                raise SessionDocumentMismatch("This session belongs to a different document.")
            messages = session["messages"]
            for index, message in enumerate(messages[:-1]):
                if message.get("request_id") != request_id:
                    continue
                if message["content"] != question:
                    raise RequestIdConflict("This request ID was already used for another question.")
                answer = messages[index + 1]
                if message["role"] != "user" or answer["role"] != "assistant":
                    raise RequestIdConflict("The stored request result is invalid.")
                return {
                    "answer": answer["content"],
                    "sources": copy.deepcopy(answer.get("sources", [])),
                    "session_id": session_id,
                }
            return None

    def history(self, session_id: str, document_id: Optional[str] = None) -> Optional[dict]:
        with self._lock:
            session = self._sessions.get(session_id)
            if not session:
                return None
            if document_id and session["document_id"] != document_id:
                raise SessionDocumentMismatch("This session belongs to a different document.")
            return json.loads(json.dumps(session))

    def clear(self, session_id: str) -> bool:
        with self._lock:
            self._cleared_session_ids.add(session_id)
            if session_id in self._sessions:
                next_sessions = copy.deepcopy(self._sessions)
                next_sessions.pop(session_id, None)
                previous_sessions = self._sessions
                self._sessions = next_sessions
                try:
                    self._save()
                except Exception:
                    self._sessions = previous_sessions
                    self._cleared_session_ids.discard(session_id)
                    raise
                return True
            return False

    def delete_document(self, document_id: str) -> int:
        with self._lock:
            matching = [
                session_id
                for session_id, session in self._sessions.items()
                if session["document_id"] == document_id
            ]
            if not matching:
                return 0
            next_sessions = copy.deepcopy(self._sessions)
            for session_id in matching:
                del next_sessions[session_id]
                self._cleared_session_ids.add(session_id)
            previous_sessions = self._sessions
            self._sessions = next_sessions
            try:
                self._save()
            except Exception:
                self._sessions = previous_sessions
                for session_id in matching:
                    self._cleared_session_ids.discard(session_id)
                raise
            return len(matching)
