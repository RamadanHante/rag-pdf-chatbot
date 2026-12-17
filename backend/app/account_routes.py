"""Authenticated account APIs; all ownership is derived from the verified JWT."""
from __future__ import annotations

import json
import logging
import re
from typing import Any, Literal, Optional
from urllib.parse import quote
from uuid import UUID, uuid4

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Header,
    HTTPException,
    Response,
    UploadFile,
)
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import rag
from .account_data import (
    AccountDataConflict,
    AccountDataError,
    AccountDataNotFound,
    SupabaseUserData,
)
from .account_documents import (
    delete_account_pdf,
    process_account_pdf,
    public_document,
    retrieve_account_chunks,
    retry_account_pdf,
    start_account_pdf,
)
from .agent_controller import (
    AgentConfigurationError,
    AgentExecutionError,
    AgentInputError,
    get_agent_controller,
)
from .auth import AccountPrincipal, require_account
from .code_generator import (
    CodeGenerationError,
    CodeGenerationInput,
    CodeGenerationResponseError,
    CodeGenerationUnavailable,
    generate_code,
    normalize_language,
)
from .config import settings
from .embeddings import EmbeddingError
from .llm import LLMError, generate_answer
from .pdf_processing import PdfProcessingError
from .quiz_models import QuizRequest, QuizResponse
from .quiz_service import QuizGenerationError, generate_quiz
from .rag_search import (
    MAX_CHARS_PER_RESULT,
    MAX_RESULTS,
    account_document_search_scope,
    selected_document_scope,
)

log = logging.getLogger("rag.account_routes")
router = APIRouter(prefix="/api/account", tags=["account"])


class AccountIdentityResponse(BaseModel):
    account_id: str


@router.get("/me", response_model=AccountIdentityResponse)
def get_account_identity(
    account: AccountPrincipal = Depends(require_account),
) -> AccountIdentityResponse:
    return AccountIdentityResponse(account_id=account.user_id)


def _data(account: AccountPrincipal) -> SupabaseUserData:
    try:
        return SupabaseUserData(account)
    except AccountDataError as exc:
        raise HTTPException(exc.status_code, str(exc)) from exc


def _http_data_error(exc: AccountDataError) -> HTTPException:
    return HTTPException(exc.status_code, str(exc))


def _document_uuid(value: str) -> str:
    try:
        return str(UUID(value))
    except (ValueError, TypeError, AttributeError) as exc:
        raise HTTPException(422, "A valid document ID is required.") from exc


def _conversation_uuid(value: str) -> str:
    try:
        return str(UUID(value))
    except (ValueError, TypeError, AttributeError) as exc:
        raise HTTPException(422, "A valid conversation ID is required.") from exc


def _safe_account_error(exc: AccountDataError) -> HTTPException:
    return _http_data_error(exc)


def _new_conversation(
    data: SupabaseUserData,
    *,
    mode: str,
    document_id: Optional[str],
    title: str,
    conversation_id: Optional[str] = None,
) -> dict[str, Any]:
    return data.upsert_conversation(
        {
            "id": conversation_id or str(uuid4()),
            "mode": mode,
            "document_id": document_id,
            "title": title,
        }
    )


def _get_or_create_conversation(
    data: SupabaseUserData,
    *,
    mode: str,
    document_id: Optional[str],
    title: str,
    conversation_id: Optional[str],
) -> dict[str, Any]:
    if conversation_id:
        conversation_id = _conversation_uuid(conversation_id)
        try:
            conversation = data.get_conversation(conversation_id)
        except AccountDataNotFound:
            return _new_conversation(
                data,
                mode=mode,
                document_id=document_id,
                title=title,
                conversation_id=conversation_id,
            )
        if (
            conversation.get("mode") != mode
            or conversation.get("document_id") != document_id
        ):
            raise HTTPException(409, "This conversation belongs to a different context.")
        return conversation

    conversation = data.find_conversation(mode=mode, document_id=document_id)
    if conversation:
        return conversation
    try:
        return _new_conversation(
            data, mode=mode, document_id=document_id, title=title
        )
    except AccountDataConflict:
        # A concurrent request may have created the same active conversation.
        conversation = data.find_conversation(mode=mode, document_id=document_id)
        if conversation:
            return conversation
        raise


def _conversation_messages(data: SupabaseUserData, conversation_id: str) -> list[dict]:
    return data.list_messages(conversation_id)


def _messages_for_client(messages: list[dict]) -> list[dict]:
    return [
        {
            "role": item["role"],
            "content": item["content"],
            "sources": item.get("sources") or [],
            "created_at": item.get("created_at"),
        }
        for item in messages
    ]


def _load_prior_history(
    messages: list[dict], request_id: str, limit: int
) -> list[dict[str, str]]:
    return [
        {"role": item["role"], "content": item["content"]}
        for item in messages
        if item.get("request_id") != request_id
        and item.get("role") in ("user", "assistant")
        and isinstance(item.get("content"), str)
    ][-limit:]


@router.post("/documents", status_code=202)
async def upload_account_document(
    background: BackgroundTasks,
    file: UploadFile = File(...),
    idempotency_key: UUID = Header(alias="Idempotency-Key"),
    account: AccountPrincipal = Depends(require_account),
):
    name = re.sub(r"[\x00-\x1f]", "", file.filename or "document.pdf")[:200]
    if not name.lower().endswith(".pdf"):
        raise HTTPException(400, "Only PDF files are supported.")
    content = await file.read(settings.max_upload_bytes + 1)
    if len(content) > settings.max_upload_bytes:
        raise HTTPException(
            413, f"This file is too large. The limit is {settings.MAX_UPLOAD_MB} MB."
        )
    if len(content) < 5 or content[:5] != b"%PDF-":
        raise HTTPException(400, "This file is not a valid PDF.")

    data = _data(account)
    try:
        document, should_process = start_account_pdf(
            data,
            request_id=str(idempotency_key),
            name=name,
            content=content,
        )
        if should_process:
            background.add_task(
                process_account_pdf,
                account,
                document["id"],
                document["processing_attempt_id"],
            )
        return public_document(document)
    except AccountDataConflict as exc:
        raise _safe_account_error(exc) from exc
    except AccountDataError as exc:
        try:
            existing = data.find_document_by_request(str(idempotency_key))
            if existing and existing.get("status") == "uploading":
                data.update_document(
                    existing["id"],
                    {"status": "failed", "error": "The PDF upload could not be completed."},
                    status_filter="eq.uploading",
                )
        except AccountDataError:
            log.warning("Could not record an account upload failure.")
        raise _safe_account_error(exc) from exc
    finally:
        await file.close()


@router.get("/documents")
def list_account_documents(
    account: AccountPrincipal = Depends(require_account),
):
    data = _data(account)
    try:
        return [public_document(document) for document in data.list_documents()]
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


@router.get("/documents/{document_id}/download")
def download_account_document(
    document_id: UUID,
    account: AccountPrincipal = Depends(require_account),
):
    data = _data(account)
    try:
        document = data.get_document(str(document_id))
        content = data.download_pdf(document["storage_path"])
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc
    filename = document.get("name") or "document.pdf"
    fallback = re.sub(r"[^A-Za-z0-9._-]", "_", filename) or "document.pdf"
    return Response(
        content=content,
        media_type="application/pdf",
        headers={
            "Content-Disposition": (
                f'attachment; filename="{fallback}"; '
                f"filename*=UTF-8''{quote(filename, safe='')}"
            )
        },
    )


@router.get("/documents/{document_id}")
def get_account_document(
    document_id: UUID,
    account: AccountPrincipal = Depends(require_account),
):
    try:
        return public_document(_data(account).get_document(str(document_id)))
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


@router.post("/documents/{document_id}/retry", status_code=202)
def retry_account_document(
    document_id: UUID,
    background: BackgroundTasks,
    account: AccountPrincipal = Depends(require_account),
):
    try:
        document, should_process = retry_account_pdf(
            _data(account), str(document_id)
        )
        if should_process:
            background.add_task(
                process_account_pdf,
                account,
                document["id"],
                document["processing_attempt_id"],
            )
        return public_document(document)
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


@router.delete("/documents/{document_id}")
def remove_account_document(
    document_id: UUID,
    account: AccountPrincipal = Depends(require_account),
):
    try:
        delete_account_pdf(_data(account), str(document_id))
        return {"deleted": str(document_id)}
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


class AccountChatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_id: UUID
    question: str = Field(min_length=1, max_length=2000)
    session_id: Optional[UUID] = None
    request_id: Optional[UUID] = None
    top_k: Optional[int] = Field(default=None, ge=1, le=20)


@router.post("/chat")
def account_chat(
    request: AccountChatRequest,
    account: AccountPrincipal = Depends(require_account),
):
    question = request.question.strip()
    if not question:
        raise HTTPException(400, "Please type a question.")
    document_id = str(request.document_id)
    data = _data(account)
    try:
        document = data.get_document(document_id)
        if document.get("status") != "ready":
            raise HTTPException(409, "The selected PDF is not ready yet.")
        conversation = _get_or_create_conversation(
            data,
            mode="normal",
            document_id=document_id,
            title=document.get("name", ""),
            conversation_id=str(request.session_id) if request.session_id else None,
        )
        conversation_id = conversation["id"]
        request_id = str(request.request_id or uuid4())
        previous = data.messages_for_request(conversation_id, request_id)
        user_message = next(
            (item for item in previous if item["role"] == "user"), None
        )
        answer_message = next(
            (item for item in previous if item["role"] == "assistant"), None
        )
        if user_message and user_message.get("content") != question:
            raise HTTPException(409, "This request ID was already used for another message.")
        if answer_message:
            return {
                "answer": answer_message["content"],
                "sources": answer_message.get("sources") or [],
                "session_id": conversation_id,
            }

        messages = data.list_messages(conversation_id)
        history = _load_prior_history(messages, request_id, rag.MAX_HISTORY_MESSAGES)
        data.save_message(conversation_id, request_id, "user", question)
        selected_document, chunks = retrieve_account_chunks(
            data, document_id, question, request.top_k
        )
        sources = rag._sources(chunks, selected_document)
        answer = (
            rag.NOT_FOUND
            if not chunks
            else generate_answer(question, chunks, history)
        )
        saved = data.save_message(
            conversation_id,
            request_id,
            "assistant",
            answer,
            sources,
        )
        return {
            "answer": saved["content"],
            "sources": saved.get("sources") or [],
            "session_id": conversation_id,
        }
    except HTTPException:
        raise
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc
    except LLMError as exc:
        raise HTTPException(exc.status_code, exc.message) from exc
    except EmbeddingError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.get("/chat/conversation")
def get_active_account_chat(
    document_id: UUID,
    account: AccountPrincipal = Depends(require_account),
):
    data = _data(account)
    try:
        data.get_document(str(document_id))
        conversation = data.find_conversation(
            mode="normal", document_id=str(document_id)
        )
        if not conversation:
            return {"session_id": None, "document_id": str(document_id), "messages": []}
        return {
            "session_id": conversation["id"],
            "document_id": conversation.get("document_id"),
            "messages": _messages_for_client(
                data.list_messages(conversation["id"])
            ),
        }
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


@router.get("/chat/session/{session_id}")
def get_account_chat_history(
    session_id: UUID,
    document_id: Optional[UUID] = None,
    account: AccountPrincipal = Depends(require_account),
):
    data = _data(account)
    try:
        conversation = data.get_conversation(str(session_id))
        if conversation.get("mode") != "normal":
            raise HTTPException(409, "This is not a normal chat conversation.")
        if document_id and conversation.get("document_id") != str(document_id):
            raise HTTPException(409, "This conversation belongs to another document.")
        return {
            "session_id": conversation["id"],
            "document_id": conversation.get("document_id"),
            "messages": _messages_for_client(data.list_messages(str(session_id))),
        }
    except HTTPException:
        raise
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


@router.delete("/chat/session/{session_id}")
def clear_account_chat(
    session_id: UUID,
    account: AccountPrincipal = Depends(require_account),
):
    data = _data(account)
    try:
        conversation = data.get_conversation(str(session_id))
        if conversation.get("mode") != "normal":
            raise HTTPException(409, "This is not a normal chat conversation.")
        if not data.delete_conversation(str(session_id)):
            raise AccountDataNotFound("The requested conversation was not found.")
        return {"cleared": str(session_id)}
    except HTTPException:
        raise
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


class AccountAgentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    question: str = Field(min_length=1, max_length=2000)
    history: list[dict[str, str]] = Field(default_factory=list, max_length=20)
    document_id: Optional[UUID] = None
    session_id: Optional[UUID] = None
    request_id: Optional[UUID] = None


@router.post("/agent")
async def account_agent(
    request: AccountAgentRequest,
    account: AccountPrincipal = Depends(require_account),
):
    question = request.question.strip()
    if not question:
        raise HTTPException(400, "Please enter a question.")
    data = _data(account)
    document_id = str(request.document_id) if request.document_id else None
    try:
        document = data.get_document(document_id) if document_id else None
        if document and document.get("status") != "ready":
            raise HTTPException(409, "The selected PDF is not ready yet.")
        conversation = _get_or_create_conversation(
            data,
            mode="agent",
            document_id=document_id,
            title=document.get("name", "") if document else "Agent conversation",
            conversation_id=str(request.session_id) if request.session_id else None,
        )
        conversation_id = conversation["id"]
        request_id = str(request.request_id or uuid4())
        previous = data.messages_for_request(conversation_id, request_id)
        user_message = next(
            (item for item in previous if item["role"] == "user"), None
        )
        answer_message = next(
            (item for item in previous if item["role"] == "assistant"), None
        )
        if user_message and user_message.get("content") != question:
            raise HTTPException(409, "This request ID was already used for another message.")
        if answer_message:
            return {
                "answer": answer_message["content"],
                "sources": answer_message.get("sources") or [],
                "session_id": conversation_id,
            }

        messages = data.list_messages(conversation_id)
        history = _load_prior_history(messages, request_id, 20)
        data.save_message(conversation_id, request_id, "user", question)

        def search_account_document(selected_id: str, query: str) -> str:
            try:
                selected, chunks = retrieve_account_chunks(
                    data, selected_id, query, MAX_RESULTS
                )
            except AccountDataError as exc:
                return json.dumps(
                    {"results": [], "message": str(exc)},
                    ensure_ascii=False,
                )
            results = []
            for chunk in chunks[:MAX_RESULTS]:
                text = chunk["text"]
                results.append(
                    {
                        "document_id": selected["id"],
                        "document_name": selected["name"],
                        "page": chunk["page"],
                        "text": text[:MAX_CHARS_PER_RESULT],
                        "truncated": len(text) > MAX_CHARS_PER_RESULT,
                    }
                )
            return json.dumps({"results": results}, ensure_ascii=False)

        with selected_document_scope(document_id), account_document_search_scope(
            search_account_document if document_id else None
        ):
            result = await get_agent_controller().run_with_result(question, history)
        saved = data.save_message(
            conversation_id,
            request_id,
            "assistant",
            result.answer,
            result.sources,
        )
        return {
            "answer": saved["content"],
            "sources": saved.get("sources") or [],
            "session_id": conversation_id,
        }
    except HTTPException:
        raise
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc
    except AgentInputError as exc:
        raise HTTPException(400, str(exc)) from exc
    except AgentConfigurationError as exc:
        raise HTTPException(503, str(exc)) from exc
    except AgentExecutionError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.get("/agent/session")
def get_account_agent_history(
    document_id: Optional[UUID] = None,
    account: AccountPrincipal = Depends(require_account),
):
    data = _data(account)
    selected_id = str(document_id) if document_id else None
    try:
        if selected_id:
            data.get_document(selected_id)
        conversation = data.find_conversation(
            mode="agent", document_id=selected_id
        )
        if not conversation:
            return {
                "session_id": None,
                "document_id": selected_id,
                "messages": [],
            }
        return {
            "session_id": conversation["id"],
            "document_id": conversation.get("document_id"),
            "messages": _messages_for_client(
                data.list_messages(conversation["id"])
            ),
        }
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


@router.delete("/agent/session/{session_id}")
def clear_account_agent(
    session_id: UUID,
    account: AccountPrincipal = Depends(require_account),
):
    data = _data(account)
    try:
        conversation = data.get_conversation(str(session_id))
        if conversation.get("mode") != "agent":
            raise HTTPException(409, "This is not an Agent conversation.")
        if not data.delete_conversation(str(session_id)):
            raise AccountDataNotFound("The requested conversation was not found.")
        return {"cleared": str(session_id)}
    except HTTPException:
        raise
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


@router.post("/quiz", response_model=QuizResponse)
def generate_account_quiz(
    request: QuizRequest,
    x_selected_document_id: Optional[UUID] = Header(
        default=None, alias="X-Selected-Document-ID"
    ),
    account: AccountPrincipal = Depends(require_account),
) -> QuizResponse:
    if request.source == "general":
        try:
            return generate_quiz(request)
        except QuizGenerationError as exc:
            raise HTTPException(exc.status_code, exc.message) from exc
    if x_selected_document_id is None:
        raise HTTPException(400, "Select a ready account PDF before generating this quiz.")
    data = _data(account)
    try:
        document = data.get_document(str(x_selected_document_id))
        if document.get("status") != "ready":
            raise HTTPException(409, "The selected PDF is not ready yet.")
        return generate_quiz(
            request,
            selected_document_id=str(x_selected_document_id),
            document_store=data,
            retrieve_chunks=lambda selected, query, count: retrieve_account_chunks(
                data, selected["id"], query, count
            )[1],
        )
    except HTTPException:
        raise
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc
    except QuizGenerationError as exc:
        raise HTTPException(exc.status_code, exc.message) from exc


class CodeGenerationResponse(BaseModel):
    code: str
    language: str


class AccountCodeImprovementRequest(CodeGenerationInput):
    model_config = ConfigDict(extra="forbid")

    document_id: Optional[str] = Field(default=None, min_length=1, max_length=100)


async def _account_code_response(
    request: CodeGenerationInput,
    reference_context: Optional[str] = None,
) -> CodeGenerationResponse:
    try:
        code, _language = await generate_code(
            request.instructions,
            request.language,
            lambda: get_agent_controller().get_code_generation_model(),
            current_code=request.current_code,
            reference_context=reference_context,
        )
    except AgentConfigurationError as exc:
        raise HTTPException(503, str(exc)) from exc
    except CodeGenerationUnavailable as exc:
        raise HTTPException(503, str(exc)) from exc
    except CodeGenerationResponseError as exc:
        raise HTTPException(502, str(exc)) from exc
    except CodeGenerationError as exc:
        raise HTTPException(422, str(exc)) from exc
    return CodeGenerationResponse(code=code, language=normalize_language(request.language))


@router.post("/code", response_model=CodeGenerationResponse)
async def generate_account_code(
    request: CodeGenerationInput,
    _account: AccountPrincipal = Depends(require_account),
) -> CodeGenerationResponse:
    return await _account_code_response(request)


@router.post("/code/improve", response_model=CodeGenerationResponse)
async def improve_account_code(
    request: AccountCodeImprovementRequest,
    account: AccountPrincipal = Depends(require_account),
) -> CodeGenerationResponse:
    if not request.instructions.strip() or not (request.current_code or "").strip():
        raise HTTPException(422, "Provide code and describe the changes you want.")
    if not request.document_id:
        return await _account_code_response(request)
    document_id = _document_uuid(request.document_id)
    data = _data(account)
    try:
        _document, chunks = retrieve_account_chunks(
            data, document_id, request.instructions, MAX_RESULTS
        )
        if not chunks:
            raise HTTPException(
                422,
                "No relevant information was found in the selected PDF. No code changes were generated.",
            )
        reference_context = json.dumps(
            {
                "results": [
                    {
                        "document_id": document_id,
                        "document_name": _document["name"],
                        "page": chunk["page"],
                        "text": chunk["text"][:MAX_CHARS_PER_RESULT],
                    }
                    for chunk in chunks
                ]
            },
            ensure_ascii=False,
        )[:6000]
        return await _account_code_response(request, reference_context)
    except HTTPException:
        raise
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc
    except EmbeddingError as exc:
        raise HTTPException(502, str(exc)) from exc


class ColorPreference(BaseModel):
    model_config = ConfigDict(extra="forbid")

    active: bool
    segment: int = Field(ge=0, le=3)
    step: int = Field(ge=0, le=4)


class ModeAppearancePreference(BaseModel):
    model_config = ConfigDict(extra="forbid")

    backgroundImage: Optional[str] = Field(default=None, max_length=300)
    color: ColorPreference

    @field_validator("backgroundImage")
    @classmethod
    def validate_background(cls, value: Optional[str]) -> Optional[str]:
        if value is not None and (
            not value.startswith(("/images/DarkMode/", "/images/LightMode/"))
            or ".." in value
        ):
            raise ValueError("Appearance images must be a built-in DocuMind background.")
        return value


class AppearancePreference(BaseModel):
    model_config = ConfigDict(extra="forbid")

    dark: ModeAppearancePreference
    light: ModeAppearancePreference


class AccountPreferenceUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    theme: Optional[Literal["dark", "light"]] = None
    appearance: Optional[AppearancePreference] = None
    top_k: Optional[int] = Field(default=None, ge=0, le=20)


@router.get("/preferences")
def get_account_preferences(
    account: AccountPrincipal = Depends(require_account),
):
    try:
        preferences = _data(account).get_preferences()
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc
    return {
        key: preferences[key]
        for key in ("theme", "appearance", "top_k")
        if key in preferences
    }


@router.put("/preferences")
def update_account_preferences(
    request: AccountPreferenceUpdate,
    account: AccountPrincipal = Depends(require_account),
):
    updates = request.model_dump(exclude_unset=True, exclude_none=True)
    if not updates:
        raise HTTPException(422, "Provide at least one account preference.")
    if "appearance" in updates:
        updates["appearance"] = request.appearance.model_dump()
    data = _data(account)
    try:
        saved = data.update_preferences(updates)
        return {
            key: saved[key]
            for key in ("theme", "appearance", "top_k")
            if key in saved
        }
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc


class AccountImportJobUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    idempotency_key: UUID
    status: Literal["pending", "processing", "completed", "failed"]
    result: dict[str, Any] = Field(default_factory=dict)


@router.post("/import-jobs")
def update_account_import_job(
    request: AccountImportJobUpdate,
    account: AccountPrincipal = Depends(require_account),
):
    try:
        return _data(account).save_import_job(
            str(request.idempotency_key),
            request.status,
            request.result,
        )
    except AccountDataError as exc:
        raise _safe_account_error(exc) from exc
