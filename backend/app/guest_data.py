"""Per-guest server-side data stores."""
from dataclasses import dataclass
import hashlib
import re
import threading

from fastapi import Depends, HTTPException, status

from .config import settings
from .embeddings import collection_name
from .guest_sessions import GuestPrincipal, require_guest_session
from .storage import ChatStore, DocumentStore

_SESSION_ID_PATTERN = re.compile(r"^[0-9a-f]{32}$")
_contexts: dict[str, "GuestDataContext"] = {}
_contexts_lock = threading.Lock()


@dataclass(frozen=True)
class GuestDataContext:
    session_id: str
    document_store: DocumentStore
    chat_store: ChatStore
    collection_name: str


def _create_context(session_id: str) -> GuestDataContext:
    if not _SESSION_ID_PATTERN.fullmatch(session_id):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="The guest session identity is invalid.",
        )

    root = settings.DATA_DIR / "guest_data" / session_id
    pdf_dir = root / "pdfs"
    pdf_dir.mkdir(parents=True, exist_ok=True)
    document_store = DocumentStore(root / "documents.json", pdf_dir=pdf_dir)
    chat_store = ChatStore(root / "chat_history.json")
    namespace = hashlib.sha256(session_id.encode("ascii")).hexdigest()[:32]
    embedding_namespace = hashlib.sha256(
        collection_name().encode("utf-8")
    ).hexdigest()[:16]
    scoped_collection = f"g_{namespace}_{embedding_namespace}"
    return GuestDataContext(
        session_id=session_id,
        document_store=document_store,
        chat_store=chat_store,
        collection_name=scoped_collection,
    )


def get_guest_data_context(
    principal: GuestPrincipal = Depends(require_guest_session),
) -> GuestDataContext:
    with _contexts_lock:
        context = _contexts.get(principal.session_id)
        if context is None:
            context = _create_context(principal.session_id)
            _contexts[principal.session_id] = context
        return context
