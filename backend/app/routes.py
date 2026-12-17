"""HTTP API (SRS 5.2)."""
import json
import logging
import os
import re
from contextlib import contextmanager
from contextvars import ContextVar, Token
from typing import Literal, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, File, Header, HTTPException, UploadFile
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import rag, vectorstore
from .agent_controller import (
    AgentConfigurationError,
    AgentExecutionError,
    AgentInputError,
    agent_registry,
    get_agent_controller,
)
from .calculator import create_calculator_tool
from .code_generator import (
    CodeGenerationError,
    CodeGenerationInput,
    CodeGenerationResponseError,
    CodeGenerationUnavailable,
    MAX_GENERATED_CODE_LENGTH,
    MAX_REFERENCE_CONTEXT_LENGTH,
    create_code_generator_tool,
    generate_code,
    normalize_language,
)
from .config import settings
from .embeddings import EmbeddingError
from .ingestion import ingest_document, ingestion_lock
from .guest_data import GuestDataContext, get_guest_data_context
from .llm import LLMError
from .quiz_models import QuizRequest, QuizResponse
from .quiz_service import QuizGenerationError, generate_quiz
from .rag_search import create_rag_search_tool, selected_document_scope
from .web_search import create_web_search_tool, is_valid_http_url
from .wikipedia_search import create_wikipedia_search_tool
from .storage import (
    ChatStore,
    DocumentNotFound,
    READY,
    DocumentStore,
    RequestIdConflict,
    SessionCleared,
    SessionDocumentMismatch,
)

log = logging.getLogger("rag.api")
router = APIRouter(prefix="/api")

store: DocumentStore = None  # set by main.py at startup
chat_store: ChatStore = None
_request_guest_context: ContextVar[Optional[GuestDataContext]] = ContextVar(
    "route_guest_data_context", default=None
)


def init_store() -> DocumentStore:
    global store, chat_store
    settings.ensure_dirs()
    store = DocumentStore(settings.registry_path)
    chat_store = rag.init_chat_store(settings.chat_history_path)
    if agent_registry.get("rag_search") is None:
        agent_registry.register(create_rag_search_tool(_get_document_store))
    if agent_registry.get("web_search") is None:
        agent_registry.register(create_web_search_tool())
    if agent_registry.get("wikipedia_search") is None:
        agent_registry.register(create_wikipedia_search_tool())
    if agent_registry.get("calculator") is None:
        agent_registry.register(create_calculator_tool())
    if agent_registry.get("code_generator") is None:
        agent_registry.register(
            create_code_generator_tool(
                lambda: get_agent_controller().get_generation_model()
            )
        )

    return store


def _get_document_store() -> DocumentStore:
    context = _request_guest_context.get()
    if context is None:
        raise RuntimeError("Guest document storage is not available for this request.")
    return context.document_store


@contextmanager
def _guest_context_scope(context: GuestDataContext):
    token: Token = _request_guest_context.set(context)
    try:
        with rag.chat_store_scope(context.chat_store):
            yield
    finally:
        _request_guest_context.reset(token)


def _ready_document(doc_id: str, document_store: DocumentStore) -> dict:
    doc = document_store.get(doc_id)
    if not doc:
        raise HTTPException(404, "That document no longer exists. Please select another one.")
    if doc["status"] != READY:
        raise HTTPException(
            409, f"This document is not ready yet (status: {doc['status']}). Please wait or re-upload it."
        )
    if doc["embedding_provider"] != settings.EMBEDDING_PROVIDER:
        raise HTTPException(
            409,
            "This document was indexed with a different embedding provider. "
            "Remove it and upload it again.",
        )
    return doc


# ------------------------------------------------------------------ system
@router.get("/health")
def health():
    return {
        "status": "ok",
        "llm_configured": settings.llm_configured,
        "version": "1.0.0",
    }


@router.get("/settings")
def get_settings():
    """Read-only view of server configuration. Secrets are never returned."""
    return {
        "llm_provider": "Google Gemini" if settings.LLM_PROVIDER == "gemini" else "Anthropic Claude",
        "llm_model": settings.llm_model,
        "llm_configured": settings.llm_configured,
        "embedding_provider": settings.EMBEDDING_PROVIDER,
        "chunk_size": settings.CHUNK_SIZE,
        "chunk_overlap": settings.CHUNK_OVERLAP,
        "top_k": settings.TOP_K,
        "max_upload_mb": settings.MAX_UPLOAD_MB,
    }


# --------------------------------------------------------------- documents
def _public(doc: dict) -> dict:
    return {k: v for k, v in doc.items() if k not in ("collection",)}


@router.post("/documents", status_code=202)
async def upload_document(
    background: BackgroundTasks,
    file: UploadFile = File(...),
    context: GuestDataContext = Depends(get_guest_data_context),
):
    store = context.document_store
    display_name = re.sub(r"[\x00-\x1f]", "", (file.filename or "document.pdf"))[:200]
    if not display_name.lower().endswith(".pdf"):
        raise HTTPException(400, "Only PDF files are supported. Please choose a file ending in .pdf.")

    head = await file.read(5)
    if head != b"%PDF-":
        raise HTTPException(400, "This file is not a valid PDF.")

    # Create the record first so we have a safe internal id for the filename.
    doc = store.create(
        display_name,
        0,
        settings.EMBEDDING_PROVIDER,
        context.collection_name,
    )
    path = store.pdf_path(doc["id"])
    temp_path = path.with_name(f".{path.name}.uploading")
    size = len(head)
    complete = False
    try:
        with open(temp_path, "wb") as out:
            out.write(head)
            while True:
                part = await file.read(1024 * 1024)
                if not part:
                    break
                size += len(part)
                if size > settings.max_upload_bytes:
                    raise HTTPException(
                        413, f"This file is too large. The limit is {settings.MAX_UPLOAD_MB} MB."
                    )
                out.write(part)
        os.replace(temp_path, path)
        doc = store.update(doc["id"], size=size)
        if not doc:
            raise HTTPException(404, "The document upload was cancelled.")
        background.add_task(ingest_document, store, doc["id"])
        complete = True
        log.info("Saved uploaded PDF for document %s (%s bytes)", doc["id"], size)
        return _public(doc)
    except HTTPException:
        raise
    except OSError:
        log.exception("Could not save uploaded PDF for document %s", doc["id"])
        raise HTTPException(500, "The file could not be saved on the server.")
    finally:
        if not complete:
            for candidate in (temp_path, path):
                try:
                    candidate.unlink(missing_ok=True)
                except OSError:
                    log.exception("Could not remove incomplete PDF for document %s", doc["id"])
            try:
                store.delete(doc["id"])
            except Exception:
                log.exception("Could not remove incomplete upload record %s", doc["id"])


@router.get("/documents")
def list_documents(context: GuestDataContext = Depends(get_guest_data_context)):
    return [_public(d) for d in context.document_store.list()]


@router.get("/documents/{doc_id}")
def get_document(
    doc_id: str,
    context: GuestDataContext = Depends(get_guest_data_context),
):
    doc = context.document_store.get(doc_id)
    if not doc:
        raise HTTPException(404, "Document not found.")
    return _public(doc)


@router.delete("/documents/{doc_id}")
def delete_document(
    doc_id: str,
    context: GuestDataContext = Depends(get_guest_data_context),
):
    store = context.document_store
    doc = store.get(doc_id)
    if not doc:
        raise HTTPException(404, "Document not found.")
    with ingestion_lock(), rag.chat_lock():
        try:
            vectorstore.delete_document(doc["collection"], doc_id)
        except Exception:
            log.exception("Failed to delete vectors for %s", doc_id)
            raise HTTPException(500, "The document's search index could not be removed. Please try again.")
        store.pdf_path(doc_id).unlink(missing_ok=True)
        store.delete(doc_id)
        with rag.chat_store_scope(context.chat_store):
            rag.delete_document_sessions(doc_id)
    return {"deleted": doc_id}


# -------------------------------------------------------------------- chat
class ChatRequest(BaseModel):
    document_id: str
    question: str = Field(min_length=1, max_length=2000)
    session_id: Optional[str] = Field(default=None, max_length=100)
    request_id: Optional[str] = Field(default=None, max_length=100)
    top_k: Optional[int] = Field(default=None, ge=1, le=20)


@router.post("/chat")
def chat(
    req: ChatRequest,
    context: GuestDataContext = Depends(get_guest_data_context),
):
    question = req.question.strip()
    if not question:
        raise HTTPException(400, "Please type a question.")
    _ready_document(req.document_id, context.document_store)
    try:
        with rag.chat_store_scope(context.chat_store):
            return rag.answer_question(
                context.document_store,
                req.document_id,
                question,
                req.session_id,
                req.top_k,
                req.request_id,
            )
    except DocumentNotFound as exc:
        raise HTTPException(404, str(exc))
    except SessionDocumentMismatch as exc:
        raise HTTPException(409, str(exc))
    except SessionCleared as exc:
        raise HTTPException(409, str(exc))
    except RequestIdConflict as exc:
        raise HTTPException(409, str(exc))
    except LLMError as exc:
        raise HTTPException(exc.status_code, exc.message)
    except EmbeddingError as exc:
        raise HTTPException(502, str(exc))
    except Exception:
        log.exception("Retrieval failure")
        raise HTTPException(500, "Searching the document failed. Please try again.")


@router.delete("/chat/session/{session_id}")
def clear_session(
    session_id: str,
    context: GuestDataContext = Depends(get_guest_data_context),
):
    with rag.chat_store_scope(context.chat_store), rag.chat_lock():
        rag.clear_session(session_id)
    return {"cleared": session_id}


@router.get("/chat/session/{session_id}")
def get_session_history(
    session_id: str,
    document_id: Optional[str] = None,
    context: GuestDataContext = Depends(get_guest_data_context),
):
    try:
        session = context.chat_store.history(session_id, document_id)
    except SessionDocumentMismatch as exc:
        raise HTTPException(409, str(exc))
    if not session:
        raise HTTPException(404, "Conversation session not found.")
    if document_id and session["document_id"] != document_id:
        raise HTTPException(409, "This session belongs to a different document.")
    return session


# --------------------------------------------------------------------- quiz
@router.post("/quiz", response_model=QuizResponse)
def quiz(
    req: QuizRequest,
    x_selected_document_id: Optional[str] = Header(
        default=None, alias="X-Selected-Document-ID"
    ),
    context: GuestDataContext = Depends(get_guest_data_context),
) -> QuizResponse:
    selected_document_id = None
    if req.source == "selected_pdf":
        selected_document_id = (x_selected_document_id or "").strip()
        if not selected_document_id:
            raise HTTPException(
                400,
                "Select a ready PDF before generating a quiz from a document.",
            )

    try:
        return generate_quiz(
            req,
            selected_document_id=selected_document_id,
            document_store=context.document_store if selected_document_id else None,
        )
    except QuizGenerationError as exc:
        raise HTTPException(exc.status_code, exc.message) from exc


# --------------------------------------------------------------- Agent Mode
class AgentHistoryMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4000)


class AgentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    question: str = Field(min_length=1, max_length=2000)
    history: list[AgentHistoryMessage] = Field(default_factory=list, max_length=20)
    document_id: Optional[str] = Field(default=None, min_length=1, max_length=100)


class AgentSource(BaseModel):
    type: Literal["pdf", "web", "wikipedia"]
    citation_id: str = Field(pattern=r"^S[1-9]\d{0,2}$")
    document_id: Optional[str] = None
    document_name: Optional[str] = None
    page: Optional[int] = None
    title: Optional[str] = None
    url: Optional[str] = Field(default=None, max_length=2048)
    hostname: Optional[str] = None
    snippet: Optional[str] = None
    age: Optional[str] = None
    fetched_content_timestamp: Optional[str] = None

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: Optional[str]) -> Optional[str]:
        if value is not None and not is_valid_http_url(value):
            raise ValueError("Source URLs must use HTTP or HTTPS.")
        return value

    @model_validator(mode="after")
    def validate_source_fields(self):
        if self.type in {"web", "wikipedia"} and not self.url:
            raise ValueError("External sources must include a valid URL.")
        if self.type == "pdf" and (
            not self.document_id or not self.document_name or self.page is None
        ):
            raise ValueError("PDF sources must include document and page details.")
        return self


class AgentResponse(BaseModel):
    answer: str
    sources: list[AgentSource] = Field(default_factory=list)

class CodeGenerationResponse(BaseModel):
    code: str
    language: str


class CodeImprovementRequest(CodeGenerationInput):
    current_code: str = Field(
        min_length=1,
        max_length=MAX_GENERATED_CODE_LENGTH,
    )
    document_id: Optional[str] = Field(default=None, min_length=1, max_length=100)


@router.post("/agent", response_model=AgentResponse)
async def agent(
    req: AgentRequest,
    context: GuestDataContext = Depends(get_guest_data_context),
) -> AgentResponse:
    if req.document_id:
        _ready_document(req.document_id, context.document_store)
    try:
        with _guest_context_scope(context), selected_document_scope(req.document_id):
            result = await get_agent_controller().run_with_result(
                req.question, [message.model_dump() for message in req.history]
            )
    except AgentInputError as exc:
        raise HTTPException(400, str(exc)) from exc
    except AgentConfigurationError as exc:
        raise HTTPException(503, str(exc)) from exc
    except AgentExecutionError as exc:
        raise HTTPException(502, str(exc)) from exc
    return AgentResponse(answer=result.answer, sources=result.sources)


@router.post("/code", response_model=CodeGenerationResponse)
async def generate_code_endpoint(
    req: CodeGenerationInput,
    context: GuestDataContext = Depends(get_guest_data_context),
) -> CodeGenerationResponse:
    try:
        code, language = await generate_code(
            req.instructions,
            req.language,
            lambda: get_agent_controller().get_code_generation_model(),
            current_code=req.current_code,
        )
    except AgentConfigurationError as exc:
        raise HTTPException(503, str(exc)) from exc
    except CodeGenerationUnavailable as exc:
        raise HTTPException(503, str(exc)) from exc
    except CodeGenerationResponseError as exc:
        raise HTTPException(502, str(exc)) from exc
    except CodeGenerationError as exc:
        raise HTTPException(422, str(exc)) from exc
    return CodeGenerationResponse(code=code, language=language)


@router.post("/code/improve", response_model=CodeGenerationResponse)
async def improve_code_endpoint(
    req: CodeImprovementRequest,
    context: GuestDataContext = Depends(get_guest_data_context),
) -> CodeGenerationResponse:
    if not req.instructions.strip():
        raise HTTPException(422, "Describe the code change you want to make.")
    if not req.current_code.strip():
        raise HTTPException(422, "Provide the source code you want to improve.")

    reference_context = None
    if req.document_id:
        _ready_document(req.document_id, context.document_store)
        search_tool = agent_registry.get("rag_search")
        if search_tool is None:
            raise HTTPException(503, "PDF search is unavailable. Please try again.")
        try:
            with _guest_context_scope(context), selected_document_scope(req.document_id):
                search_result = await search_tool.ainvoke(
                    {"query": req.instructions.strip()}
                )
        except Exception as exc:
            log.warning("PDF search for code improvement failed (%s)", type(exc).__name__)
            raise HTTPException(
                502,
                "The selected PDF could not be searched. No code changes were generated.",
            ) from exc

        if not isinstance(search_result, str):
            raise HTTPException(
                502,
                "The selected PDF returned an invalid search result. No code changes were generated.",
            )
        try:
            parsed_search = json.loads(search_result)
        except json.JSONDecodeError as exc:
            raise HTTPException(
                502,
                "The selected PDF returned an invalid search result. No code changes were generated.",
            ) from exc
        results = parsed_search.get("results") if isinstance(parsed_search, dict) else None
        if not isinstance(results, list) or not results:
            raise HTTPException(
                422,
                "No relevant information was found in the selected PDF. No code changes were generated.",
            )
        reference_context = search_result[:MAX_REFERENCE_CONTEXT_LENGTH]

    try:
        code_tool = agent_registry.get("code_generator")
        if code_tool is None:
            raise HTTPException(503, "Code generation is unavailable. Please try again.")
        code = await code_tool.ainvoke(
            {
                "instructions": req.instructions,
                "language": req.language,
                "current_code": req.current_code,
                "reference_context": reference_context,
            }
        )
        language = normalize_language(req.language)
    except AgentConfigurationError as exc:
        raise HTTPException(503, str(exc)) from exc
    except CodeGenerationUnavailable as exc:
        raise HTTPException(503, str(exc)) from exc
    except CodeGenerationResponseError as exc:
        raise HTTPException(502, str(exc)) from exc
    except CodeGenerationError as exc:
        raise HTTPException(422, str(exc)) from exc
    return CodeGenerationResponse(code=code, language=language)
