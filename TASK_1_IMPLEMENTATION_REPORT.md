# Task 1 Implementation Report

## 1. Initial Project Analysis

The original application used React/Vite on the frontend and FastAPI on the backend. Documents were persisted in a JSON document registry and PDFs/vectors were stored under `backend/data`. Chat sessions were held only in `rag.py` in an in-memory `OrderedDict`, with a maximum of six history messages sent to the LLM. Session IDs were generated in React and messages existed only in React state.

The original implementation had no browser-refresh or backend-restart chat persistence. Switching documents created a new session and did not retain previous document conversations. Sessions were not associated with document IDs, and clearing removed only in-memory state.

Relevant original files included:

- `backend/app/rag.py`: in-memory chat sessions and RAG answer flow.
- `backend/app/routes.py`: chat/document HTTP endpoints.
- `backend/app/storage.py`: JSON document registry.
- `backend/app/config.py`: server and data-directory settings.
- `backend/app/vectorstore.py`: persistent ChromaDB vector storage.
- `frontend/src/App.jsx`: local chat state and active document state.
- `frontend/src/api.js`: frontend API calls.
- `frontend/src/pages/ChatPage.jsx`: chat interface.

## 2. Implementation Details

Implementation is in progress. The persistence design uses the existing JSON/data-directory pattern rather than an external database or dependency.

### Files Added

- `TASK_1_IMPLEMENTATION_REPORT.md`

### Files Modified

- `backend/app/config.py`: added the chat-history JSON path.
- `backend/app/storage.py`: added a locked, atomic `ChatStore`.
- `backend/app/rag.py`: added persisted session resolution, history, pair storage, document cleanup, and a shared operation lock.
- `backend/app/routes.py`: initialized chat persistence, added history retrieval, and synchronized document/session deletion and clearing.
- `frontend/src/api.js`: added session-history retrieval.
- `frontend/src/App.jsx`: added document-specific browser session mappings and history restoration.
- `frontend/src/pages/ChatPage.jsx`: added a saved-history loading state.
- `backend/tests/test_core.py`: added chat persistence tests.
- `README.md`: documented persisted chat history and its API.
- `TASK_1_IMPLEMENTATION_REPORT.md`: recorded implementation and verification.

### Technical Decisions Made

- Chat history is stored in `backend/data/chat_history.json`.
- Writes use a process-wide `RLock`, temporary files, and atomic `os.replace`.
- Session records bind a session ID to exactly one document ID.
- A user question and assistant answer are written together as a complete pair only after answer generation succeeds. Empty retrieval answers are also saved as successful assistant responses.
- A failed LLM call does not save a user/assistant pair.
- The RAG lock serializes answer generation with clearing and document deletion to prevent a deleted or cleared conversation from being recreated afterward.
- The frontend stores `document ID -> session ID` in `localStorage`.

## 3. Testing and Verification

### Implementation verification

Backend tests passed after correcting a Windows-specific temporary-file `fsync` implementation:

```text
Ran 10 tests
OK
```

The backend modules compiled successfully with:

```text
python -m compileall -q app
```

Frontend dependencies were restored with `npm ci`. The first build attempt failed because `node_modules` was absent. After installing from `package-lock.json`, the production build passed:

```text
npm run build
vite v5.4.21
39 modules transformed
dist/assets/index-B5RiIQ0f.css
dist/assets/index-BGGH...js
✓ built
```

The initial test run found `Bad file descriptor` in chat JSON writes because an opened read-only file handle was used for `fsync`. This was corrected to flush and fsync inside a write-only temporary-file context before atomic replacement.

## 7. Final Integration Fixes

### Clear-versus-in-flight-chat race

`ChatStore` now maintains an in-memory set of cleared session IDs. A pair cannot be appended for a cleared or deleted session. Backend clear and document deletion add affected session IDs to this set while holding the same RLock used by chat answer generation. This prevents a chat that completes after clear or deletion from recreating the session.

The frontend clear operation now waits for the backend response, invalidates pending chat/restoration request responses, and creates a fresh session only after successful clearing. Clear failures are shown to the user and are not reported as successful. Switching documents also invalidates pending response updates.

### Missing document safety

`rag.answer_question()` now validates `store.get(doc_id)` and raises `DocumentNotFound`. The HTTP route converts it to the existing 404 response format.

### Malformed history validation

`ChatStore._load()` now accepts only dictionaries with valid session IDs, document IDs, timestamps, message arrays, roles, content, and assistant source structures. Malformed records are skipped independently, while valid records remain loaded.

### Persistence rollback

Append, clear, and document deletion now build replacement state from copies, attempt the atomic save, and restore the previous in-memory state when saving fails. Temporary files are still atomically replaced only after flush and fsync.

### Commands executed

- `cd backend; python -m unittest discover -s tests`
- `cd backend; python -m compileall -q app`
- `cd frontend; npm ci`
- `cd frontend; npm run build`

After the final integration fixes, the verification results were:

- `cd backend; python -m unittest discover -s tests` — 21 tests ran; **21 passed**.
- `cd backend; python -m compileall -q app tests` — **passed**.
- `cd frontend; npm run build` — Vite production build **passed**.
- Backend dependencies were restored with `python -m pip install -r requirements.txt` after the test runner reported `anthropic` missing. This did not change `requirements.txt`.

No browser automation or live Gemini/Anthropic call was executed because this verification environment does not require or provide a guaranteed external API response.

## 4. Data Flow and Session Restoration

The frontend holds a `document ID -> session ID` mapping in `localStorage`. When an active document is selected, the frontend creates or reads that document's session ID and calls `GET /api/chat/session/{session_id}?document_id=...`.

The backend `ChatStore` loads `backend/data/chat_history.json` into memory at startup, validates document ownership, and exposes ordered message history. A successful chat call appends a user/assistant pair plus sources in one JSON write. A failed LLM generation returns an error before pair persistence.

Document switching does not clear the old session. Clearing rotates to a new session ID and removes the old session from persistent storage. Document deletion removes every session associated with the deleted document.

## 5. Remaining Issues

- A live external-provider answer was not verified.
- Browser refresh and document-switch behavior received build-level verification but not automated browser UI execution.
- The JSON chat store is single-process. The process lock is appropriate for this FastAPI server's existing single-server architecture but is not a cross-process database lock.
- `npm ci` reported 2 dependency vulnerabilities, but no dependency upgrade was made because this task did not require dependency replacement.

## 6. Beginner Learning Guide

### Persistent storage

Persistent storage remains after a process stops. The chat store writes session records to `chat_history.json`, unlike the original chat `OrderedDict`, which existed only until the backend restarted.

### Session IDs

A session ID identifies one conversation. The React app generates one per document and stores the mapping in `localStorage`. The backend also binds that ID to a document ID.

### Chat history

Each session contains ordered user and assistant messages. Assistant messages include source document/page information. A pair is appended only after the answer is successfully produced.

### API endpoints

- `POST /api/chat` asks one question.
- `GET /api/chat/session/{session_id}` restores one conversation.
- `DELETE /api/chat/session/{session_id}` clears it.
- `DELETE /api/documents/{doc_id}` deletes document data and associated conversations.

### Frontend/backend communication

React calls FastAPI through `fetch` or `XMLHttpRequest`. The backend validates the document and session, retrieves RAG context, sends previous context to the provider, and returns the answer and sources.

### Document-specific sessions

Document A and Document B use separate session IDs. A session cannot be reused with another document; mismatch attempts are rejected.

### Conversation context

Before an answer is generated, the backend loads a session's messages and keeps only the latest six messages. This preserves the existing three-pair follow-up limit while allowing restored history to be used after refresh or restart.
