import logging
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from . import account_routes, guest_sessions, routes
from .config import BACKEND_DIR, settings

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

app = FastAPI(title="RAG PDF Chatbot", version="1.0.0")
if "*" in settings.CORS_ORIGINS:
    raise RuntimeError(
        "CORS_ORIGINS must contain explicit origins when credentialed requests are enabled."
    )
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
    allow_credentials=True,
)

routes.init_store()
app.include_router(routes.router)
app.include_router(guest_sessions.router)
app.include_router(account_routes.router)


@app.exception_handler(Exception)
async def unhandled(request: Request, exc: Exception):
    # Never leak stack traces or secrets to the client (SRS 12.1).
    logging.getLogger("rag").exception("Unhandled error")
    return JSONResponse({"detail": "An unexpected error occurred. Please try again."}, status_code=500)


# Optional: serve the built React app (run `npm run build` in /frontend) from the same server.
_dist = (BACKEND_DIR.parent / "frontend" / "dist")
if Path(_dist).exists():
    app.mount("/", StaticFiles(directory=str(_dist), html=True), name="frontend")
