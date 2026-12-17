"""Tests for source-only Gemini code generation."""
import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi import FastAPI
from api_test_helpers import guest_test_client as TestClient
from pydantic import ValidationError

from app import routes
from app.agent_controller import AgentController
from app.config import settings
from app.code_generator import (
    MAX_CODE_INSTRUCTIONS_LENGTH,
    MAX_GENERATED_CODE_LENGTH,
    CodeGenerationError,
    CodeGenerationInput,
    CodeGenerationResponseError,
    CodeGenerationUnavailable,
    create_code_generator_tool,
    generate_code,
    normalize_language,
)


class FakeModel:
    def __init__(self, response=None, error=None):
        self.response = response
        self.error = error
        self.messages = None

    async def ainvoke(self, messages):
        self.messages = messages
        if self.error:
            raise self.error
        return self.response


class CodeGenerationTests(unittest.IsolatedAsyncioTestCase):
    def test_coder_model_has_a_separate_output_limit_from_agent_mode(self):
        agent_model = object()
        coder_model = object()
        factory = Mock(side_effect=[agent_model, coder_model])
        controller = AgentController(model_factory=factory)

        with patch.object(settings, "GEMINI_API_KEY", "test-key"):
            self.assertIs(controller.get_generation_model(), agent_model)
            self.assertIs(
                controller.get_code_generation_model(),
                coder_model,
            )
            self.assertIs(controller.get_generation_model(), agent_model)
            self.assertIs(
                controller.get_code_generation_model(),
                coder_model,
            )

        self.assertEqual(factory.call_count, 2)
        self.assertEqual(
            factory.call_args_list[0].kwargs["max_tokens"],
            settings.LLM_MAX_TOKENS,
        )
        self.assertEqual(
            factory.call_args_list[1].kwargs["max_tokens"],
            settings.CODE_GENERATION_MAX_TOKENS,
        )

    async def test_generates_source_only_for_common_and_custom_languages(self):
        for language, normalized, source in (
            ("html", "HTML", "<main>ok</main>"),
            ("js", "JavaScript", "const answer = 42;"),
            ("python", "Python", "print('ok')"),
            ("C++", "C++", "int main() { return 0; }"),
            ("Rust", "Rust", "fn main() {}"),
            ("Objective-C", "Objective-C", "int main(void) { return 0; }"),
        ):
            with self.subTest(language=language):
                model = FakeModel(
                    SimpleNamespace(content="```" + language + "\n" + source + "\n```")
                )
                code, result_language = await generate_code(
                    "Create a small example", language, lambda: model
                )
                self.assertEqual(code, source)
                self.assertEqual(result_language, normalized)
                self.assertIn(normalized, model.messages[1].content)
                self.assertIn("source code only", model.messages[0].content)

    async def test_model_provider_is_used_once(self):
        model = FakeModel(SimpleNamespace(content="print('ready')"))
        provider_calls = []

        def provide_model():
            provider_calls.append(True)
            return model

        await generate_code("Print ready", "Python", provide_model)
        self.assertEqual(provider_calls, [True])

    async def test_rejects_empty_or_invalid_requests(self):
        model = FakeModel(SimpleNamespace(content="code"))
        with self.assertRaisesRegex(CodeGenerationError, "Describe"):
            await generate_code("  ", "Python", lambda: model)
        with self.assertRaisesRegex(CodeGenerationError, "valid programming language"):
            await generate_code("Do something", "../Python", lambda: model)
        with self.assertRaises(ValidationError):
            CodeGenerationInput(
                instructions="x" * (MAX_CODE_INSTRUCTIONS_LENGTH + 1),
                language="Python",
            )

    async def test_rejects_empty_malformed_and_oversized_model_responses(self):
        for response, error in (
            (SimpleNamespace(content=" \n "), "empty source code"),
            (object(), "invalid response"),
            (
                SimpleNamespace(content="x" * (MAX_GENERATED_CODE_LENGTH + 1)),
                "exceeded the supported size",
            ),
            (SimpleNamespace(content="not source code"), "invalid Python source"),
            (
                SimpleNamespace(content="```python\nprint('incomplete')"),
                "incomplete code fence",
            ),
        ):
            with self.subTest(error=error):
                model = FakeModel(response)
                with self.assertRaisesRegex(CodeGenerationResponseError, error):
                    await generate_code("Write code", "Python", lambda: model)

    async def test_extracts_fenced_files_fragments_and_long_outputs(self):
        examples = (
            (
                "HTML",
                "Here is the complete page:\n```html\n<!doctype html><html><body>"
                "<h1>Calendar</h1></body></html>\n```\nThat is the full file.",
                "<!doctype html><html><body><h1>Calendar</h1></body></html>",
            ),
            ("HTML", "<section><h1>Calculator</h1></section>", "<section><h1>Calculator</h1></section>"),
            ("Python", "Here's the code:\nprint('hello')", "print('hello')"),
            ("Python", "Certainly, here is the revised file:\nprint('ready')", "print('ready')"),
        )
        for language, response, expected in examples:
            with self.subTest(language=language):
                model = FakeModel(SimpleNamespace(content=response))
                code, _ = await generate_code(
                    "Create this source", language, lambda: model
                )
                self.assertEqual(code, expected)

        long_source = "<main>" + ("<p>long but reasonable output</p>" * 900) + "</main>"
        model = FakeModel(SimpleNamespace(content=long_source))
        code, _ = await generate_code(
            "Create a longer HTML page", "HTML", lambda: model
        )
        self.assertEqual(code, long_source)
        self.assertGreater(len(code), 20000)

    async def test_rejects_multiple_fences_and_invalid_html_without_code(self):
        for response, message in (
            ("```python\nprint(1)\n```\n```python\nprint(2)\n```", "multiple code blocks"),
            ("```html\njust prose\n```", "no previewable HTML content"),
            (
                "<!doctype html><html><head><style>body{color:red}</style></head></html>",
                "no previewable HTML content",
            ),
        ):
            with self.subTest(message=message):
                with self.assertRaisesRegex(CodeGenerationResponseError, message):
                    await generate_code(
                        "Generate source",
                        "HTML" if "html" in response else "Python",
                        lambda: FakeModel(SimpleNamespace(content=response)),
                    )

    async def test_rejects_model_output_truncated_at_token_limit(self):
        response = SimpleNamespace(
            content="<html><head><style>body{color:red}</style></head>",
            response_metadata={"finish_reason": "MAX_TOKENS"},
        )
        with self.assertRaisesRegex(CodeGenerationResponseError, "truncated by the model"):
            await generate_code(
                "Create a YouTube-like page with HTML and CSS only.",
                "HTML",
                lambda: FakeModel(response),
            )

    async def test_html_prompt_requests_css_only_single_document_page_navigation(self):
        two_page_source = (
            '<input type="radio" name="navigation" id="home" checked>'
            '<input type="radio" name="navigation" id="about">'
            '<nav><label for="home">Home</label><label for="about">About</label></nav>'
            '<main><section class="home">Home page</section>'
            '<section class="about">About page</section></main>'
            '<style>.about{display:none}#about:checked~main .home{display:none}'
            '#about:checked~main .about{display:block}</style>'
        )
        model = FakeModel(SimpleNamespace(content=two_page_source))
        code, language = await generate_code(
            "Create a two-page web UI using HTML and CSS only.",
            "HTML",
            lambda: model,
        )
        prompt = model.messages[1].content
        self.assertEqual(language, "HTML")
        self.assertEqual(code, two_page_source)
        self.assertIn("do not add JavaScript", prompt)
        self.assertIn("one radio group named navigation", prompt)

    async def test_revision_prompt_contains_existing_source_and_request(self):
        model = FakeModel(SimpleNamespace(content="print('updated')"))
        revised_code, language = await generate_code(
            "Change the greeting",
            "Python",
            lambda: model,
            current_code="print('hello')",
            reference_context='{"results":[{"text":"Greeting is required."}]}',
        )
        prompt = model.messages[1].content
        self.assertEqual(revised_code, "print('updated')")
        self.assertEqual(language, "Python")
        self.assertIn("Change the greeting", prompt)
        self.assertIn("print('hello')", prompt)
        self.assertIn("selected-PDF search results", prompt)
        self.assertIn("complete revised file", prompt)

    async def test_model_errors_are_reported_without_internal_details(self):
        model = FakeModel(error=RuntimeError("private API key detail"))
        with self.assertRaisesRegex(CodeGenerationUnavailable, "temporarily unavailable") as caught:
            await generate_code("Write code", "Python", lambda: model)
        self.assertNotIn("private API key detail", str(caught.exception))

    async def test_rate_limit_has_retryable_safe_error(self):
        model = FakeModel(error=RuntimeError("RESOURCE_EXHAUSTED: private quota details"))
        with self.assertRaisesRegex(CodeGenerationUnavailable, "rate-limited") as caught:
            await generate_code("Write code", "Python", lambda: model)
        self.assertNotIn("private quota details", str(caught.exception))

    async def test_langchain_tool_uses_provider_and_returns_only_code(self):
        model = FakeModel(SimpleNamespace(content="const answer = 42;"))
        tool = create_code_generator_tool(lambda: model)
        result = await tool.ainvoke(
            {"instructions": "Define answer as 42", "language": "JavaScript"}
        )
        self.assertEqual(result, "const answer = 42;")
        self.assertEqual(tool.name, "code_generator")
        self.assertEqual(
            set(tool.args_schema.model_fields),
            {"instructions", "language", "current_code", "reference_context"},
        )
        self.assertEqual(normalize_language("js"), "JavaScript")
        self.assertEqual(normalize_language("cpp"), "C++")


class CodeGenerationRouteTests(unittest.TestCase):
    def test_original_html_requests_return_single_complete_source_files(self):
        examples = (
            (
                "Create a YouTube-like page with HTML and CSS only. Do not add any other code or scripts.",
                "<!doctype html><html><head><style>body{margin:0}</style></head>"
                "<body><header>YouTube</header><main>Video feed</main></body></html>",
            ),
            (
                "Create a two-page web UI using HTML and CSS only.",
                '<input type="radio" name="navigation" id="home" checked>'
                '<input type="radio" name="navigation" id="about">'
                '<nav><label for="home">Home</label><label for="about">About</label></nav>'
                '<main><section class="home">Home page</section>'
                '<section class="about">About page</section></main>'
                '<style>.about{display:none}#about:checked~main .home{display:none}'
                '#about:checked~main .about{display:block}</style>',
            ),
        )
        app = FastAPI()
        app.include_router(routes.router)
        client = TestClient(app)
        for instructions, source in examples:
            with self.subTest(instructions=instructions):
                model = FakeModel(SimpleNamespace(content=source))

                class FakeController:
                    def get_code_generation_model(self):
                        return model

                with patch("app.routes.get_agent_controller", return_value=FakeController()):
                    response = client.post(
                        "/api/code",
                        json={"instructions": instructions, "language": "HTML"},
                    )

                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json(), {"code": source, "language": "HTML"})
                self.assertIn("do not add JavaScript", model.messages[1].content)
                self.assertIn("one radio group named navigation", model.messages[1].content)
                self.assertIn("<style>", response.json()["code"])
                self.assertNotRegex(response.json()["code"], r"<script\b|\son[a-z]+\s*=")

    def test_truncated_html_response_returns_error_instead_of_empty_preview_source(self):
        model = FakeModel(
            SimpleNamespace(
                content="<html><head><style>body{color:red}</style></head>",
                response_metadata={"finish_reason": "MAX_TOKENS"},
            )
        )

        class FakeController:
            def get_code_generation_model(self):
                return model

        app = FastAPI()
        app.include_router(routes.router)
        with patch("app.routes.get_agent_controller", return_value=FakeController()):
            response = TestClient(app).post(
                "/api/code",
                json={
                    "instructions": "Create a two-page web UI using HTML and CSS only.",
                    "language": "HTML",
                },
            )

        self.assertEqual(response.status_code, 502)
        self.assertIn("truncated by the model", response.json()["detail"])

    def test_code_endpoint_returns_generated_code_and_language(self):
        model = FakeModel(SimpleNamespace(content="<h1>Hello</h1>"))

        class FakeController:
            def get_code_generation_model(self):
                return model

        app = FastAPI()
        app.include_router(routes.router)
        with patch("app.routes.get_agent_controller", return_value=FakeController()):
            response = TestClient(app).post(
                "/api/code",
                json={
                    "instructions": "Create a heading",
                    "language": "html",
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            response.json(),
            {"code": "<h1>Hello</h1>", "language": "HTML"},
        )

    def test_code_endpoint_maps_generation_errors_safely(self):
        model = FakeModel(error=RuntimeError("private model details"))

        class FakeController:
            def get_code_generation_model(self):
                return model

        app = FastAPI()
        app.include_router(routes.router)
        with patch("app.routes.get_agent_controller", return_value=FakeController()):
            response = TestClient(app).post(
                "/api/code",
                json={"instructions": "Create code", "language": "Python"},
            )

        self.assertEqual(response.status_code, 503)
        self.assertIn("temporarily unavailable", response.json()["detail"])
        self.assertNotIn("private model details", response.text)

    def test_code_endpoint_distinguishes_invalid_model_source(self):
        model = FakeModel(SimpleNamespace(content="def ("))

        class FakeController:
            def get_code_generation_model(self):
                return model

        app = FastAPI()
        app.include_router(routes.router)
        with patch("app.routes.get_agent_controller", return_value=FakeController()):
            response = TestClient(app).post(
                "/api/code",
                json={"instructions": "Create Python", "language": "Python"},
            )

        self.assertEqual(response.status_code, 502)
        self.assertIn("invalid Python source", response.json()["detail"])

    def test_code_improvement_includes_existing_source_and_returns_a_proposal(self):
        code_tool = SimpleNamespace(
            ainvoke=AsyncMock(return_value="print('updated')")
        )
        app = FastAPI()
        app.include_router(routes.router)
        with patch("app.routes.agent_registry.get", return_value=code_tool):
            response = TestClient(app).post(
                "/api/code/improve",
                json={
                    "instructions": "Change the greeting",
                    "language": "Python",
                    "current_code": "print('hello')",
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"code": "print('updated')", "language": "Python"})
        code_tool.ainvoke.assert_awaited_once_with(
            {
                "instructions": "Change the greeting",
                "language": "Python",
                "current_code": "print('hello')",
                "reference_context": None,
            }
        )

    def test_code_improvement_retrieves_pdf_before_generation(self):
        search_tool = SimpleNamespace(
            ainvoke=AsyncMock(
                return_value='{"results":[{"page":2,"text":"The library opens at 9."}]}'
            )
        )
        code_tool = SimpleNamespace(ainvoke=AsyncMock(return_value="print('9')"))
        app = FastAPI()
        app.include_router(routes.router)
        request = {
            "instructions": "Use the opening time from the PDF",
            "language": "Python",
            "current_code": "print('old')",
            "document_id": "doc-1",
        }
        with (
            patch("app.routes._ready_document"),
            patch(
                "app.routes.agent_registry.get",
                side_effect=lambda name: {
                    "rag_search": search_tool,
                    "code_generator": code_tool,
                }.get(name),
            ),
        ):
            response = TestClient(app).post("/api/code/improve", json=request)

        self.assertEqual(response.status_code, 200, response.text)
        search_tool.ainvoke.assert_awaited_once_with(
            {"query": request["instructions"]}
        )
        code_tool.ainvoke.assert_awaited_once_with(
            {
                "instructions": request["instructions"],
                "language": "Python",
                "current_code": "print('old')",
                "reference_context": (
                    '{"results":[{"page":2,"text":"The library opens at 9."}]}'
                ),
            }
        )

    def test_code_endpoint_validates_payload_and_rejects_extra_fields(self):
        app = FastAPI()
        app.include_router(routes.router)
        client = TestClient(app)
        self.assertEqual(
            client.post("/api/code", json={"instructions": "", "language": "Python"}).status_code,
            422,
        )
        self.assertEqual(
            client.post(
                "/api/code",
                json={"instructions": "Code", "language": "Python", "path": "main.py"},
            ).status_code,
            422,
        )


if __name__ == "__main__":
    unittest.main()
