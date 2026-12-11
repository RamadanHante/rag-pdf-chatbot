# Render Memory and Embedding Provider Investigation

## Executive summary

**Confirmed production OOM:** the user-provided Render Events and Logs report repeated events on December 9, 2026: `Instance failed: Ran out of memory (used over 512MB) while running your code.` The user reports recovery/restart events and confirms failures continued after deployment of commit `8ba6a0d`. This confirms the service exceeded its 512 MB limit and restarted; it does not identify which allocation caused the precise peak.

**Likely contributors, not a proven allocation-level root cause:** the Render blueprint selects the Free plan and `EMBEDDING_PROVIDER=local`. The local embedding path uses ChromaDB's ONNX MiniLM model, and ingestion retains extracted pages, all chunks, and all document vectors during processing. Chroma's active index and Python/native runtime add further memory pressure. These code paths are credible contributors; production memory graphs correlated with request/ingestion stages are still needed to attribute the peak.

**Voyage is implemented**, including document and query embedding through its HTTP API. Switching `EMBEDDING_PROVIDER` to `voyage` alone is not safe for existing local documents: the API deliberately rejects chat for a document whose recorded provider does not match the active provider. Existing documents need an explicit, backed-up re-index/migration before they become queryable with Voyage.

No application code, environment variables, indexes, documents, or backup files were changed. This report is the only file changed by this investigation. A separate worktree modification to `backend/.env.example` was observed and left untouched.

## Evidence and limits

- [`render.yaml`](./render.yaml) specifies `plan: free` and sets `EMBEDDING_PROVIDER=local`. It does not configure `VOYAGE_API_KEY`.
- The prior [`FINAL_DEPLOYMENT_REPORT.md`](./FINAL_DEPLOYMENT_REPORT.md) says deployment had not been completed because authentication was required. The Render Events/Logs evidence supplied for this investigation supersedes that earlier deployment snapshot and confirms a service was subsequently running.
- User-provided production evidence: repeated `Instance failed: Ran out of memory (used over 512MB) while running your code.` events occurred on December 9, 2026, including after commit `8ba6a0d`; Render also recorded recovery/restart events. The event text confirms the memory-limit failure. The underlying per-operation memory peak and exact allocating component have not been independently measured here.
- Local `/api/settings` reported `embedding_provider=local`; this is the local machine, not Render.
- A local Windows Uvicorn worker snapshot showed approximately 363.6 MiB private committed bytes and 26.9 MiB working set. Private committed bytes are not the same as resident memory, this measurement is not from Render, and it cannot be attributed specifically to the embedding model.
- The local sample contained two PDFs (480,226 bytes total) and a Chroma directory of 770,212 bytes. This is too small to model a Render production workload.
- The local ONNX cache contained the compressed model archive (83,178,821 bytes) and extracted `model.onnx` (90,387,606 bytes), 174,510,889 bytes across the inspected cache. This is **disk size**, not model RAM usage.
- The inspected local package versions were ChromaDB 1.5.9, ONNX Runtime 1.32.0, pypdf 7.3.1, and NumPy 2.5.5. [`backend/requirements.txt`](./backend/requirements.txt) specifies lower bounds rather than a lockfile, so a Render build may resolve different versions.

The user supplied the production event evidence; dashboard screenshots/log exports were not independently accessible in this workspace. The local process and disk measurements below are supporting context only, not Render measurements.

### Evidence classification

- **Confirmed:** Render reported repeated usage above 512 MB and recovery/restart events; the user reports this continued after deployment of `8ba6a0d`.
- **Likely contributors:** local ONNX inference/session allocations, whole-document PDF/chunk/vector retention, active Chroma index memory, and overlap between one ingestion and one chat embedding. These are evidenced code paths, not measured allocations from the Render event.
- **Still unknown:** which request or phase caused each peak, how much memory each component used, whether peaks were driven by a particular PDF/vector count or cold model initialization, and whether multiple contributors combined to cross the limit.

## Current embedding architecture

### Provider selection and lifecycle

- [`backend/app/config.py`](./backend/app/config.py) reads `EMBEDDING_PROVIDER` once at module import; the default is `local`. It also reads `VOYAGE_API_KEY` and `VOYAGE_MODEL` (default `voyage-3.5`).
- [`backend/app/embeddings.py`](./backend/app/embeddings.py):
  - `collection_name()` selects `docs_local_minilm` for local embeddings and a sanitized `docs_voyage_<model>` name for Voyage.
  - `_LocalEmbedder._get()` lazily constructs and then retains a `DefaultEmbeddingFunction` wrapper. `embed_documents()` and `embed_query()` call this local embedder.
  - `_VoyageEmbedder.embed()` checks for `VOYAGE_API_KEY`, sends batches of up to 64 texts to `https://api.voyageai.com/v1/embeddings`, supplies the configured model and `input_type`, and orders returned vectors by response index.
  - The Voyage path handles HTTP/network errors as `EmbeddingError`, but has no automatic retry policy. This is an operational limitation, not missing document/query embedding functionality.
  - `_embedder` is selected once at import. Changing environment settings requires a process restart/redeploy.

### Why ONNX downloads and when its memory is used

The app's own `_LocalEmbedder` explicitly uses ChromaDB's `DefaultEmbeddingFunction`. Inspection of the installed ChromaDB implementation confirmed that the default delegates to `ONNXMiniLM_L6_V2`. Its model archive is downloaded to `~/.cache/chroma/onnx_models/all-MiniLM-L6-v2` on first actual use, then extracted and loaded into an ONNX Runtime `InferenceSession`.

Chroma's download occurs when the embedding function is called, not simply because `PersistentClient` is constructed. The application creates the Chroma persistent client in [`backend/app/vectorstore.py`](./backend/app/vectorstore.py), then passes explicitly generated embeddings to `collection.add()` and `query_embeddings` to `collection.query()`. It does not attach a Chroma collection embedding function there.

The app retains the lightweight `DefaultEmbeddingFunction` wrapper in `_LocalEmbedder`. In the installed ChromaDB version, that wrapper constructs a new `ONNXMiniLM_L6_V2()` instance in each `__call__`; the ONNX session is a cached property on that instance, not on the retained wrapper. Therefore the application does **not** explicitly retain one ONNX session for its whole lifetime. A session is created for embedding calls and may be released when its instance is collected, though native allocator/runtime retention can keep memory reserved. The code does not explicitly control session teardown or ONNX thread pools.

## Voyage status and vector compatibility

Voyage is a real implementation, not just configuration scaffolding: document batches during ingestion and single-question query embeddings use the same provider abstraction. A missing key makes embedding fail with an explicit error. The frontend/backend still require the key to remain server-side.

Provider/model association in the current data:

- Each document registry entry stores `embedding_provider` and its Chroma `collection` name (`backend/app/storage.py`, `DocumentStore.create()`).
- The Voyage model is encoded in the collection name, not stored in a separate `embedding_model` field. Local uses the fixed collection name `docs_local_minilm`.
- [`backend/app/routes.py`](./backend/app/routes.py) rejects chat when a document's stored provider differs from the active provider. Thus after a local-to-Voyage switch, old local documents remain listed and their PDFs, vectors, IDs, sessions, and histories are not automatically deleted, but chat returns HTTP 409 until those documents are migrated.
- Chroma collections are separate by provider/model name, so local and Voyage vectors can physically coexist in separate collections. The current service selects only one embedding provider globally and does not provide per-document provider dispatch; consequently it cannot chat across a mixed-provider document set.
- The chat route checks the provider but does not check the active Voyage model against the model encoded in the stored collection name. Changing `VOYAGE_MODEL` while remaining on Voyage could query an old collection with vectors from a different model; equal vector dimensions would not ensure semantic compatibility, and unequal dimensions can cause query failures.

### Re-index and data-loss implications

A provider change does not convert existing vectors. The current code has no in-place re-index/migration operation. Each existing local PDF must be embedded with Voyage before it can be queried by a Voyage-configured service.

Do not delete/re-upload as a migration shortcut. Uploading creates a new document ID; replacing/deleting the old document removes its associated chat sessions. That can invalidate frontend document-to-session mappings and remove stored conversation history. A designed re-index that preserves the document ID, filename, PDF, and history can preserve chat associations and citation references, but it must update the vector collection/provider metadata only after the new vectors are complete and verified.

Also, `render.yaml` declares a Free service without a persistent disk. [`FINAL_DEPLOYMENT_REPORT.md`](./FINAL_DEPLOYMENT_REPORT.md) documents that PDFs, Chroma data, and JSON registry/history may be lost on redeploy/restart. Back up the entire `DATA_DIR` before any provider change or deployment; an embedding migration does not solve ephemeral-storage data loss.

## Likely memory contributors (production attribution pending)

1. **Local ONNX Runtime and model session.** The local model is downloaded and loaded for document/query embedding. Session construction, tokenizer, inference activations, and runtime/thread-pool allocations contribute to peak process memory. Exact Render RSS was not available.
2. **Ingestion keeps document-wide data in memory.** [`backend/app/pdf_processing.py`](./backend/app/pdf_processing.py) extracts text for every page into a list. [`backend/app/chunking.py`](./backend/app/chunking.py) builds a complete chunk list. [`backend/app/ingestion.py`](./backend/app/ingestion.py) embeds chunks in batches of 64, but accumulates all vectors in `vectors` before calling Chroma. The batch bounds one embedding call, not the total chunks/vectors retained. Upload size is capped at 25 MB by default, but there is no corresponding page-count, extracted-text, or chunk-count ceiling.
3. **Chroma index and Python data.** [`backend/app/vectorstore.py`](./backend/app/vectorstore.py) uses a process-global `PersistentClient` and HNSW cosine collections. Persistence is on disk; it does not mean the active vector index and query results have zero RAM cost. Memory use grows with collection/index size.
4. **Overlap between chat and ingestion.** Reliability fixes serialize ingestion (`_ingestion_lock`) and serialize RAG chat operations (`rag._lock`), but these are separate locks. One chat/query embedding can overlap one ingestion embedding. The local embedder's lock guards wrapper creation, not the full `embed()` call, so two separate ONNX sessions may be created in that overlap.
5. **Upload and extraction transient data.** The API accepts files up to 25 MB and copies them in 1 MiB reads to disk; PDF parsing and chunking then create additional in-memory representations. A small PDF can still expand to a large amount of text/chunks.
6. **Other runtime/dependency memory.** Python, FastAPI, Chroma/HNSW, ONNX Runtime, NumPy, tokenizer/native libraries, and their allocators all contribute. The unpinned Python dependency ranges can also change the memory profile on later Render builds. Gemini/Claude answer generation is remote; this code does not load an LLM model into local RAM.

The current reliability changes serialize multiple ingestions in one process, reducing concurrent ingestion spikes. They do not stream a single large PDF/vector set or prevent ingestion from overlapping a chat embedding.

## Is switching to Voyage a safe solution?

**It is a plausible way to reduce local inference-model memory, but it is not a safe environment-only switch for the existing corpus and does not prove that the Render OOM will stop.**

Potential benefits:

- Avoids downloading and creating the local ONNX MiniLM inference session in this app.
- Moves embedding computation to Voyage; only request/response data and vectors remain in the application process.

Costs and residual memory:

- Each upload batch and every chat query now requires network access and a valid Voyage API key; transient provider errors can fail ingestion/chat. Current Voyage calls have a 60-second timeout and no retry.
- PDF chunks and returned vector lists are still retained during ingestion, and Chroma still stores/indexes vectors locally.
- Model vector dimensions and Chroma index size depend on the chosen Voyage model. Do not assume remote inference eliminates vector-index memory; benchmark the actual corpus/model.
- Document text and user queries are sent to the external embedding provider. Confirm data-handling/privacy requirements and account quotas/pricing before use.
- Render Free storage remains ephemeral regardless of embedding provider.

## Recommended implementation sequence (approval required)

**Use staged parallel indexing, not a provider environment toggle.** Build a separate Voyage collection while retaining the current local collection. The current application selects one embedder globally and its chat route rejects documents whose stored provider differs from the active provider; safe per-document cutover therefore requires implementation work first. Migration is not to be run until approved.

1. **Correlate the confirmed incidents.** Record the Render service ID, event timestamps, deployed commit/build, memory graph, restart reason, and whether the peak followed startup, a PDF upload, ingestion, or a chat request. Compare the events before/after `8ba6a0d`; reliability changes do not eliminate ONNX, whole-document vectors, or all possible overlap.
2. **Establish durable recovery before migration.** Export and verify a restorable backup outside the Free instance of every PDF, `documents.json`, `chat_history.json`, and the complete Chroma data directory. Record document IDs, file hashes, collection names, providers, and counts. Keep secrets out of the backup and do not rely on Render's ephemeral filesystem. If a complete restore cannot be demonstrated, stop here.
3. **Add migration metadata and resumable state in a later approved implementation.** Record provider, exact embedding model/version, collection, and migration state per document. Add a migration journal with states such as `pending`, `building`, `verified`, `cutover`, and `failed`, plus vector/chunk counts. Keep chat history and original document records unchanged during build.
4. **Add compatibility-aware provider dispatch before mixed operation.** Select the query embedder from the document's recorded provider and exact model, not one global setting. Reject a query if its provider/model does not match the document's indexed collection. Keep a document on its existing local provider while its Voyage state is incomplete. Decide explicitly which provider new uploads use during migration.
5. **Build a staging copy and test credentials safely.** Use representative copies of the production corpus and an isolated Chroma directory. Supply `VOYAGE_API_KEY` only through a secret manager/Render environment for the staging service or a protected migration runtime. Never put it in source, `render.yaml`, frontend code, command history, reports, or logs. Confirm Voyage model availability, quotas/cost, and approval to send extracted document text and questions to Voyage.
6. **Create Voyage vectors in a separate collection.** Use the exact Voyage model in the collection identity and deterministic vector IDs derived from the existing `document_id` and `chunk_index`. Preserve page/source metadata. Do not overwrite or delete `docs_local_minilm`. Use bounded chunk batches and an idempotent write strategy so retrying does not duplicate vectors.
7. **Make failure and interruption recoverable.** Persist progress and target counts after bounded batches. On failure, mark only the migration target as failed and keep the original local collection, PDFs, document ID, registry pointer, and chats queryable. On restart, resume verified batches or remove only that document's partial vectors from the Voyage target collection before rebuilding it. Never run two independent Chroma writers against the same live `DATA_DIR`; coordinate through one process/lock or use an isolated copy and an offline, cleanly stopped transfer.
8. **Verify each target document before cutover.** Require the expected chunk/vector counts, matching document IDs/pages/source metadata, valid dimensions, successful sample retrievals, and representative answer/citation/follow-up checks. Confirm the pre-migration chat history still loads and citations still refer to the unchanged document ID.
9. **Cut over only verified documents.** Atomically update that document's provider/model/collection pointer after validation. Keep its local collection and backup intact during a rollback window. A mixed local/Voyage set is safe only after provider dispatch and validation guards are implemented; the current global-provider behavior cannot serve it correctly.
10. **Measure the RAM change under comparable production load.** Compare Render peak memory before/after with the same corpus and equivalent upload/query workload, including cold start, large-file ingestion, concurrent upload/chat, idle retention, and restart/recovery behavior. Record the deployment commit and provider/model. Require sustained peak headroom below the 512 MB cap (recommend at least 20% headroom) and no recovery/restart events; Voyage may lower inference memory but does not remove Chroma or document-processing memory.
11. **Retain rollback, then consider cleanup separately.** If the target fails checks or memory remains unsafe, point the document back to its retained local collection and keep the original data. Delete local vectors only after all documents pass, a tested backup/restore exists, a rollback window has elapsed, and cleanup is separately approved. Never delete or overwrite the local index as part of the initial migration.

If staging shows that even Voyage re-indexing can exceed the Free limit, do not run it on the production Free web process. First evaluate a migration environment with sufficient memory or a supported service plan, and separately address persistent storage. Local-only alternatives should be benchmarked on a copy: reuse one ONNX session with bounded concurrency, stream page/chunk/vector batches instead of retaining a whole document's vectors, set defensible page/text/chunk limits, keep one backend worker, and pin resolved dependencies. Session reuse may reduce repeated initialization but can increase steady memory, so measure before choosing it.

## Conclusion

Render's repeated 512 MB OOM and recovery/restart events are confirmed by the user-provided production Events/Logs, including after deployment of `8ba6a0d`. The precise allocation responsible for each memory peak remains unknown. The local ONNX, document-wide ingestion allocations, Chroma index, and overlapping chat/ingestion work are likely contributors supported by source inspection. Voyage is implemented and may lower local inference memory, but it does not eliminate index or ingestion memory and is not a safe one-variable switch for existing local vectors. Preserve the local indexes and complete backups while building and validating a separate Voyage index; perform any per-document cutover only after an approved migration implementation and measured verification.
