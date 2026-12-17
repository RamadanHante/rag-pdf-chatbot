"""Helpers for route tests that bypass guest-cookie verification explicitly."""
import tempfile
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import routes
from app.config import settings
from app.guest_data import GuestDataContext, get_guest_data_context
from app.storage import ChatStore, DocumentStore


def guest_test_client(
    app: FastAPI,
    document_store: DocumentStore | None = None,
) -> TestClient:
    temp_dir = tempfile.TemporaryDirectory()
    root = Path(temp_dir.name)
    active_context = routes._request_guest_context.get()
    if document_store is None and active_context is not None:
        context = active_context
        app.dependency_overrides[get_guest_data_context] = lambda: context
        client = TestClient(app)
        client._guest_test_context = context
        client._guest_test_temp_dir = temp_dir
        return client
    if document_store is None:
        document_store = routes.store or DocumentStore(
            root / "documents.json",
            pdf_dir=root / "pdfs",
        )
    chat_store = ChatStore(root / "chat_history.json")
    context = GuestDataContext(
        session_id="a" * 32,
        document_store=document_store,
        chat_store=chat_store,
        collection_name="test_guest_collection",
    )
    app.dependency_overrides[get_guest_data_context] = lambda: context
    client = TestClient(app)
    client._guest_test_context = context
    client._guest_test_temp_dir = temp_dir
    return client
