"""ChromaDB wrapper. Every query is filtered by document_id (FR-19, NFR-06)."""
import threading
from typing import List

import chromadb

from .config import settings

_client = None
_lock = threading.Lock()


def _get_client():
    global _client
    with _lock:
        if _client is None:
            settings.ensure_dirs()
            _client = chromadb.PersistentClient(path=str(settings.chroma_dir))
        return _client


def _collection(name: str):
    return _get_client().get_or_create_collection(
        name=name, metadata={"hnsw:space": "cosine"}
    )


def add_chunks(
    collection: str,
    document_id: str,
    document_name: str,
    chunks: List[dict],
    embeddings: List[List[float]],
) -> None:
    col = _collection(collection)
    for i in range(0, len(chunks), 500):
        part = chunks[i : i + 500]
        col.add(
            ids=[f"{document_id}:{c['chunk_index']}" for c in part],
            documents=[c["text"] for c in part],
            embeddings=embeddings[i : i + 500],
            metadatas=[
                {
                    "document_id": document_id,
                    "source": document_name,
                    "page": int(c["page"]),
                    "chunk_index": int(c["chunk_index"]),
                }
                for c in part
            ],
        )


def delete_document(collection: str, document_id: str) -> None:
    _collection(collection).delete(where={"document_id": document_id})


def query(collection: str, document_id: str, embedding: List[float], k: int) -> List[dict]:
    res = _collection(collection).query(
        query_embeddings=[embedding],
        n_results=k,
        where={"document_id": document_id},
        include=["documents", "metadatas", "distances"],
    )
    docs = (res.get("documents") or [[]])[0]
    metas = (res.get("metadatas") or [[]])[0]
    dists = (res.get("distances") or [[]])[0]
    return [
        {"text": d, "page": m.get("page"), "source": m.get("source"),
         "chunk_index": m.get("chunk_index"), "distance": dist}
        for d, m, dist in zip(docs, metas, dists)
    ]
