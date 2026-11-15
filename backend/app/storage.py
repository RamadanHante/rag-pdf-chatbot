"""Document registry persisted as JSON (survives restarts)."""
import json
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

from .config import settings

UPLOADING = "uploading"
PROCESSING = "processing"
READY = "ready"
FAILED = "failed"


class DocumentStore:
    def __init__(self, path: Path):
        self._path = path
        self._lock = threading.RLock()
        self._docs: Dict[str, dict] = {}
        self._load()

    # ---- persistence ----
    def _load(self) -> None:
        if self._path.exists():
            try:
                self._docs = json.loads(self._path.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError):
                self._docs = {}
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
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._docs, indent=2), encoding="utf-8")
        tmp.replace(self._path)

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
            self._save()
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
            doc.update(fields)
            self._save()
            return dict(doc)

    def delete(self, doc_id: str) -> Optional[dict]:
        with self._lock:
            doc = self._docs.pop(doc_id, None)
            self._save()
            return doc

    def pdf_path(self, doc_id: str) -> Path:
        # Internal, generated filename only; the uploaded name is never used on disk (NFR-05).
        return settings.pdf_dir / f"{doc_id}.pdf"
