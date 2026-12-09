"""Document ingestion pipeline (SRS 8.1). Runs in a background task."""
import logging
import threading
from contextlib import contextmanager

from . import vectorstore
from .chunking import chunk_pages
from .config import settings
from .embeddings import EmbeddingError, embed_documents
from .pdf_processing import PdfProcessingError, extract_pages
from .storage import FAILED, READY, DocumentStore

log = logging.getLogger("rag.ingest")
BATCH = 64
_ingestion_lock = threading.Lock()


@contextmanager
def ingestion_lock():
    with _ingestion_lock:
        yield


def ingest_document(store: DocumentStore, doc_id: str) -> None:
    with ingestion_lock():
        _ingest_document(store, doc_id)


def _ingest_document(store: DocumentStore, doc_id: str) -> None:
    doc = store.get(doc_id)
    if not doc:
        return
    try:
        log.info("Starting ingestion for document %s", doc_id)
        pages = extract_pages(store.pdf_path(doc_id))
        store.update(doc_id, progress=10, pages=len(pages))
        log.info("Extracted %s pages from document %s", len(pages), doc_id)

        chunks = chunk_pages(pages, settings.CHUNK_SIZE, settings.CHUNK_OVERLAP)
        if not chunks:
            raise PdfProcessingError("No readable text was found in this PDF.")
        log.info("Created %s chunks for document %s", len(chunks), doc_id)

        vectors = []
        for i in range(0, len(chunks), BATCH):
            batch = [c["text"] for c in chunks[i : i + BATCH]]
            vectors.extend(embed_documents(batch))
            store.update(doc_id, progress=10 + int(80 * min(i + BATCH, len(chunks)) / len(chunks)))

        # Document may have been removed while processing.
        if not store.get(doc_id):
            return
        vectorstore.add_chunks(doc["collection"], doc_id, doc["name"], chunks, vectors)
        if store.update(doc_id, status=READY, progress=100, chunks=len(chunks), error=None):
            log.info("Document %s is ready with %s indexed chunks", doc_id, len(chunks))
    except (PdfProcessingError, EmbeddingError) as exc:
        log.warning("Document %s ingestion failed: %s", doc_id, exc)
        _fail(store, doc, str(exc))
    except Exception:
        log.exception("Ingestion failed for %s", doc_id)
        _fail(store, doc, "Something went wrong while processing this PDF. Please try again.")


def _fail(store: DocumentStore, doc: dict, message: str) -> None:
    try:
        vectorstore.delete_document(doc["collection"], doc["id"])
    except Exception:
        log.exception("Could not remove partial vectors for failed document %s", doc["id"])
    try:
        store.update(doc["id"], status=FAILED, error=message)
    except Exception:
        log.exception("Could not persist failed status for document %s", doc["id"])
