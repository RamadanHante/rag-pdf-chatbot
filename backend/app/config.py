"""Server-side configuration. All secrets come from environment variables / .env."""
import os
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent


def _load_dotenv(path: Path) -> None:
    """Tiny .env loader (no extra dependency). Real environment variables win."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        value = value.strip().strip('"').strip("'")
        os.environ.setdefault(key.strip(), value)


_load_dotenv(BACKEND_DIR / ".env")


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def _bool(name: str, default: bool) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    normalized = value.strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    raise ValueError(f"{name} must be a boolean value.")


def _guest_session_cookie_secure() -> bool:
    secure = _bool("GUEST_SESSION_COOKIE_SECURE", True)
    environment = os.environ.get("APP_ENV", "production").strip().lower()
    if not secure and environment != "development":
        raise ValueError(
            "GUEST_SESSION_COOKIE_SECURE=false is allowed only when APP_ENV=development."
        )
    return secure


class Settings:
    # --- Which LLM answers questions: "gemini" (free tier available) or "claude" ---
    LLM_PROVIDER: str = os.environ.get("LLM_PROVIDER", "gemini").lower()

    # --- Gemini (Google AI Studio key) ---
    GEMINI_API_KEY: str = os.environ.get("GEMINI_API_KEY", "")
    GEMINI_MODEL: str = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite")

    # --- Claude (LLM) ---
    ANTHROPIC_API_KEY: str = os.environ.get("ANTHROPIC_API_KEY", "")
    CLAUDE_MODEL: str = os.environ.get("CLAUDE_MODEL", "claude-sonnet-5-5")
    LLM_MAX_TOKENS: int = _int("LLM_MAX_TOKENS", 1024)
    CODE_GENERATION_MAX_TOKENS: int = _int("CODE_GENERATION_MAX_TOKENS", 16384)
    LLM_TIMEOUT_SECONDS: int = _int("LLM_TIMEOUT_SECONDS", 60)

    # --- Optional Agent Mode web search ---
    BRAVE_SEARCH_API_KEY: str = os.environ.get("BRAVE_SEARCH_API_KEY", "")

    # --- Embeddings (independent of the LLM) ---
    # "local"  -> ChromaDB's built-in ONNX MiniLM model (free, no key, downloads once)
    # "voyage" -> Voyage AI API (needs VOYAGE_API_KEY)
    EMBEDDING_PROVIDER: str = os.environ.get("EMBEDDING_PROVIDER", "local").lower()
    VOYAGE_API_KEY: str = os.environ.get("VOYAGE_API_KEY", "")
    VOYAGE_MODEL: str = os.environ.get("VOYAGE_MODEL", "voyage-3.5")

    # --- Supabase token verification (account routes only) ---
    SUPABASE_URL: str = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
    SUPABASE_JWT_ISSUER: str = os.environ.get("SUPABASE_JWT_ISSUER", "").strip()
    SUPABASE_PUBLISHABLE_KEY: str = os.environ.get(
        "SUPABASE_PUBLISHABLE_KEY", ""
    ).strip()

    # --- Guest session cookie ---
    GUEST_SESSION_COOKIE_NAME: str = "documind_guest"
    GUEST_SESSION_COOKIE_PATH: str = "/api"
    GUEST_SESSION_COOKIE_SECURE: bool = _guest_session_cookie_secure()
    GUEST_SESSION_IDLE_SECONDS: int = 30 * 24 * 60 * 60

    # --- RAG tuning ---
    CHUNK_SIZE: int = _int("CHUNK_SIZE", 1000)  # characters
    CHUNK_OVERLAP: int = _int("CHUNK_OVERLAP", 200)
    TOP_K: int = _int("TOP_K", 5)
    MIN_CHARS_PER_PAGE: int = _int("MIN_CHARS_PER_PAGE", 30)  # scanned-PDF detection
    OCR_LANGUAGES: str = os.environ.get("OCR_LANGUAGES", "eng+amh").strip() or "eng+amh"
    OCR_DPI: int = max(120, min(_int("OCR_DPI", 200), 300))
    TESSERACT_CMD: str = os.environ.get("TESSERACT_CMD", "").strip()

    # --- Files / storage ---
    MAX_UPLOAD_MB: int = _int("MAX_UPLOAD_MB", 25)
    DATA_DIR: Path = Path(os.environ.get("DATA_DIR", str(BACKEND_DIR / "data"))).resolve()

    # --- Web ---
    CORS_ORIGINS: list = [
        o.strip()
        for o in os.environ.get(
            "CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
        ).split(",")
        if o.strip()
    ]

    @property
    def pdf_dir(self) -> Path:
        return self.DATA_DIR / "pdfs"

    @property
    def chroma_dir(self) -> Path:
        return self.DATA_DIR / "chroma"

    @property
    def registry_path(self) -> Path:
        return self.DATA_DIR / "documents.json"

    @property
    def chat_history_path(self) -> Path:
        return self.DATA_DIR / "chat_history.json"

    @property
    def guest_session_db_path(self) -> Path:
        return self.DATA_DIR / "guest_sessions.sqlite3"

    @property
    def max_upload_bytes(self) -> int:
        return self.MAX_UPLOAD_MB * 1024 * 1024

    @property
    def llm_configured(self) -> bool:
        key = self.GEMINI_API_KEY if self.LLM_PROVIDER == "gemini" else self.ANTHROPIC_API_KEY
        return bool(key)

    @property
    def llm_model(self) -> str:
        return self.GEMINI_MODEL if self.LLM_PROVIDER == "gemini" else self.CLAUDE_MODEL

    def ensure_dirs(self) -> None:
        self.pdf_dir.mkdir(parents=True, exist_ok=True)
        self.chroma_dir.mkdir(parents=True, exist_ok=True)


settings = Settings()
