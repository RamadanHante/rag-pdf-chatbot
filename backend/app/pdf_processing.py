"""PDF text extraction with page information (FR-03)."""
from pathlib import Path
from typing import Callable, List, Optional, Tuple

from pypdf import PdfReader
from pypdf.errors import PyPdfError

from .config import settings


class PdfProcessingError(Exception):
    """Raised with a beginner-friendly message (FR-21, NFR-08)."""


class _ProgressCallbackError(Exception):
    pass


def extract_pages(
    path: Path,
    on_page_processed: Optional[Callable[[int, int], None]] = None,
) -> List[Tuple[int, str]]:
    try:
        reader = PdfReader(str(path))
        if reader.is_encrypted:
            try:
                ok = reader.decrypt("")
            except Exception:
                ok = 0
            if not ok:
                raise PdfProcessingError(
                    "This PDF is password-protected. Remove the password and upload it again."
                )
        pages: List[Tuple[int, str]] = []
        total = len(reader.pages)
        for index, page in enumerate(reader.pages, start=1):
            try:
                text = page.extract_text() or ""
            except Exception:
                text = ""
            pages.append((index, text.strip()))
            if on_page_processed is not None:
                try:
                    on_page_processed(index, total)
                except Exception as exc:
                    raise _ProgressCallbackError(str(exc)) from exc
    except _ProgressCallbackError:
        raise
    except PdfProcessingError:
        raise
    except (PyPdfError, ValueError, OSError, KeyError, TypeError):
        raise PdfProcessingError(
            "This file could not be read as a PDF. It may be damaged."
        )

    if total == 0:
        raise PdfProcessingError("This PDF has no pages.")

    total_chars = sum(len(t) for _, t in pages)
    if total_chars < settings.MIN_CHARS_PER_PAGE * total:
        raise PdfProcessingError(
            "Very little text could be read from this PDF. It looks like a scanned "
            "or image-only document, which is not supported yet. Please upload a "
            "text-based PDF."
        )
    return [(n, t) for n, t in pages if t]
