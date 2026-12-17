"""Question answering (SRS 8.2) and persisted conversation sessions."""
import threading
import uuid
from contextlib import contextmanager
from contextvars import ContextVar, Token
from typing import List, Optional

from . import vectorstore
from .config import settings
from .embeddings import embed_query
from .llm import generate_answer
from .storage import (
    ChatStore,
    DocumentNotFound,
    DocumentStore,
    RequestIdConflict,
    SessionCleared,
    SessionDocumentMismatch,
)

NOT_FOUND = "I couldn't find the answer to that in the selected document."
MAX_HISTORY_MESSAGES = 6  # 3 question/answer pairs sent back to Claude
_lock = threading.RLock()
_chat_store: Optional[ChatStore] = None
_request_chat_store: ContextVar[Optional[ChatStore]] = ContextVar(
    "rag_request_chat_store", default=None
)


def init_chat_store(path) -> ChatStore:
    global _chat_store
    _chat_store = ChatStore(path)
    return _chat_store


def get_chat_store() -> ChatStore:
    request_store = _request_chat_store.get()
    if request_store is not None:
        return request_store
    if _chat_store is None:
        raise RuntimeError("Chat storage is not initialized.")
    return _chat_store


@contextmanager
def chat_store_scope(store: ChatStore):
    token: Token = _request_chat_store.set(store)
    try:
        yield
    finally:
        _request_chat_store.reset(token)


def _history(session_id: Optional[str]) -> List[dict]:
    if not session_id:
        return []
    with _lock:
        session = get_chat_store().history(session_id)
        if not session:
            return []
        return [
            {"role": m["role"], "content": m["content"]}
            for m in session["messages"]
        ][-MAX_HISTORY_MESSAGES:]


def _remember(session_id: str, doc_id: str, question: str, answer: str, sources: List[dict]) -> None:
    with _lock:
        get_chat_store().append_pair(session_id, doc_id, question, answer, sources)


def clear_session(session_id: str) -> None:
    with _lock:
        get_chat_store().clear(session_id)


def delete_document_sessions(doc_id: str) -> int:
    with _lock:
        return get_chat_store().delete_document(doc_id)


@contextmanager
def chat_lock():
    with _lock:
        yield


def _sources(chunks: List[dict], doc: dict) -> List[dict]:
    return [
        {
            "document_id": doc["id"],
            "document_name": doc["name"],
            "page": c["page"],
            "snippet": (c["text"][:300] + "…") if len(c["text"]) > 300 else c["text"],
        }
        for c in chunks
    ]


def retrieve_chunks_for_document(
    doc: dict, question: str, top_k: Optional[int] = None
) -> List[dict]:
    k = max(1, min(top_k or settings.TOP_K, 20))
    q_vec = embed_query(question)
    return vectorstore.query(doc["collection"], doc["id"], q_vec, k)


def answer_question(
    store: DocumentStore,
    doc_id: str,
    question: str,
    session_id: Optional[str],
    top_k: Optional[int],
    request_id: Optional[str] = None,
) -> dict:
    with _lock:
        doc = store.get(doc_id)
        if not doc:
            raise DocumentNotFound("That document no longer exists.")
        resolved_session = session_id or uuid.uuid4().hex
        existing = get_chat_store().get(resolved_session)
        if existing and existing["document_id"] != doc_id:
            raise SessionDocumentMismatch("This session belongs to a different document.")
        previous_result = get_chat_store().request_result(
            resolved_session, doc_id, question, request_id
        )
        if previous_result:
            return previous_result

        chunks = retrieve_chunks_for_document(doc, question, top_k)
        sources = _sources(chunks, doc)
        if not chunks:
            answer = NOT_FOUND
        else:
            answer = generate_answer(question, chunks, _history(resolved_session))

        get_chat_store().append_pair(
            resolved_session, doc_id, question, answer, sources, request_id
        )
        return {"answer": answer, "sources": sources, "session_id": resolved_session}
