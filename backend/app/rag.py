"""Question answering (SRS 8.2) and in-memory conversation sessions."""
import threading
from collections import OrderedDict
from typing import List, Optional

from . import vectorstore
from .config import settings
from .embeddings import embed_query
from .llm import generate_answer
from .storage import DocumentStore

NOT_FOUND = "I couldn't find the answer to that in the selected document."
MAX_HISTORY_MESSAGES = 6  # 3 question/answer pairs sent back to Claude
MAX_SESSIONS = 200

_sessions: "OrderedDict[str, List[dict]]" = OrderedDict()
_lock = threading.Lock()


def _history(session_id: Optional[str]) -> List[dict]:
    if not session_id:
        return []
    with _lock:
        return list(_sessions.get(session_id, []))[-MAX_HISTORY_MESSAGES:]


def _remember(session_id: Optional[str], question: str, answer: str) -> None:
    if not session_id:
        return
    with _lock:
        msgs = _sessions.setdefault(session_id, [])
        msgs.extend(
            [{"role": "user", "content": question}, {"role": "assistant", "content": answer}]
        )
        del msgs[:-MAX_HISTORY_MESSAGES]
        _sessions.move_to_end(session_id)
        while len(_sessions) > MAX_SESSIONS:
            _sessions.popitem(last=False)


def clear_session(session_id: str) -> None:
    with _lock:
        _sessions.pop(session_id, None)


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


def answer_question(
    store: DocumentStore, doc_id: str, question: str, session_id: Optional[str], top_k: Optional[int]
) -> dict:
    doc = store.get(doc_id)
    k = max(1, min(top_k or settings.TOP_K, 20))

    # The caller (route) has validated doc state; query is scoped to this document only.
    q_vec = embed_query(question)
    chunks = vectorstore.query(doc["collection"], doc_id, q_vec, k)
    if not chunks:
        return {"answer": NOT_FOUND, "sources": [], "session_id": session_id}

    answer = generate_answer(question, chunks, _history(session_id))
    _remember(session_id, question, answer)
    return {"answer": answer, "sources": _sources(chunks, doc), "session_id": session_id}
