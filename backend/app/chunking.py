"""Page-aware recursive text chunking with overlap (FR-04)."""
import re
from typing import Callable, List, Optional, Tuple

_SEPARATORS = ["\n\n", "\n", ". ", " "]


def _split_keep(text: str, sep: str) -> List[str]:
    parts = text.split(sep)
    pieces = [p + sep for p in parts[:-1]] + [parts[-1]]
    return [p for p in pieces if p]


def _recursive_split(text: str, size: int, seps: List[str]) -> List[str]:
    if len(text) <= size:
        return [text]
    for i, sep in enumerate(seps):
        if sep in text:
            out: List[str] = []
            for piece in _split_keep(text, sep):
                if len(piece) <= size:
                    out.append(piece)
                else:
                    out.extend(_recursive_split(piece, size, seps[i + 1 :]))
            return out
    # No separator left: hard split.
    return [text[i : i + size] for i in range(0, len(text), size)]


def split_text(text: str, size: int, overlap: int) -> List[str]:
    """Split text into chunks of at most `size` characters with ~`overlap` overlap."""
    if size <= 0:
        raise ValueError("chunk size must be positive")
    overlap = max(0, min(overlap, size // 2))
    text = re.sub(r"[ \t]+", " ", text.replace("\r", "")).strip()
    if not text:
        return []

    pieces = _recursive_split(text, size, _SEPARATORS)
    chunks: List[str] = []
    cur: List[str] = []
    cur_len = 0
    for piece in pieces:
        if cur and cur_len + len(piece) > size:
            chunk = "".join(cur).strip()
            if chunk:
                chunks.append(chunk)
            while cur and (cur_len > overlap or cur_len + len(piece) > size):
                cur_len -= len(cur.pop(0))
        cur.append(piece)
        cur_len += len(piece)
    if cur:
        chunk = "".join(cur).strip()
        if chunk:
            chunks.append(chunk)
    return chunks


def chunk_pages(
    pages: List[Tuple[int, str]],
    size: int,
    overlap: int,
    on_page_chunked: Optional[Callable[[int, int], None]] = None,
) -> List[dict]:
    """Chunk each page separately so every chunk has an exact page number."""
    result: List[dict] = []
    for completed_pages, (page_number, text) in enumerate(pages, start=1):
        for piece in split_text(text, size, overlap):
            result.append(
                {"text": piece, "page": page_number, "chunk_index": len(result)}
            )
        if on_page_chunked is not None:
            on_page_chunked(completed_pages, len(pages))
    return result
