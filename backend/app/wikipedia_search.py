"""On-demand search for English Wikipedia articles through the MediaWiki API."""
import json
import logging
from html.parser import HTMLParser
from typing import TYPE_CHECKING, Any
from urllib.parse import quote

import httpx
from langchain_core.tools import tool
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .web_search import is_valid_http_url

if TYPE_CHECKING:
    from langchain_core.tools import BaseTool

log = logging.getLogger("rag.agent.wikipedia_search")

WIKIPEDIA_API_URL = "https://en.wikipedia.org/w/api.php"
WIKIPEDIA_ARTICLE_URL = "https://en.wikipedia.org/wiki/"
REQUEST_TIMEOUT_SECONDS = 10
MAX_QUERY_LENGTH = 300
MAX_RESULTS = 3
MAX_SNIPPET_LENGTH = 600


class WikipediaSearchInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(min_length=1, max_length=MAX_QUERY_LENGTH)

    @field_validator("query")
    @classmethod
    def validate_query(cls, value: str) -> str:
        query = value.strip()
        if not query:
            raise ValueError("A Wikipedia search query is required.")
        if len(query.split()) > 75:
            raise ValueError("Wikipedia queries may contain at most 75 words.")
        return query


class _SnippetTextParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def handle_data(self, data: str) -> None:
        self.parts.append(data)


def _plain_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    parser = _SnippetTextParser()
    parser.feed(value)
    return " ".join(" ".join(parser.parts).split())[:MAX_SNIPPET_LENGTH]


def _article_url(title: Any) -> str | None:
    if not isinstance(title, str):
        return None
    normalized_title = title.strip().replace(" ", "_")
    if not normalized_title or len(normalized_title) > 300:
        return None
    url = WIKIPEDIA_ARTICLE_URL + quote(normalized_title, safe="_()")
    return url if is_valid_http_url(url) else None


def parse_wikipedia_response(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict) or "error" in payload:
        raise ValueError("Wikipedia returned an invalid search response.")

    query = payload.get("query")
    if not isinstance(query, dict) or not isinstance(query.get("search"), list):
        raise ValueError("Wikipedia returned an invalid search response.")

    results = []
    seen_urls = set()
    for item in query["search"]:
        if not isinstance(item, dict):
            continue
        title = item.get("title")
        url = _article_url(title)
        snippet = _plain_text(item.get("snippet"))
        if not url or not snippet or url in seen_urls:
            continue
        seen_urls.add(url)
        results.append({
            "title": title.strip()[:300],
            "url": url,
            "hostname": "en.wikipedia.org",
            "snippet": snippet,
            "content": snippet,
            "provider": "Wikipedia",
        })
        if len(results) >= MAX_RESULTS:
            break

    message = (
        "No matching Wikipedia articles were found."
        if not results
        else "These are Wikipedia encyclopedia results, not general web-search results."
    )
    return {"status": "ok", "results": results, "message": message}


def _error_result(message: str, code: str) -> str:
    return json.dumps(
        {"status": "error", "code": code, "message": message},
        ensure_ascii=False,
    )


def create_wikipedia_search_tool() -> "BaseTool":
    @tool("wikipedia_search", args_schema=WikipediaSearchInput)
    async def wikipedia_search(query: str) -> str:
        """Search English Wikipedia encyclopedia articles only, not the general web."""
        normalized_query = query.strip()
        if (
            not normalized_query
            or len(normalized_query) > MAX_QUERY_LENGTH
            or len(normalized_query.split()) > 75
        ):
            return _error_result(
                "The Wikipedia search query is invalid or too long.",
                "invalid_query",
            )

        params = {
            "action": "query",
            "list": "search",
            "srsearch": normalized_query,
            "srnamespace": 0,
            "srlimit": MAX_RESULTS,
            "srprop": "snippet",
            "format": "json",
            "formatversion": 2,
            "utf8": 1,
        }
        try:
            async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS) as client:
                response = await client.get(
                    WIKIPEDIA_API_URL,
                    params=params,
                    headers={
                        "Accept": "application/json",
                        "User-Agent": (
                            "DocuMind/1.0 "
                            "(https://github.com/RamadanHante/rag-pdf-chatbot)"
                        ),
                    },
                )
        except httpx.TimeoutException:
            log.warning("Wikipedia search timed out")
            return _error_result(
                "Wikipedia search timed out. Try again later.",
                "timeout",
            )
        except httpx.HTTPError as exc:
            log.warning("Wikipedia search request failed (%s)", type(exc).__name__)
            return _error_result(
                "Wikipedia search could not reach its API. Try again later.",
                "connection_error",
            )

        if response.status_code != 200:
            code = (
                "rate_limited"
                if response.status_code == 429
                else "service_unavailable"
                if response.status_code >= 500
                else "provider_error"
            )
            message = (
                "Wikipedia is rate limiting searches. Wait before trying again."
                if response.status_code == 429
                else "Wikipedia search is temporarily unavailable."
            )
            log.warning("Wikipedia search returned HTTP %s", response.status_code)
            return _error_result(message, code)

        try:
            result = parse_wikipedia_response(response.json())
        except (TypeError, ValueError):
            log.warning("Wikipedia search returned malformed API data")
            return _error_result(
                "Wikipedia returned an invalid search response.",
                "invalid_response",
            )
        return json.dumps(result, ensure_ascii=False)

    return wikipedia_search
