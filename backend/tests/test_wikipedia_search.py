"""Tests for the on-demand Wikipedia Search tool."""
import asyncio
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.config import settings
from app.wikipedia_search import (
    MAX_QUERY_LENGTH,
    MAX_RESULTS,
    REQUEST_TIMEOUT_SECONDS,
    WIKIPEDIA_API_URL,
    WikipediaSearchInput,
    create_wikipedia_search_tool,
    parse_wikipedia_response,
)


class FakeResponse:
    def __init__(self, status_code=200, payload=None):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class FakeAsyncClient:
    def __init__(self, response=None, error=None, **kwargs):
        self.response = response
        self.error = error
        self.timeout = kwargs.get("timeout")
        self.request = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False

    async def get(self, url, **kwargs):
        self.request = (url, kwargs)
        if self.error:
            raise self.error
        return self.response


def _api_payload():
    return {
        "query": {
            "search": [
                {
                    "pageid": 123,
                    "title": "FastAPI",
                    "snippet": (
                        "<span class=\"searchmatch\">FastAPI</span> is a "
                        "modern, fast web framework."
                    ),
                },
                {
                    "pageid": 456,
                    "title": "Python (programming language)",
                    "snippet": "Python is a high-level programming language.",
                },
            ]
        }
    }


class WikipediaResponseParsingTests(unittest.TestCase):
    def test_extracts_article_metadata_and_safe_canonical_urls(self):
        result = parse_wikipedia_response(_api_payload())

        self.assertEqual(result["status"], "ok")
        self.assertIn("not general web-search results", result["message"])
        self.assertEqual(len(result["results"]), 2)
        first = result["results"][0]
        self.assertEqual(first["title"], "FastAPI")
        self.assertEqual(first["url"], "https://en.wikipedia.org/wiki/FastAPI")
        self.assertEqual(first["hostname"], "en.wikipedia.org")
        self.assertEqual(
            first["snippet"],
            "FastAPI is a modern, fast web framework.",
        )
        self.assertEqual(first["content"], first["snippet"])
        self.assertEqual(first["provider"], "Wikipedia")
        self.assertEqual(
            result["results"][1]["url"],
            "https://en.wikipedia.org/wiki/Python_(programming_language)",
        )

    def test_empty_results_are_a_successful_empty_search(self):
        result = parse_wikipedia_response({"query": {"search": []}})

        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["results"], [])
        self.assertIn("No matching Wikipedia", result["message"])

    def test_missing_titles_and_provider_urls_cannot_create_external_sources(self):
        result = parse_wikipedia_response({
            "query": {
                "search": [
                    {"snippet": "No title means no article URL."},
                    {
                        "title": "FastAPI",
                        "url": "https://attacker.example/",
                        "snippet": "The untrusted provider URL is ignored.",
                    },
                ]
            }
        })

        self.assertEqual(len(result["results"]), 1)
        self.assertEqual(
            result["results"][0]["url"],
            "https://en.wikipedia.org/wiki/FastAPI",
        )

    def test_malformed_api_shapes_are_rejected(self):
        with self.assertRaises(ValueError):
            parse_wikipedia_response({"unexpected": "shape"})
        with self.assertRaises(ValueError):
            parse_wikipedia_response({"error": {"code": "badvalue"}})

    def test_query_validation_is_bounded(self):
        self.assertEqual(
            WikipediaSearchInput(query="  FastAPI  ").query,
            "FastAPI",
        )
        with self.assertRaises(ValidationError):
            WikipediaSearchInput(query=" " * 2)
        with self.assertRaises(ValidationError):
            WikipediaSearchInput(query="x" * (MAX_QUERY_LENGTH + 1))


class WikipediaSearchToolTests(unittest.TestCase):
    def setUp(self):
        self.tool = create_wikipedia_search_tool()

    def _invoke(self, query="FastAPI"):
        return asyncio.run(self.tool.ainvoke({"query": query}))

    def test_search_uses_bounded_official_api_without_brave_key(self):
        client = FakeAsyncClient(response=FakeResponse(200, _api_payload()))
        with (
            patch.object(settings, "BRAVE_SEARCH_API_KEY", ""),
            patch(
                "app.wikipedia_search.httpx.AsyncClient",
                return_value=client,
            ) as factory,
        ):
            result = json.loads(self._invoke())

        factory.assert_called_once_with(timeout=REQUEST_TIMEOUT_SECONDS)
        url, request = client.request
        self.assertEqual(url, WIKIPEDIA_API_URL)
        self.assertEqual(request["params"]["action"], "query")
        self.assertEqual(request["params"]["list"], "search")
        self.assertEqual(request["params"]["srnamespace"], 0)
        self.assertEqual(request["params"]["srlimit"], MAX_RESULTS)
        self.assertEqual(request["params"]["srsearch"], "FastAPI")
        self.assertIn("DocuMind", request["headers"]["User-Agent"])
        self.assertEqual(result["results"][0]["provider"], "Wikipedia")

    def test_http_errors_timeouts_and_malformed_json_are_safe_results(self):
        for status_code, expected_code in (
            (429, "rate_limited"),
            (503, "service_unavailable"),
            (403, "provider_error"),
        ):
            with self.subTest(status=status_code):
                client = FakeAsyncClient(response=FakeResponse(status_code))
                with patch(
                    "app.wikipedia_search.httpx.AsyncClient",
                    return_value=client,
                ):
                    result = json.loads(self._invoke())
                self.assertEqual(result["status"], "error")
                self.assertEqual(result["code"], expected_code)

        timeout_client = FakeAsyncClient(
            error=httpx.ReadTimeout("private timeout details")
        )
        with patch(
            "app.wikipedia_search.httpx.AsyncClient",
            return_value=timeout_client,
        ):
            timeout_result = json.loads(self._invoke())
        self.assertEqual(timeout_result["code"], "timeout")
        self.assertNotIn("private timeout details", timeout_result["message"])

        invalid_client = FakeAsyncClient(
            response=FakeResponse(200, {"unexpected": "shape"})
        )
        with patch(
            "app.wikipedia_search.httpx.AsyncClient",
            return_value=invalid_client,
        ):
            invalid_result = json.loads(self._invoke())
        self.assertEqual(invalid_result["code"], "invalid_response")

    def test_connection_errors_do_not_leak_transport_details(self):
        client = FakeAsyncClient(
            error=httpx.ConnectError("private connection details")
        )
        with patch(
            "app.wikipedia_search.httpx.AsyncClient",
            return_value=client,
        ):
            result = json.loads(self._invoke())
        self.assertEqual(result["code"], "connection_error")
        self.assertNotIn("private connection details", result["message"])


if __name__ == "__main__":
    unittest.main()
