"""Embedding provider abstraction. Independent of the LLM provider (SRS 12.1)."""
import logging
import re
import threading
from typing import List

import httpx

from .config import settings

log = logging.getLogger("rag.embeddings")


class EmbeddingError(Exception):
    pass


def collection_name() -> str:
    """Each embedding provider/model gets its own Chroma collection so vectors
    of different dimensions/models are never mixed."""
    if settings.EMBEDDING_PROVIDER == "voyage":
        raw = f"docs_voyage_{settings.VOYAGE_MODEL}"
    else:
        raw = "docs_local_minilm"
    return re.sub(r"[^a-zA-Z0-9_-]", "_", raw)[:60]


class _LocalEmbedder:
    def __init__(self):
        self._ef = None
        self._lock = threading.Lock()

    def embed(self, texts: List[str], is_query: bool) -> List[List[float]]:
        with self._lock:
            if self._ef is None:
                try:
                    from chromadb.utils.embedding_functions import ONNXMiniLM_L6_V2

                    self._ef = ONNXMiniLM_L6_V2()
                except Exception as exc:
                    log.exception("Could not initialize the local embedding model")
                    raise EmbeddingError(
                        "The local embedding model could not be initialized. "
                        "Check the backend logs for details."
                    ) from exc
            try:
                vectors = self._ef(texts)
                return [[float(x) for x in vector] for vector in vectors]
            except Exception as exc:
                log.exception(
                    "Could not create local embeddings for %s text chunks",
                    len(texts),
                )
                raise EmbeddingError(
                    "Creating embeddings with the local model failed. "
                    "Check the backend logs for details."
                ) from exc


class _VoyageEmbedder:
    URL = "https://api.voyageai.com/v1/embeddings"

    def embed(self, texts: List[str], is_query: bool) -> List[List[float]]:
        if not settings.VOYAGE_API_KEY:
            raise EmbeddingError("VOYAGE_API_KEY is not set on the server.")
        out: List[List[float]] = []
        for i in range(0, len(texts), 64):
            batch = texts[i : i + 64]
            try:
                resp = httpx.post(
                    self.URL,
                    headers={"Authorization": f"Bearer {settings.VOYAGE_API_KEY}"},
                    json={
                        "input": batch,
                        "model": settings.VOYAGE_MODEL,
                        "input_type": "query" if is_query else "document",
                    },
                    timeout=60,
                )
            except httpx.HTTPError as exc:
                raise EmbeddingError("Could not reach the embedding service.") from exc
            if resp.status_code != 200:
                raise EmbeddingError(
                    f"The embedding service returned an error (HTTP {resp.status_code})."
                )
            data = sorted(resp.json()["data"], key=lambda d: d["index"])
            out.extend(d["embedding"] for d in data)
        return out


_embedder = _VoyageEmbedder() if settings.EMBEDDING_PROVIDER == "voyage" else _LocalEmbedder()


def embed_documents(texts: List[str]) -> List[List[float]]:
    return _embedder.embed(texts, is_query=False)


def embed_query(text: str) -> List[float]:
    return _embedder.embed([text], is_query=True)[0]
