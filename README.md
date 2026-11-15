# RAG PDF Chatbot (SRS v1.1 MVP)

Upload a text-based PDF, ask questions, get answers from Claude grounded in the document, with page references.

- **Frontend:** React + Vite, Classic Sidebar layout (Chat / Documents / Settings / About)
- **Backend:** Python FastAPI
- **Vector store:** ChromaDB (persistent, on disk)
- **Answers:** Anthropic Claude (key stays on the server)
- **Embeddings:** local model by default (free, no key); Voyage AI optional

## 1. Backend

Requires Python 3.10+.

```bash
cd backend
python -m venv .venv
# Windows:  .venv\Scripts\activate        Mac/Linux:  source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env        # Windows: copy .env.example .env
# edit .env and set ANTHROPIC_API_KEY=...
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

## Using it

1. Upload a PDF (Chat or Documents screen). Wait for **Ready**.
2. Ask a question. Sources (document + page) appear under each answer.
3. Switch, replace or remove documents on the Documents screen. Removing deletes the PDF and its indexed chunks.

## Configuration (`backend/.env`)

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Your Anthropic API key (required) |
| `CLAUDE_MODEL` | Claude model ID, changeable without touching code |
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
  rag.py           retrieval + sessions     llm.py   Claude integration
  storage.py       document registry (JSON)  config.py  env settings
backend/tests/     unit tests (python -m unittest discover -s tests)
frontend/src/      App.jsx, api.js, pages/, components/
```

## Not in MVP

Login/multi-user, OCR for scanned PDFs, non-PDF files, persistent chat history.
