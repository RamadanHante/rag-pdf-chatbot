"""PDF text extraction with page-level OCR fallback (FR-03)."""
from io import BytesIO
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

from pypdf import PdfReader
from pypdf.errors import PyPdfError

from .config import settings


class PdfProcessingError(Exception):
    """Raised with a beginner-friendly message (FR-21, NFR-08)."""


class _ProgressCallbackError(Exception):
    pass


def _notify_page_processed(
    callback: Optional[Callable[[int, int], None]], completed: int, total: int
) -> None:
    if callback is not None:
        try:
            callback(completed, total)
        except Exception as exc:
            raise _ProgressCallbackError(str(exc)) from exc


def _ocr_missing_pages(
    path: Path,
    page_indexes: List[int],
    total_pages: int,
    on_page_processed: Optional[Callable[[int, int], None]] = None,
) -> Dict[int, str]:
    """OCR selected pages and report completion in document order."""
    try:
        import fitz
        import pytesseract
        from PIL import Image
    except ImportError as exc:
        raise PdfProcessingError(
            "OCR support is not installed on the server. Please contact the administrator."
        ) from exc

    if settings.TESSERACT_CMD:
        pytesseract.pytesseract.tesseract_cmd = settings.TESSERACT_CMD

    languages = settings.OCR_LANGUAGES
    requested_languages = [item.strip() for item in languages.split("+") if item.strip()]

    try:
        pytesseract.get_tesseract_version()
        available_languages = set(pytesseract.get_languages(config=""))
        missing_languages = [
            language for language in requested_languages if language not in available_languages
        ]
        if missing_languages:
            raise PdfProcessingError(
                "OCR language data is missing for: " + ", ".join(missing_languages)
                + ". Install the English (eng) and Amharic (amh) Tesseract language data."
            )

        results: Dict[int, str] = {}
        scale = settings.OCR_DPI / 72.0
        pages_to_ocr = set(page_indexes)
        with fitz.open(str(path)) as pdf:
            for page_index in range(total_pages):
                if page_index in pages_to_ocr and page_index < len(pdf):
                    page = pdf.load_page(page_index)
                    pixmap = page.get_pixmap(
                        matrix=fitz.Matrix(scale, scale),
                        colorspace=fitz.csRGB,
                        alpha=False,
                    )
                    image = Image.open(BytesIO(pixmap.tobytes("png")))
                    try:
                        recognized = pytesseract.image_to_string(
                            image,
                            lang=languages,
                            config="--psm 3",
                        )
                    finally:
                        image.close()
                    results[page_index] = (recognized or "").strip()
                    del pixmap, page
                _notify_page_processed(on_page_processed, page_index + 1, total_pages)
        return results
    except _ProgressCallbackError:
        raise
    except PdfProcessingError:
        raise
    except pytesseract.pytesseract.TesseractNotFoundError as exc:
        raise PdfProcessingError(
            "Tesseract OCR is not installed or could not be found. Install Tesseract OCR "
            "with the English and Amharic language data, then try again."
        ) from exc
    except pytesseract.TesseractError as exc:
        raise PdfProcessingError(
            "Tesseract could not recognize this PDF. Check that its English and Amharic "
            "language data are installed."
        ) from exc
    except Exception as exc:
        raise PdfProcessingError(
            "This PDF could not be processed for OCR. It may be damaged or contain "
            "unsupported page content."
        ) from exc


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

        total = len(reader.pages)
        if total == 0:
            raise PdfProcessingError("This PDF has no pages.")

        pages: List[Tuple[int, str]] = []
        pages_needing_ocr: List[int] = []
        for index, page in enumerate(reader.pages, start=1):
            try:
                text = (page.extract_text() or "").strip()
            except Exception:
                text = ""
            pages.append((index, text))
            if len(text) < settings.MIN_CHARS_PER_PAGE:
                pages_needing_ocr.append(index - 1)

    except _ProgressCallbackError:
        raise
    except PdfProcessingError:
        raise
    except (PyPdfError, ValueError, OSError, KeyError, TypeError):
        raise PdfProcessingError(
            "This file could not be read as a PDF. It may be damaged."
        )

    ocr_results: Dict[int, str] = {}
    if pages_needing_ocr:
        ocr_results = _ocr_missing_pages(
            path,
            pages_needing_ocr,
            total,
            on_page_processed=on_page_processed,
        )
    else:
        for completed in range(1, total + 1):
            _notify_page_processed(on_page_processed, completed, total)

    completed_pages: List[Tuple[int, str]] = []
    for index, text in pages:
        ocr_text = ocr_results.get(index - 1, "")
        # Prefer OCR only when it recovered more text; this avoids replacing useful
        # selectable text with a poorer OCR result.
        if len(ocr_text) > len(text):
            text = ocr_text
        completed_pages.append((index, text))

    total_chars = sum(len(text) for _, text in completed_pages)
    has_ocr_text = any(text.strip() for text in ocr_results.values())
    if total_chars < settings.MIN_CHARS_PER_PAGE * total and not has_ocr_text:
        raise PdfProcessingError(
            "Very little readable text could be found in this PDF, even after OCR. "
            "Check that the pages are clear and that the document uses English or Amharic."
        )
    return [(number, text) for number, text in completed_pages if text]
