# DocuMind Agent Controller Foundation

`POST /api/agent` adds a Gemini-only LangChain Agent Mode endpoint. It accepts a
question, an optional selected `document_id`, and up to 20 prior
`user`/`assistant` messages and returns `{ "answer": "..." }`. Client-supplied
system messages and extra fields are rejected. This endpoint does not persist
its history or change `/api/chat`.

The route calls the FastAPI-independent `AgentController`. It lazily reuses a
`ChatGoogleGenerativeAI` model configured from the existing `GEMINI_API_KEY`,
`GEMINI_MODEL`, `LLM_MAX_TOKENS`, and `LLM_TIMEOUT_SECONDS` settings, regardless
of `LLM_PROVIDER`. The controller binds LangChain tools to the model and runs an
asynchronous, bounded tool-calling loop. Registered tools are LangChain
`BaseTool` instances added to `agent_registry`; each tool's name, description,
input schema, and execution function are retained. Invalid arguments, tool
failures, and unknown tool names are returned as safe tool messages. The
production registry contains `rag_search`, which searches only the document
selected for the current request. The tool takes a natural-language `query`;
the document identifier is supplied by the request scope, not by Gemini.
Results include at most three excerpts (1,200 characters each) with document
name, document ID, and page citations. Empty retrieval and retrieval failures
are reported explicitly without exposing internal errors.

Agent Mode supports both general knowledge and document-grounded answers.
Ordinary questions unrelated to the selected PDF should be answered directly
without calling `rag_search`. PDF-specific requests must search first; combined
answers should distinguish information found in the PDF from additional general
context. If the PDF evidence is absent or insufficient, the agent should say so
and must not invent document facts, names, page numbers, or citations.
The controller constructs its own Agent Mode system message and does not call
the normal chat generator or reuse its context-only system prompt. The existing
frontend currently sends chat requests to `/api/chat`; Agent Mode requests must
be sent to `/api/agent`.

The React chat view now provides a Normal Chat / Agent Mode selector, with
Normal Chat selected by default. Normal Chat retains its existing `/api/chat`
payload and persisted per-document sessions. Agent Mode sends `question`,
up to 20 prior user/assistant messages, and the selected ready document ID when
available to `/api/agent`. Agent conversations are kept in frontend memory,
separately for general questions and each selected document; they are not
restored after a browser refresh because the Agent API has no persistent memory.
Agent Mode remains usable for general questions when no ready document is
selected.

The tool reuses `rag.retrieve_chunks_for_document()` and therefore the existing
query embedding and document-filtered vector-store search. Its request-local
document scope is isolated with a `ContextVar`; a shared chat lock and a fresh
document readiness check coordinate searches with document deletion. The API
uses the same ready-document and embedding-provider checks as `/api/chat`.
This project has no authentication or per-user ownership model, so selection
does not establish user-level authorization; access remains consistent with
the existing document and `/api/chat` model.

`create_agent` was not selected because the controller uses the supported
`ChatGoogleGenerativeAI.bind_tools` and LangChain Core tool interfaces. The
only added package is `langchain-google-genai` (4.6.0; tested with LangChain
Core 1.9.3); the full `langchain` and LangGraph packages are not declared
dependencies. Automated tests use a local fake chat model, controlled
retrieval results, and test-only tools; they do not call Gemini or require an
API key. Grounding-policy tests cover direct general answers, PDF tool calls,
combined answers, and honest handling of empty PDF evidence.
