# Render Backend Memory Optimization Report

## Summary

Render OOMs above the 512 MB Free-instance limit are confirmed by the user-provided Render Events/Logs, including repeated recovery/restart events on December 9, 2026, after deployment of commit `8ba6a0d`. The precise allocation responsible for those peaks is not identified by the event text.

One simple ingestion optimization was made: embedding vectors are now generated and written to Chroma in bounded batches of 16 instead of collecting every document vector before writing. Extracted page text is also released after chunk creation. These changes reduce avoidable simultaneous live objects during ingestion while preserving document IDs, chunk IDs/order, collections, metadata, provider selection, and existing cleanup behavior.

This is a plausible reduction in ingestion peak memory, **not a measured Render improvement**. No production profiling or deployment was performed. The change is small and safe enough to keep, but it does not guarantee the backend will fit within 512 MB.

## Confirmed OOM evidence and limits

- The user reports Render events with the exact message: `Instance failed: Ran out of memory (used over 512MB) while running your code.`
- The user reports repeated failures and recovery/restart events on December 9, 2026, including after deployment of `8ba6a0d6847651330029e4d33b55328dd7c725a1`.
- This confirms the reported service exceeded its 512 MB limit and restarted. The dashboard evidence was not independently accessed from this workspace.
- The event does not reveal whether PDF extraction, local ONNX inference, Chroma, runtime overhead, overlapping requests, or a combination caused a particular peak. No Render memory graph or production workload was profiled during this task.
- Previously observed local process measurements are not production measurements and are not used to claim a benefit here.

## Files inspected

- [`backend/app/config.py`](./backend/app/config.py) — data paths and embedding/provider settings.
- [`backend/app/pdf_processing.py`](./backend/app/pdf_processing.py) — PDF parsing and page text collection.
- [`backend/app/chunking.py`](./backend/app/chunking.py) — page-aware chunk creation.
- [`backend/app/embeddings.py`](./backend/app/embeddings.py) — local and Voyage embedding implementations.
- [`backend/app/vectorstore.py`](./backend/app/vectorstore.py) — Chroma client lifecycle, writes, and bounded top-k query.
- [`backend/app/ingestion.py`](./backend/app/ingestion.py) — serialized background ingestion and cleanup.
- [`backend/app/routes.py`](./backend/app/routes.py) — streamed PDF upload, background task scheduling, and chat endpoints.
- [`backend/app/rag.py`](./backend/app/rag.py) — query embedding, retrieval, and answer generation.
- [`backend/tests/test_core.py`](./backend/tests/test_core.py) — upload and ingestion regression tests.
- [`render.yaml`](./render.yaml) — current Free plan and default local provider declaration; not modified.

## Memory findings: verified versus hypotheses

### Verified by source

1. `extract_pages()` builds a list containing extracted text for every PDF page before returning.
2. `chunk_pages()` builds a second document-wide list of chunk dictionaries. During chunk creation, the original page-text list remains referenced by ingestion.
3. Before this change, ingestion embedded chunks in batches of 64 but appended every vector to one `vectors` list, then sent the full vector list to Chroma. Thus the embedding API batch size did not bound the lifetime of the accumulated embeddings.
4. Chroma writes are internally broken into groups of 500, but that happens only after ingestion has constructed all document vectors.
5. `vectorstore._get_client()` lazily initializes and reuses a process-global `PersistentClient`; Chroma is not initialized once per route call.
6. Retrieval requests a bounded number of results (`top_k`, default 5, maximum 20) and filters by document ID; application code does not load all collection vectors for a chat query.
7. Upload reads the request body in 1 MiB pieces into a temporary PDF file. Ingestion runs as a FastAPI background task. The ingestion lock serializes document ingestions in this process; RAG chat has a separate lock, so ingestion and chat can overlap.
8. `_fail()` attempts to delete vectors for the affected document. This supports incremental writes: partial vectors from a failed ingestion are cleaned up without deleting other document IDs.
9. Both local and Voyage embedding implementations are preserved. The selected provider is read from existing settings; no provider/configuration change was made.

### Likely contributors, not measured allocations

- ONNX Runtime/local MiniLM inference and its temporary tensors may contribute to upload-time peaks.
- Retaining extracted pages, all chunks, and Chroma/index structures contributes to ingestion memory, especially for PDFs that expand to large amounts of text.
- Retaining all document vectors at once was an avoidable peak contribution; the code change removes that additional accumulation.
- Chat embeddings/retrieval can overlap ingestion because their locks are independent.
- Python, Chroma/HNSW, native libraries, and allocator behavior also contribute.

These are source-based risk explanations, not allocation-level evidence from the Render instance. Voyage or Gemini is not assumed to be the cause.

## Changes made

### [`backend/app/ingestion.py`](./backend/app/ingestion.py)

- Reduced `BATCH` from 64 to 16, limiting each document-embedding call's input and temporary vector result.
- After chunk creation, explicitly release the extracted page list.
- Write each embedded chunk batch to Chroma immediately rather than accumulating all document vectors in memory.
- Release references to the current batch's chunk slice, text list, and vectors before processing the next batch.
- Keep the document `PROCESSING` until all batches finish; mark it `READY` only after successful completion. Existing failure cleanup removes partial vectors for that document.

This retains the same collection, document ID, deterministic chunk IDs, chunk ordering, page/source metadata, provider/model, response API, and stored chat history. No existing documents are re-indexed or touched.

### [`backend/tests/test_core.py`](./backend/tests/test_core.py)

- Added a test verifying embedding and Chroma writes stay within a small configured batch while chunk order and page metadata remain intact.
- Added a test verifying a later-batch embedding failure marks the document failed and invokes document-scoped cleanup for already written vectors.

### [`RENDER_MEMORY_OPTIMIZATION_REPORT.md`](./RENDER_MEMORY_OPTIMIZATION_REPORT.md)

- Added this investigation and result report.

## Why this is safe and its limits

- Each slice uses the existing chunk records and vectorstore API; chunk indices remain assigned by the unchanged chunking function.
- The backend does not expose a document as `READY` until all batches have completed. Chat therefore cannot query the partially indexed document through the normal route.
- If embedding or Chroma writing fails, existing ingestion failure handling attempts to remove that document's partial vectors and records a failed state.
- The change does not alter upload/chat request or response contracts, document/session relationships, PDF files, collection names, citations, or the embedding provider.
- Smaller batches may increase the number of embedding and Chroma calls. This can add some processing overhead; the chosen size is conservative and configurable only by code, not a new environment setting.
- All extracted pages and the full chunk list are still held during ingestion. The page list is released after chunking, but `chunk_pages()` still materializes every chunk. Streaming PDF parsing/chunk generation, controlling concurrency across ingestion and chat, changing Chroma/runtime memory, or using remote embeddings would be larger changes and are not included.
- If the baseline Python/FastAPI/Chroma process plus a single document or index still exceeds 512 MB, this small optimization will not be sufficient. A code test cannot establish production memory headroom.

## Verification

Commands were run from the project directories:

- `python -m unittest discover -s tests -v` from `backend/` — **36 tests passed**.
- `python -m compileall -q app tests` from `backend/` — **passed**.
- `npm run build` from `frontend/` — **passed** (Vite production build). No frontend source was changed.
- Added tests exercise bounded batches, successful document readiness, chunk ordering/page metadata, and cleanup after partial writes.

The first attempts to run tests/build from the repository root used the wrong working directories and failed to locate `tests`/`package.json`; the commands were rerun from `backend/` and `frontend/` respectively and passed. No other test failure remains.

No Render deployment, production workload test, or Render memory measurement was performed. Memory improvement is therefore expected from reduced live vector/batch objects, but not empirically demonstrated.

## Recommendation

**Keep this simple code change.** It removes an unnecessary document-wide vector accumulation and reduces the embedding batch size without requiring migration or data changes. It is low-risk and test-covered.

Do not treat it as confirmation that the OOM is fixed. After separate approval to publish/deploy, compare Render peak memory during equivalent PDF uploads and chat traffic, and monitor for OOM/recovery events. If it still exceeds the limit, use measured evidence before considering streaming the remaining page/chunk data, constraining overlapping work, or a service/storage architecture change.

## Untouched

- Embedding provider/default, Voyage support, environment variables, `.env`, secrets, and Render configuration.
- Production documents, PDFs, Chroma collections, registry, chat history, and citations.
- The separate `rag-pdf-chatbot-backup` project.
- No commit, push, deployment, re-index, backup, or restore was performed.
