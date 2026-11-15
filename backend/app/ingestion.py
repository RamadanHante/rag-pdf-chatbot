"""Document ingestion pipeline (SRS 8.1). Runs in a background task."""
import logging

from . import vectorstore
from .chunking import chunk_pages
from .config import settings
from .embeddings import EmbeddingError, embed_documents
from .pdf_processing import PdfProcessingError, extract_pages
from .storage import FAILED, READY, DocumentStore

log = logging.getLogger("rag.ingest")
BATCH = 64


def ingest_document(store: DocumentStore, doc_id: str) -> None:
    doc = store.get(doc_id)
    if not doc:
        return
    try:
        pages = extract_pages(store.pdf_path(doc_id))
        store.update(doc_id, progress=10, pages=len(pages))

        chunks = chunk_pages(pages, settings.CHUNK_SIZE, settings.CHUNK_OVERLAP)
        if not chunks:
            raise PdfProcessingError("No readable text was found in this PDF.")

        vectors = []
        for i in range(0, len(chunks), BATCH):
            batch = [c["text"] for c in chunks[i : i + BATCH]]
            vectors.extend(embed_documents(batch))
            store.update(doc_id, progress=10 + int(80 * min(i + BATCH, len(chunks)) / len(chunks)))

        # Document may have been removed while processing.
        if not store.get(doc_id):
            return
        vectorstore.add_chunks(doc["collection"], doc_id, doc["name"], chunks, vectors)
        store.update(doc_id, status=READY, progress=100, chunks=len(chunks), error=None)
    except (PdfProcessingError, EmbeddingError) as exc:
        _fail(store, doc, str(exc))
    except Exception:
        log.exception("Ingestion failed for %s", doc_id)
        _fail(store, doc, "Something went wrong while processing this PDF. Please try again.")


def _fail(store: DocumentStore, doc: dict, message: str) -> None:
    try:
        vectorstore.delete_document(doc["collection"], doc["id"])
    except Exception:
        pass
    store.update(doc["id"], status=FAILED, error=message)
