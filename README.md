# RAG PDF Chatbot (SRS v1.1 MVP)

Upload a text-based PDF, ask questions, and get answers grounded in its contents with page references.

- **Frontend:** React + Vite, Classic Sidebar layout (Chat / Quiz / Documents / Settings / About)
- **Backend:** Python FastAPI
- **Vector store:** ChromaDB (persistent, on disk)
- **Answers:** Google Gemini by default; Anthropic Claude is also supported (keys stay on the server)
- **Embeddings:** local model by default (free, no key); Voyage AI optional

## 1. Backend

Requires Python 3.10+.

```bash
cd backend
python -m venv .venv
# PowerShell: .\.venv\Scripts\Activate.ps1
# cmd.exe:    .venv\Scripts\activate.bat
# macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
# PowerShell: Copy-Item .env.example .env
# macOS/Linux: cp .env.example .env
# Edit .env and set GEMINI_API_KEY=...
uvicorn app.main:app --reload --port 8000
```

The first upload downloads a small (~80 MB) embedding model, so it needs internet once.

## 2. Frontend (new terminal)

Requires Node 18+.

```bash
cd frontend
npm install
npm run dev
```

Open http://localhost:5173

## Chat history and sessions

Chat conversations are stored persistently on the backend in `backend/data/chat_history.json`. Each session is associated with one document ID, and the React frontend stores a `document ID -> session ID` mapping in browser `localStorage`.

- Switching documents does not clear the previous conversation.
- Refreshing restores the active document and loads its saved messages.
- Clearing a conversation deletes its persisted messages and creates a new session for that document.
- Deleting or replacing a document removes its associated sessions and history.
- Session mappings for deleted or unknown documents are treated as stale and replaced safely.
- The backend sends at most the six most recent history messages (three question/answer pairs) to Gemini or Claude for follow-up context.

Chat history stores ordered user messages, assistant messages, and assistant source references. Atomic temporary-file replacement and a server-side lock protect JSON writes. Failed LLM calls do not save partial user/assistant records. Transient Gemini network, timeout, rate-limit, and server errors are retried a bounded number of times; invalid requests and authentication errors are not retried.

### Chat API

- `POST /api/chat` — asks a document-scoped question. Optional `session_id` preserves conversation context; an omitted or unknown session receives a generated session ID. Optional `request_id` makes retries of the same question idempotent.
- `GET /api/chat/session/{session_id}?document_id=...` — retrieves a document-specific conversation.
- `DELETE /api/chat/session/{session_id}` — clears one persisted conversation.
- `DELETE /api/documents/{doc_id}` — deletes document data and all conversations associated with that document.

## Using it

1. Upload a PDF (Chat or Documents screen). Wait for **Ready**.
2. Ask a question. Sources (document + page) appear under each answer.
3. Switch, replace or remove documents on the Documents screen. Removing deletes the PDF and its indexed chunks.

## Quiz library

Open **Quiz** in the sidebar to generate a 1–10 question quiz from a general topic or a ready PDF. Choose single-choice, True/False or multiple-select questions, and select immediate or end-of-quiz feedback. Generated quizzes, answers, feedback, scores and the active quiz are saved in this browser's IndexedDB, so you can return to them after navigating away or refreshing. Quiz history is separate from chat history and can be deleted from the Quiz page.

## Configuration (`backend/.env`)

| Variable | Purpose |
|---|---|
| `LLM_PROVIDER` | `gemini` (default) or `claude` |
| `GEMINI_API_KEY` | Google AI Studio API key when using Gemini |
| `GEMINI_MODEL` | Gemini model ID |
| `ANTHROPIC_API_KEY` | Anthropic API key when using Claude |
| `CLAUDE_MODEL` | Claude model ID |
| `EMBEDDING_PROVIDER` | `local` (default) or `voyage` |
| `VOYAGE_API_KEY` / `VOYAGE_MODEL` | Only if using `voyage` |
| `CHUNK_SIZE`, `CHUNK_OVERLAP`, `TOP_K` | RAG tuning |
| `MAX_UPLOAD_MB` | PDF size limit (default 25) |
| `DATA_DIR` | Where PDFs and the index are stored (default `backend/data`) |

If you change the embedding provider, documents indexed earlier must be removed and re-uploaded (the app tells you).

## Single-server mode (optional)

`npm run build` in `frontend/`, then run only the backend: it serves the built app at http://localhost:8000.

## Project layout

```
backend/app/
  main.py          app setup, CORS, error handler
  routes.py        REST endpoints (SRS 5.2)
  ingestion.py     extract -> chunk -> embed -> store
  pdf_processing.py, chunking.py, embeddings.py, vectorstore.py
  rag.py           retrieval + sessions     llm.py   Gemini/Claude integrations
  storage.py       document registry (JSON)  config.py  env settings
backend/tests/     unit tests (python -m unittest discover -s tests)
frontend/src/      App.jsx, api.js, pages/, components/
```

## Not in MVP

Login/multi-user, OCR for scanned PDFs, and non-PDF files.

## GitHub

Repository: https://github.com/RamadanHante/rag-pdf-chatbot

## Production deployment

The included `render.yaml` describes a single Render web service that builds the Vite frontend, installs the Python dependencies, and serves the built React application together with the FastAPI API.

```text
Build: cd frontend && npm ci && npm run build && cd ../backend && pip install -r requirements.txt
Start: cd backend && uvicorn app.main:app --host 0.0.0.0 --port $PORT
Health: /api/health
```

Configure `GEMINI_API_KEY` in the Render dashboard. `LLM_PROVIDER=gemini` and `EMBEDDING_PROVIDER=local` are suitable defaults. For Claude, set `LLM_PROVIDER=claude` and `ANTHROPIC_API_KEY` instead.

The ordinary Render free filesystem is ephemeral. Uploaded PDFs, ChromaDB vectors, and chat-history JSON may disappear when the service restarts or redeploys. Use a Render disk or external persistent storage before relying on uploaded data in production.

Live Render URL: pending Render account authentication and service deployment.
