# RAG Chatbot Reliability Fixes

## Summary

Gemini retry behavior and several upload/ingestion reliability gaps are fixed. Cross-browser and cross-device chat synchronization is not implemented: it requires a persistent owner identity, and this report recommends an approach for approval before any ownership or authentication changes.

## Issue 1 — Intermittent Gemini errors

### Finding

The Gemini provider made one HTTP request per chat operation. Timeouts and network errors were returned immediately, and HTTP 429/5xx responses were not retried. The broad error message was therefore consistent with an upstream 5xx, but no retained provider logs identify the status behind the reported historical failures.

### Changes

- Added at most three total Gemini attempts with exponential backoff; numeric `Retry-After` values are honored but capped at four seconds.
- Retryable cases are network/timeout failures and HTTP 408, 429, and 5xx responses. Invalid requests, authentication/permission errors, and missing models are not retried.
- Exhausted retries return specific timeout, rate-limit/quota, or HTTP error messages. The manual **Try again** action remains available.
- Added an optional `request_id` to `/api/chat`. Existing requests and response fields remain valid and unchanged. The frontend reuses the same ID on manual retry, and the backend returns an already-persisted answer instead of generating or appending it again.
- Added a per-document-session frontend in-flight guard to prevent duplicate submissions from concurrent UI events.

## Issue 2 — Multiple PDF uploads

### Finding

- The frontend has no `location.reload()` or equivalent automatic page-reset path. Upload transport errors update the upload item; document refresh failures leave the existing document list untouched.
- The upload route wrote directly to the final PDF path before the upload was complete. Ingestion tasks could run concurrently, with no serialization around the local embedding and Chroma write workload.
- Document registry writes used a temporary file, but mutations were not rolled back after write failures. Malformed registry JSON was silently treated as an empty registry, which could make existing documents disappear and allow later writes to overwrite the unreadable registry.
- During this inspection, the local backend answered `/api/health` with `ok` and listed two `ready` documents. No historical process logs or monitoring evidence were available, so the reported past event cannot be attributed to an actual crash, restart, timeout, or OOM.

### Changes

- Uploads now write to a per-document temporary file and atomically move it into place only after the full file is received. Failed/interrupted writes remove the temporary/final file and document record; cleanup failures are logged.
- Document registry writes now flush and sync a unique temporary file before atomic replacement. Create/update/delete operations roll back in-memory state when persistence fails.
- An unreadable or structurally invalid document registry now fails closed instead of silently appearing empty and being overwritten.
- Ingestion is serialized within the backend process. Document deletion shares that lock so ingestion cannot recreate indexed data after deletion.
- Added stage and failure logging. Partial vector cleanup failures are no longer silently ignored. A document reaches `ready` only after its vectors are written and its ready state is persisted.
- Upload XHRs now have an explicit timeout and report interruption, cancellation, and invalid-success-response cases without refreshing the application. The error advises checking the document list before retrying an upload whose response was not confirmed.

## Issue 3 — Cross-browser/device chat

### Existing architecture and cause

The frontend stores the mapping from document ID to chat session ID in browser-local `localStorage` (`chatSessions`). The backend persists document records and chat sessions by session ID, and validates that a session belongs to a document, but it does not associate either record with an authenticated or otherwise persistent owner. A second browser can list a document from the shared backend but has no way to discover the original browser's session ID.

### Recommendation — requires approval before implementation

For dependable multi-device access, use an authenticated account identity and scope document listing, uploads, chat sessions, and all document/session operations to that owner. A securely generated guest recovery code is possible without conventional login, but it is a bearer credential: anyone who obtains it can access the guest owner's data, and recovery is the user's responsibility. It is better suited as an explicit guest mode than as the default for production synchronization.

Migration must be deliberate. Existing documents and sessions have no owner field, so ownership cannot be reliably inferred from stored data. Before enabling owner checks:

1. Back up the current document registry, PDFs, Chroma data, and chat history.
2. Decide who should own existing records (for example, an explicit one-time claim by the current operator); do not expose all existing records to every newly registered account.
3. Add owner identifiers and enforce ownership on every document and session endpoint.
4. Migrate existing records under the approved assignment policy and retain a safe path for current browser mappings to continue restoring their sessions.

No authentication, ownership, or cross-device synchronization changes were made.

## Files changed

- `README.md` — corrected the default LLM provider and documented the Windows setup commands and retry/idempotency behavior.
- `backend/app/llm.py` — bounded Gemini retries and accurate terminal errors.
- `backend/app/routes.py` — atomic upload lifecycle, deletion/ingestion coordination, optional chat request ID.
- `backend/app/ingestion.py` — serialized ingestion and explicit stage/failure logging.
- `backend/app/storage.py` — safer document registry persistence and idempotent request result lookup.
- `backend/app/rag.py` — return stored results for retried chat requests.
- `frontend/src/App.jsx` — chat in-flight guard and stable retry request ID.
- `frontend/src/api.js` — upload timeout/interruption handling and response validation.
- `frontend/src/pages/ChatPage.jsx` — forward the same request ID when using **Try again**.
- `backend/tests/test_core.py` — retry, idempotency, registry, interrupted/multiple upload, and ingestion isolation coverage.

## Verification

- Backend: `python -m unittest discover -s tests -v` — **34 tests passed**.
- Backend: `python -m compileall -q app tests` — **passed**.
- Frontend: `npm run build` — **passed**.
- `git diff --check` — **passed**.
- Gemini tests cover successful recovery from 503, recovery from 429 with capped `Retry-After`, bounded network retries, exhausted 429 handling, and no retry for HTTP 400.
- Upload tests cover three concurrent API uploads, interrupted write rollback, malformed PDF failure, and preserving two successful documents when another fails. An ingestion concurrency test confirms processing is serialized.
- An isolated end-to-end run ingested three real local PDFs sequentially; all three became `ready` and each returned a Chroma retrieval hit. A malformed PDF became `failed` without affecting those three. Test data was isolated from the application's data directory and removed.
- After code reload, the local API remained healthy and still listed the two pre-existing documents as `ready`.

## Remaining limitations

- The original reported upload event cannot be conclusively diagnosed without logs from when it occurred. This work mitigates verified concurrency and persistence hazards but does not claim to prove or fix a historical process crash/OOM.
- No live Gemini provider request was made; retry and response behavior was tested deterministically with mocked provider responses.
- The local ingestion lock is process-local. Running multiple backend worker processes against the same JSON registry/Chroma directory is not made safe by this change.
- Chat remains browser-local in its session discovery and does not synchronize across browsers/devices until an ownership design is approved and implemented.
- The local API was checked after reload, but a full interactive browser test of every upload/chat/theme workflow was not performed.

## Status

The implemented reliability changes pass the listed automated and isolated ingestion checks and are ready for local testing. Cross-device synchronization and definitive attribution of the historical upload incident remain open.

## GitHub publication

- Repository: https://github.com/RamadanHante/rag-pdf-chatbot
- Branch: `main`
- Reliability implementation commit: `8ba6a0d6847651330029e4d33b55328dd7c725a1`
- The remote `origin/main` was verified to match this commit immediately after push.
- Files in the reliability implementation commit:
  - `README.md`
  - `RELIABILITY_FIXES_REPORT.md`
  - `backend/app/ingestion.py`
  - `backend/app/llm.py`
  - `backend/app/rag.py`
  - `backend/app/routes.py`
  - `backend/app/storage.py`
  - `backend/tests/test_core.py`
  - `frontend/src/App.jsx`
  - `frontend/src/api.js`
  - `frontend/src/pages/ChatPage.jsx`
- Final pre-push checks: **34 backend tests passed**, backend compilation passed, frontend production build passed, and `git diff --check` passed.
- Secret review found no credentials in the staged additions. `.env`, `backend/data`, and the backup folder were not included.
- No Guest Mode, Optional Accounts, cross-device ownership, or Render deployment was added.
