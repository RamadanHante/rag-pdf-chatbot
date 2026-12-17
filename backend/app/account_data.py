"""User-scoped Supabase REST and Storage access for account-owned data."""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any, Iterable, Optional
from urllib.parse import quote
from uuid import uuid4

import httpx

from .auth import AccountPrincipal
from .config import settings

log = logging.getLogger("rag.account_data")


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class AccountDataError(RuntimeError):
    status_code = 502


class AccountDataUnavailable(AccountDataError):
    status_code = 503


class AccountDataNotFound(AccountDataError):
    status_code = 404


class AccountDataConflict(AccountDataError):
    status_code = 409


class AccountDataUnauthorized(AccountDataError):
    status_code = 401


class SupabaseUserData:
    """Calls Supabase with the verified user's JWT; never uses an admin key."""

    def __init__(self, principal: AccountPrincipal):
        if not principal.user_id or not principal.access_token:
            raise AccountDataUnavailable(
                "A verified Supabase access token is required for account data."
            )
        if not settings.SUPABASE_URL or not settings.SUPABASE_PUBLISHABLE_KEY:
            raise AccountDataUnavailable(
                "Account data is not configured on the server."
            )
        self.principal = principal
        self._base_url = settings.SUPABASE_URL.rstrip("/")

    def _headers(self, prefer: Optional[str] = None) -> dict[str, str]:
        headers = {
            "apikey": settings.SUPABASE_PUBLISHABLE_KEY,
            "Authorization": f"Bearer {self.principal.access_token}",
        }
        if prefer:
            headers["Prefer"] = prefer
        return headers

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: Optional[dict[str, str]] = None,
        json: Any = None,
        content: Optional[bytes] = None,
        headers: Optional[dict[str, str]] = None,
        expected: Iterable[int] = (200, 201, 204),
    ) -> httpx.Response:
        try:
            response = httpx.request(
                method,
                f"{self._base_url}{path}",
                params=params,
                json=json,
                content=content,
                headers={**self._headers(), **(headers or {})},
                timeout=30.0,
                follow_redirects=False,
            )
        except httpx.RequestError as exc:
            log.warning("Supabase account request failed (%s)", type(exc).__name__)
            raise AccountDataUnavailable(
                "Account storage is temporarily unavailable."
            ) from exc

        if response.status_code in expected:
            return response
        if response.status_code in (401, 403):
            raise AccountDataUnauthorized(
                "The account session is no longer authorized. Sign in again."
            )
        if response.status_code == 404:
            raise AccountDataNotFound("The requested account record was not found.")
        if response.status_code == 409:
            raise AccountDataConflict(
                "The account request conflicts with an existing record."
            )
        log.warning(
            "Supabase account request returned HTTP %s",
            response.status_code,
        )
        raise AccountDataUnavailable("Account storage could not complete the request.")

    @staticmethod
    def _json(response: httpx.Response) -> Any:
        if response.status_code == 204 or not response.content:
            return None
        try:
            return response.json()
        except ValueError as exc:
            raise AccountDataUnavailable(
                "Account storage returned an invalid response."
            ) from exc

    def _table(
        self,
        method: str,
        table: str,
        *,
        params: Optional[dict[str, str]] = None,
        rows: Any = None,
        prefer: Optional[str] = None,
        headers: Optional[dict[str, str]] = None,
    ) -> Any:
        response = self._request(
            method,
            f"/rest/v1/{table}",
            params=params,
            json=rows,
            headers={
                **({"Prefer": prefer} if prefer else {}),
                **(headers or {}),
            },
        )
        return self._json(response)

    def list_documents(self) -> list[dict[str, Any]]:
        rows = self._table(
            "GET",
            "account_documents",
            params={
                "select": "*",
                "owner_id": f"eq.{self.principal.user_id}",
                "order": "created_at.desc",
                "limit": "500",
            },
        )
        return rows if isinstance(rows, list) else []

    def get_document(self, document_id: str) -> dict[str, Any]:
        rows = self._table(
            "GET",
            "account_documents",
            params={
                "select": "*",
                "id": f"eq.{document_id}",
                "owner_id": f"eq.{self.principal.user_id}",
                "limit": "1",
            },
        )
        if not isinstance(rows, list) or not rows:
            raise AccountDataNotFound("The requested document was not found.")
        return rows[0]

    def get(self, document_id: str) -> dict[str, Any]:
        return self.get_document(document_id)

    def find_document_by_request(self, request_id: str) -> Optional[dict[str, Any]]:
        rows = self._table(
            "GET",
            "account_documents",
            params={
                "select": "*",
                "request_id": f"eq.{request_id}",
                "owner_id": f"eq.{self.principal.user_id}",
                "limit": "1",
            },
        )
        return rows[0] if isinstance(rows, list) and rows else None

    def create_document(self, row: dict[str, Any]) -> dict[str, Any]:
        rows = self._table(
            "POST",
            "account_documents",
            rows={**row, "owner_id": self.principal.user_id},
            prefer="return=representation",
        )
        if not isinstance(rows, list) or not rows:
            raise AccountDataUnavailable("Account storage did not save the document.")
        return rows[0]

    def update_document(
        self,
        document_id: str,
        values: dict[str, Any],
        *,
        status_filter: Optional[str] = None,
        updated_before: Optional[str] = None,
        attempt_id: Optional[str] = None,
    ) -> Optional[dict[str, Any]]:
        params = {
            "id": f"eq.{document_id}",
            "owner_id": f"eq.{self.principal.user_id}",
        }
        if status_filter:
            params["status"] = status_filter
        if updated_before:
            params["updated_at"] = f"lt.{updated_before}"
        if attempt_id:
            params["processing_attempt_id"] = f"eq.{attempt_id}"
        rows = self._table(
            "PATCH",
            "account_documents",
            params=params,
            rows={**values, "updated_at": _utc_now()},
            prefer="return=representation",
        )
        return rows[0] if isinstance(rows, list) and rows else None

    def claim_document_processing(
        self,
        document_id: str,
        allowed_status: str,
        *,
        updated_before: Optional[str] = None,
    ) -> Optional[dict[str, Any]]:
        return self.update_document(
            document_id,
            {
                "status": "processing",
                "progress": 0,
                "error": None,
                "processing_started_at": _utc_now(),
                "processing_attempt_id": str(uuid4()),
                "embedding_provider": settings.EMBEDDING_PROVIDER,
            },
            status_filter=allowed_status,
            updated_before=updated_before,
        )

    def delete_document_record(self, document_id: str) -> bool:
        rows = self._table(
            "DELETE",
            "account_documents",
            params={
                "id": f"eq.{document_id}",
                "owner_id": f"eq.{self.principal.user_id}",
            },
            prefer="return=representation",
        )
        return isinstance(rows, list) and bool(rows)

    def upload_pdf(self, storage_path: str, data: bytes, *, upsert: bool) -> None:
        encoded_path = quote(storage_path, safe="/")
        self._request(
            "POST",
            f"/storage/v1/object/account-pdfs/{encoded_path}",
            content=data,
            headers={
                "Content-Type": "application/pdf",
                "x-upsert": "true" if upsert else "false",
            },
            expected=(200, 201),
        )

    def download_pdf(self, storage_path: str) -> bytes:
        encoded_path = quote(storage_path, safe="/")
        response = self._request(
            "GET",
            f"/storage/v1/object/account-pdfs/{encoded_path}",
            expected=(200,),
        )
        return response.content

    def delete_pdf(self, storage_path: str) -> None:
        encoded_path = quote(storage_path, safe="/")
        self._request(
            "DELETE",
            f"/storage/v1/object/account-pdfs/{encoded_path}",
            expected=(200, 204),
        )

    def delete_chunks(self, document_id: str) -> None:
        self._table(
            "DELETE",
            "account_document_chunks",
            params={
                "document_id": f"eq.{document_id}",
                "owner_id": f"eq.{self.principal.user_id}",
            },
        )

    def insert_chunks(
        self,
        document_id: str,
        attempt_id: str,
        chunks: list[dict[str, Any]],
    ) -> None:
        rows = [
            {
                **chunk,
                "owner_id": self.principal.user_id,
                "document_id": document_id,
                "processing_attempt_id": attempt_id,
            }
            for chunk in chunks
        ]
        self._table(
            "POST",
            "account_document_chunks",
            params={
                "on_conflict": "owner_id,document_id,processing_attempt_id,chunk_index"
            },
            rows=rows,
            prefer="resolution=merge-duplicates,return=minimal",
        )

    def list_chunks(self, document_id: str, attempt_id: str) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        offset = 0
        page_size = 500
        while True:
            rows = self._table(
                "GET",
                "account_document_chunks",
                params={
                    "select": "chunk_index,page,content,embedding",
                    "document_id": f"eq.{document_id}",
                    "processing_attempt_id": f"eq.{attempt_id}",
                    "owner_id": f"eq.{self.principal.user_id}",
                    "order": "chunk_index.asc",
                    "limit": str(page_size),
                    "offset": str(offset),
                },
                headers={
                    "Range-Unit": "items",
                    "Range": f"{offset}-{offset + page_size - 1}",
                },
            )
            if not isinstance(rows, list):
                raise AccountDataUnavailable("Account storage returned invalid document chunks.")
            result.extend(rows)
            if len(rows) < page_size:
                return result
            offset += page_size

    def upsert_conversation(self, row: dict[str, Any]) -> dict[str, Any]:
        rows = self._table(
            "POST",
            "account_conversations",
            params={"on_conflict": "id"},
            rows={**row, "owner_id": self.principal.user_id},
            prefer="resolution=merge-duplicates,return=representation",
        )
        if not isinstance(rows, list) or not rows:
            raise AccountDataUnavailable("Account storage did not save the conversation.")
        return rows[0]

    def find_conversation(
        self, *, mode: str, document_id: Optional[str]
    ) -> Optional[dict[str, Any]]:
        params = {
            "select": "*",
            "owner_id": f"eq.{self.principal.user_id}",
            "mode": f"eq.{mode}",
            "order": "updated_at.desc",
            "limit": "1",
        }
        params["document_id"] = (
            f"eq.{document_id}" if document_id else "is.null"
        )
        rows = self._table("GET", "account_conversations", params=params)
        return rows[0] if isinstance(rows, list) and rows else None

    def get_conversation(self, conversation_id: str) -> dict[str, Any]:
        rows = self._table(
            "GET",
            "account_conversations",
            params={
                "select": "*",
                "id": f"eq.{conversation_id}",
                "owner_id": f"eq.{self.principal.user_id}",
                "limit": "1",
            },
        )
        if not isinstance(rows, list) or not rows:
            raise AccountDataNotFound("The requested conversation was not found.")
        return rows[0]

    def update_conversation(self, conversation_id: str) -> None:
        self._table(
            "PATCH",
            "account_conversations",
            params={
                "id": f"eq.{conversation_id}",
                "owner_id": f"eq.{self.principal.user_id}",
            },
            rows={"updated_at": _utc_now()},
        )

    def list_messages(self, conversation_id: str) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        offset = 0
        page_size = 500
        while True:
            rows = self._table(
                "GET",
                "account_messages",
                params={
                    "select": "id,request_id,role,content,sources,created_at",
                    "conversation_id": f"eq.{conversation_id}",
                    "owner_id": f"eq.{self.principal.user_id}",
                    "order": "created_at.asc,id.asc",
                    "limit": str(page_size),
                    "offset": str(offset),
                },
                headers={
                    "Range-Unit": "items",
                    "Range": f"{offset}-{offset + page_size - 1}",
                },
            )
            if not isinstance(rows, list):
                raise AccountDataUnavailable("Account storage returned invalid messages.")
            result.extend(rows)
            if len(rows) < page_size:
                return result
            offset += page_size

    def messages_for_request(
        self, conversation_id: str, request_id: str
    ) -> list[dict[str, Any]]:
        rows = self._table(
            "GET",
            "account_messages",
            params={
                "select": "id,request_id,role,content,sources,created_at",
                "conversation_id": f"eq.{conversation_id}",
                "request_id": f"eq.{request_id}",
                "owner_id": f"eq.{self.principal.user_id}",
                "order": "created_at.asc,id.asc",
            },
        )
        return rows if isinstance(rows, list) else []

    def save_message_pair(
        self,
        conversation_id: str,
        request_id: str,
        question: str,
        answer: str,
        sources: list[dict[str, Any]],
    ) -> None:
        self._table(
            "POST",
            "account_messages",
            params={"on_conflict": "owner_id,conversation_id,request_id,role"},
            rows=[
                {
                    "owner_id": self.principal.user_id,
                    "conversation_id": conversation_id,
                    "request_id": request_id,
                    "role": "user",
                    "content": question,
                    "sources": [],
                },
                {
                    "owner_id": self.principal.user_id,
                    "conversation_id": conversation_id,
                    "request_id": request_id,
                    "role": "assistant",
                    "content": answer,
                    "sources": sources,
                },
            ],
            prefer="resolution=merge-duplicates,return=minimal",
        )
        self.update_conversation(conversation_id)

    def save_message(
        self,
        conversation_id: str,
        request_id: str,
        role: str,
        content: str,
        sources: Optional[list[dict[str, Any]]] = None,
    ) -> dict[str, Any]:
        row = {
            "owner_id": self.principal.user_id,
            "conversation_id": conversation_id,
            "request_id": request_id,
            "role": role,
            "content": content,
            "sources": sources or [],
        }
        try:
            rows = self._table(
                "POST",
                "account_messages",
                rows=row,
                prefer="return=representation",
            )
            if not isinstance(rows, list) or not rows:
                raise AccountDataUnavailable("Account storage did not save the message.")
            saved = rows[0]
        except AccountDataConflict:
            existing = self.messages_for_request(conversation_id, request_id)
            saved = next(
                (message for message in existing if message["role"] == role),
                None,
            )
            if saved is None:
                raise
            if role == "user" and saved.get("content") != content:
                raise AccountDataConflict(
                    "This message request ID was already used for different content."
                )
        self.update_conversation(conversation_id)
        return saved

    def delete_conversation(self, conversation_id: str) -> bool:
        rows = self._table(
            "DELETE",
            "account_conversations",
            params={
                "id": f"eq.{conversation_id}",
                "owner_id": f"eq.{self.principal.user_id}",
            },
            prefer="return=representation",
        )
        return isinstance(rows, list) and bool(rows)

    def get_preferences(self) -> dict[str, Any]:
        rows = self._table(
            "GET",
            "account_preferences",
            params={
                "select": "theme,appearance,top_k,preferences",
                "owner_id": f"eq.{self.principal.user_id}",
                "limit": "1",
            },
        )
        if not isinstance(rows, list) or not rows:
            return {"theme": "dark", "appearance": {}, "top_k": 0}
        row = rows[0]
        result = {
            key: row.get(key)
            for key in ("theme", "appearance", "top_k")
        }
        preferences = row.get("preferences")
        if isinstance(preferences, dict):
            result.update(preferences)
        return result

    def update_preferences(self, values: dict[str, Any]) -> dict[str, Any]:
        existing = self._table(
            "GET",
            "account_preferences",
            params={
                "select": "owner_id",
                "owner_id": f"eq.{self.principal.user_id}",
                "limit": "1",
            },
        )
        if isinstance(existing, list) and existing:
            rows = self._table(
                "PATCH",
                "account_preferences",
                params={"owner_id": f"eq.{self.principal.user_id}"},
                rows=values,
                prefer="return=representation",
            )
        else:
            try:
                rows = self._table(
                    "POST",
                    "account_preferences",
                    rows={"owner_id": self.principal.user_id, **values},
                    prefer="return=representation",
                )
            except AccountDataConflict:
                rows = self._table(
                    "PATCH",
                    "account_preferences",
                    params={"owner_id": f"eq.{self.principal.user_id}"},
                    rows=values,
                    prefer="return=representation",
                )
        if not isinstance(rows, list) or not rows:
            raise AccountDataUnavailable("Account storage did not save preferences.")
        return {
            key: rows[0].get(key)
            for key in ("theme", "appearance", "top_k")
        }

    def save_import_job(
        self, idempotency_key: str, status: str, result: dict[str, Any]
    ) -> dict[str, Any]:
        rows = self._table(
            "POST",
            "account_import_jobs",
            params={"on_conflict": "owner_id,idempotency_key"},
            rows={
                "owner_id": self.principal.user_id,
                "idempotency_key": idempotency_key,
                "status": status,
                "result": result,
            },
            prefer="resolution=merge-duplicates,return=representation",
        )
        if not isinstance(rows, list) or not rows:
            raise AccountDataUnavailable("Account storage did not save the import status.")
        return rows[0]
