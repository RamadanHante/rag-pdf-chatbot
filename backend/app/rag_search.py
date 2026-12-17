"""Document-scoped LangChain tool for searching uploaded PDFs."""
import asyncio
import json
import logging
from contextlib import contextmanager
from contextvars import ContextVar, Token
from typing import TYPE_CHECKING, Callable, Iterator, Optional

from langchain_core.tools import tool
from pydantic import BaseModel, ConfigDict, Field

from . import rag
from .config import settings
from .storage import READY, DocumentStore

if TYPE_CHECKING:
    from langchain_core.tools import BaseTool

log = logging.getLogger("rag.agent.search")

MAX_RESULTS = 3
MAX_CHARS_PER_RESULT = 1200
_selected_document_id: ContextVar[Optional[str]] = ContextVar(
    "agent_selected_document_id", default=None
)
_account_searcher: ContextVar[Optional[Callable[[str, str], str]]] = ContextVar(
    "agent_account_searcher", default=None
)


class RagSearchInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(min_length=1, max_length=1000)


@contextmanager
def selected_document_scope(document_id: Optional[str]) -> Iterator[None]:
    token: Token = _selected_document_id.set(document_id)
    try:
        yield
    finally:
        _selected_document_id.reset(token)


@contextmanager
def account_document_search_scope(
    searcher: Optional[Callable[[str, str], str]],
) -> Iterator[None]:
    token: Token = _account_searcher.set(searcher)
    try:
        yield
    finally:
        _account_searcher.reset(token)


def get_selected_document_id() -> Optional[str]:
    """Return the document scoped to the current Agent request, if any."""
    return _selected_document_id.get()


def create_rag_search_tool(
    document_store_provider: Callable[[], DocumentStore],
) -> "BaseTool":
    @tool("rag_search", args_schema=RagSearchInput)
    async def rag_search(query: str) -> str:
        """Search the PDF selected for this Agent request.

        Use this for questions that need facts from the user's selected uploaded
        PDF. It searches only that PDF and returns relevant text with document
        and page citations. Do not use it for ordinary general-knowledge
        questions. If no PDF is selected, ask the user to select one first.
        """
        document_id = _selected_document_id.get()
        if not document_id:
            return "No PDF is selected for this request. Ask the user to select a document before searching."
        if not query.strip():
            return "Enter a search query for the selected PDF."

        try:
            return await asyncio.to_thread(
                _search_selected_document,
                document_store_provider,
                document_id,
                query.strip(),
            )
        except Exception as exc:
            log.warning("PDF retrieval failed (%s)", type(exc).__name__)
            return (
                "The selected PDF search could not be completed. "
                "Do not infer document facts from this failed search."
            )

    return rag_search


def _search_selected_document(
    document_store_provider: Callable[[], DocumentStore],
    document_id: str,
    query: str,
) -> str:
    account_searcher = _account_searcher.get()
    if account_searcher is not None:
        return account_searcher(document_id, query)

    with rag.chat_lock():
        store = document_store_provider()
        doc = store.get(document_id)
        if not doc:
            return "The selected PDF is no longer available."
        if doc["status"] != READY:
            return "The selected PDF is not ready for searching yet."
        if doc["embedding_provider"] != settings.EMBEDDING_PROVIDER:
            return "The selected PDF uses an incompatible search index."

        chunks = rag.retrieve_chunks_for_document(doc, query, MAX_RESULTS)
        if not chunks:
            return json.dumps(
                {
                    "results": [],
                    "message": "No relevant information was found in the selected PDF.",
                },
                ensure_ascii=False,
            )

        chunks = chunks[:MAX_RESULTS]
        sources = rag._sources(chunks, doc)
        results = []
        for chunk, source in zip(chunks, sources):
            text = chunk["text"]
            results.append(
                {
                    "document_id": source["document_id"],
                    "document_name": source["document_name"],
                    "page": source["page"],
                    "text": text[:MAX_CHARS_PER_RESULT],
                    "truncated": len(text) > MAX_CHARS_PER_RESULT,
                }
            )
        return json.dumps({"results": results}, ensure_ascii=False)
