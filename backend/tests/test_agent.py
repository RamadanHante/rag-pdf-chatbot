"""Deterministic tests for the LangChain Agent Mode foundation."""
import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Sequence
from unittest.mock import Mock, patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi import FastAPI
from api_test_helpers import guest_test_client as TestClient
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, BaseMessage, SystemMessage, ToolMessage
from langchain_core.tools import tool
from pydantic import Field, ValidationError

from app.agent_controller import (
    AgentConfigurationError,
    AgentController,
    AgentExecutionError,
    AgentRunResult,
    SYSTEM_PROMPT,
    ToolRegistry,
    agent_registry,
)
from app.calculator import create_calculator_tool
from app.code_generator import create_code_generator_tool
from app.config import settings
from app import llm, routes
from app.rag_search import selected_document_scope
from app.web_search import create_web_search_tool
from app.wikipedia_search import create_wikipedia_search_tool


def _tool_call(name: str, arguments: dict[str, Any], call_id: str) -> AIMessage:
    return AIMessage(
        content="",
        tool_calls=[
            {
                "name": name,
                "args": arguments,
                "id": call_id,
                "type": "tool_call",
            }
        ],
    )


class RecordingFakeChatModel(GenericFakeChatModel):
    seen_messages: list[list[BaseMessage]] = Field(default_factory=list)
    bound_tools: list[Any] = Field(default_factory=list)

    def bind_tools(
        self,
        tools: Sequence[Any],
        *,
        tool_choice: str | None = None,
        **kwargs: Any,
    ) -> "RecordingFakeChatModel":
        self.bound_tools = list(tools)
        return self

    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: Any = None,
        **kwargs: Any,
    ) -> Any:
        self.seen_messages.append(list(messages))
        return super()._generate(messages, stop, run_manager, **kwargs)


class ConnectionFailingFakeModel(RecordingFakeChatModel):
    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: Any = None,
        **kwargs: Any,
    ) -> Any:
        raise ConnectionError("private transport details")


class AgentControllerTests(unittest.TestCase):
    def setUp(self):
        self.key_patch = patch.object(settings, "GEMINI_API_KEY", "test-agent-key")
        self.key_patch.start()
        self.addCleanup(self.key_patch.stop)

    def _controller(
        self,
        responses: list[AIMessage],
        registry: ToolRegistry | None = None,
        *,
        max_steps: int = 12,
    ) -> tuple[AgentController, RecordingFakeChatModel]:
        model = RecordingFakeChatModel(messages=iter(responses))
        model.seen_messages = []
        controller = AgentController(
            registry,
            max_steps=max_steps,
            model_factory=lambda **_kwargs: model,
        )
        return controller, model

    def test_agent_answers_directly_without_calling_a_tool(self):
        calls: list[str] = []

        @tool
        def lookup(value: str) -> str:
            """Look up a value."""
            calls.append(value)
            return "found"

        registry = ToolRegistry()
        registry.register(lookup)
        controller, _model = self._controller([AIMessage(content="A direct answer.")], registry)

        answer = asyncio.run(controller.run("Say hello"))

        self.assertEqual(answer, "A direct answer.")
        self.assertEqual(calls, [])

    def test_general_knowledge_question_does_not_invoke_rag_search(self):
        calls: list[str] = []

        @tool
        def rag_search(query: str) -> str:
            """Search the selected PDF."""
            calls.append(query)
            return "PDF result"

        registry = ToolRegistry()
        registry.register(rag_search)
        controller, model = self._controller(
            [AIMessage(content="Photosynthesis converts light into chemical energy.")],
            registry,
        )

        answer = asyncio.run(
            controller.run("What is photosynthesis? Answer from general knowledge.")
        )

        self.assertEqual(
            answer, "Photosynthesis converts light into chemical energy."
        )
        self.assertEqual(calls, [])
        self.assertIn("do not call rag_search", model.seen_messages[0][0].content)

    def test_agent_selects_tool_and_receives_its_result(self):
        @tool
        def lookup(value: str) -> str:
            """Look up a value."""
            return f"record-{value}"

        registry = ToolRegistry()
        registry.register(lookup)
        controller, model = self._controller(
            [
                _tool_call("lookup", {"value": "42"}, "call-1"),
                AIMessage(content="The record is record-42."),
            ],
            registry,
        )

        answer = asyncio.run(controller.run("Find record 42"))

        self.assertEqual(answer, "The record is record-42.")
        tool_messages = [
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        ]
        self.assertEqual([message.content for message in tool_messages], ["record-42"])

    def test_calculator_is_bound_and_result_is_returned_as_a_tool_message(self):
        registry = ToolRegistry()
        registry.register(create_calculator_tool())
        controller, model = self._controller(
            [
                _tool_call("calculator", {"expression": "2 * (3 + 4)"}, "calc-call"),
                AIMessage(content="The result is 14."),
            ],
            registry,
        )

        answer = asyncio.run(controller.run("What is 2 times the sum of 3 and 4?"))

        self.assertEqual(answer, "The result is 14.")
        calculator_schema = next(
            registered for registered in model.bound_tools
            if registered.name == "calculator"
        )
        self.assertEqual(
            set(calculator_schema.args_schema.model_fields), {"expression"}
        )
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertEqual(tool_message.content, "Result: 14")
        self.assertEqual(tool_message.tool_call_id, "calc-call")

    def test_calculator_failure_is_safe_and_agent_can_continue(self):
        registry = ToolRegistry()
        registry.register(create_calculator_tool())
        controller, model = self._controller(
            [
                _tool_call("calculator", {"expression": "1 / 0"}, "calc-error"),
                AIMessage(content="I could not calculate that expression."),
            ],
            registry,
        )

        answer = asyncio.run(controller.run("Calculate one divided by zero"))

        self.assertEqual(answer, "I could not calculate that expression.")
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertEqual(tool_message.content, "Calculation error: Division by zero is not allowed.")
        self.assertEqual(tool_message.status, "success")
        self.assertNotIn("Traceback", tool_message.content)

    def test_agent_invokes_code_generator_as_registered_tool(self):
        class FakeCodeModel:
            async def ainvoke(self, _messages):
                return SimpleNamespace(content="print('hello')")

        registry = ToolRegistry()
        registry.register(create_code_generator_tool(FakeCodeModel))
        controller, model = self._controller(
            [
                _tool_call(
                    "code_generator",
                    {"instructions": "Print hello", "language": "Python"},
                    "code-call",
                ),
                AIMessage(content="```python\nprint('hello')\n```"),
            ],
            registry,
        )

        answer = asyncio.run(controller.run("Write Python code that prints hello"))

        self.assertEqual(answer, "```python\nprint('hello')\n```")
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertEqual(tool_message.content, "print('hello')")
        self.assertEqual(tool_message.tool_call_id, "code-call")
        self.assertIn("Use code_generator", SYSTEM_PROMPT)
        self.assertIn("call rag_search first", SYSTEM_PROMPT)
        self.assertIn("supplied source as current_code", SYSTEM_PROMPT)
        self.assertIn("retrieved results as reference_context", SYSTEM_PROMPT)

    def test_code_generator_failure_is_hidden_from_agent(self):
        class FailingCodeModel:
            async def ainvoke(self, _messages):
                raise RuntimeError("private API credential details")

        registry = ToolRegistry()
        registry.register(create_code_generator_tool(FailingCodeModel))
        controller, model = self._controller(
            [
                _tool_call(
                    "code_generator",
                    {"instructions": "Print hello", "language": "Python"},
                    "failed-code-call",
                ),
                AIMessage(content="Code generation failed; try again later."),
            ],
            registry,
        )

        answer = asyncio.run(controller.run("Generate a Python program"))

        self.assertEqual(answer, "Code generation failed; try again later.")
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertIn("Tool execution failed", tool_message.content)
        self.assertNotIn("private API credential details", tool_message.content)

    def test_agent_executes_multiple_tool_calls_in_one_turn(self):
        @tool
        def first_value() -> str:
            """Return the first value."""
            return "alpha"

        @tool
        def second_value() -> str:
            """Return the second value."""
            return "beta"

        registry = ToolRegistry()
        registry.register(first_value)
        registry.register(second_value)
        controller, model = self._controller(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "first_value",
                            "args": {},
                            "id": "call-first",
                            "type": "tool_call",
                        },
                        {
                            "name": "second_value",
                            "args": {},
                            "id": "call-second",
                            "type": "tool_call",
                        },
                    ],
                ),
                AIMessage(content="Both values are alpha and beta."),
            ],
            registry,
        )

        answer = asyncio.run(controller.run("Get both values"))

        self.assertEqual(answer, "Both values are alpha and beta.")
        received = {
            message.content
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        }
        self.assertEqual(received, {"alpha", "beta"})

    def test_invalid_tool_arguments_are_returned_safely_to_agent(self):
        @tool
        def lookup(value: str) -> str:
            """Look up a value."""
            return value

        registry = ToolRegistry()
        registry.register(lookup)
        controller, model = self._controller(
            [
                _tool_call("lookup", {}, "call-invalid"),
                AIMessage(content="I could not complete the lookup."),
            ],
            registry,
        )

        answer = asyncio.run(controller.run("Look something up"))

        self.assertEqual(answer, "I could not complete the lookup.")
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertIn("Invalid tool arguments", tool_message.content)

    def test_unknown_tool_call_fails_without_exposing_internal_error(self):
        controller, model = self._controller(
            [
                _tool_call("unregistered_tool", {"code": "anything"}, "call-unknown"),
                AIMessage(content="I cannot use an unregistered tool."),
            ]
        )

        answer = asyncio.run(controller.run("Use an unregistered tool"))
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertEqual(answer, "I cannot use an unregistered tool.")
        self.assertEqual(tool_message.status, "error")
        self.assertIn("not registered", tool_message.content)

    def test_tool_execution_error_is_safe_and_agent_can_continue(self):
        @tool
        def broken_lookup(value: str) -> str:
            """Look up a value that may fail."""
            raise RuntimeError("private internal details")

        registry = ToolRegistry()
        registry.register(broken_lookup)
        controller, model = self._controller(
            [
                _tool_call("broken_lookup", {"value": "x"}, "call-failure"),
                AIMessage(content="The lookup failed, so I cannot confirm that."),
            ],
            registry,
        )

        answer = asyncio.run(controller.run("Use the failing lookup"))

        self.assertEqual(answer, "The lookup failed, so I cannot confirm that.")
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertIn("Tool execution failed", tool_message.content)
        self.assertNotIn("private internal details", tool_message.content)

    def test_execution_limit_stops_repeated_tool_calls(self):
        @tool
        def repeat() -> str:
            """Return a value."""
            return "again"

        registry = ToolRegistry()
        registry.register(repeat)
        responses = [
            _tool_call("repeat", {}, f"call-{index}")
            for index in range(20)
        ]
        controller, model = self._controller(responses, registry, max_steps=4)

        with self.assertRaises(AgentExecutionError):
            asyncio.run(controller.run("Keep repeating"))

        self.assertLessEqual(len(model.seen_messages), 4)

    def test_conversation_history_is_passed_before_new_question(self):
        controller, model = self._controller([AIMessage(content="Follow-up answer.")])

        answer = asyncio.run(
            controller.run(
                "What happened next?",
                [
                    {"role": "user", "content": "Summarize the event."},
                    {"role": "assistant", "content": "The event occurred yesterday."},
                ],
            )
        )

        self.assertEqual(answer, "Follow-up answer.")
        first_turn = model.seen_messages[0]
        self.assertIn("You are DocuMind's AI assistant.", first_turn[0].content)
        self.assertEqual(
            [
                (message.type, message.content)
                for message in first_turn
                if message.type != "system"
            ],
            [
                ("human", "Summarize the event."),
                ("ai", "The event occurred yesterday."),
                ("human", "What happened next?"),
            ],
        )

    def test_missing_gemini_configuration_fails_before_model_creation(self):
        with patch.object(settings, "GEMINI_API_KEY", ""):
            model_factory = Mock()
            controller = AgentController(model_factory=model_factory)

            with self.assertRaises(AgentConfigurationError) as caught:
                asyncio.run(controller.run("Question"))

        self.assertIn("GEMINI_API_KEY", str(caught.exception))
        model_factory.assert_not_called()

    def test_model_uses_existing_gemini_settings_and_is_cached(self):
        model = RecordingFakeChatModel(
            messages=iter(
                [AIMessage(content="First answer"), AIMessage(content="Second answer")]
            )
        )
        model_factory = Mock(return_value=model)
        controller = AgentController(model_factory=model_factory)

        asyncio.run(controller.run("First"))
        asyncio.run(controller.run("Second"))

        model_factory.assert_called_once_with(
            model=settings.GEMINI_MODEL,
            api_key="test-agent-key",
            vertexai=False,
            request_timeout=settings.LLM_TIMEOUT_SECONDS,
            max_tokens=settings.LLM_MAX_TOKENS,
            temperature=0.2,
            retries=2,
        )

    def test_model_connection_failure_returns_clear_safe_error(self):
        model = ConnectionFailingFakeModel(messages=iter([]))
        controller = AgentController(model_factory=lambda **_kwargs: model)

        with self.assertRaises(AgentExecutionError) as caught:
            asyncio.run(controller.run("Question"))

        self.assertIn("Check Gemini connectivity", str(caught.exception))
        self.assertNotIn("private transport details", str(caught.exception))

    def test_registry_changes_rebuild_agent_without_rebuilding_model(self):
        @tool
        def late_tool(value: str) -> str:
            """Return the input with a prefix."""
            return f"late-{value}"

        model = RecordingFakeChatModel(
            messages=iter(
                [
                    AIMessage(content="First answer"),
                    _tool_call("late_tool", {"value": "value"}, "late-call"),
                    AIMessage(content="The tool returned late-value."),
                ]
            )
        )
        model_factory = Mock(return_value=model)
        registry = ToolRegistry()
        controller = AgentController(registry, model_factory=model_factory)

        self.assertEqual(asyncio.run(controller.run("First question")), "First answer")
        registry.register(late_tool)
        self.assertEqual(
            asyncio.run(controller.run("Use the new tool")),
            "The tool returned late-value.",
        )

        model_factory.assert_called_once()

    def test_agent_uses_web_results_and_returns_matching_citations(self):
        @tool
        def web_search(query: str) -> str:
            """Search the public web."""
            return json.dumps({
                "status": "ok",
                "results": [
                    {
                        "title": "Official release notes",
                        "url": "https://example.com/releases",
                        "hostname": "example.com",
                        "snippet": "The current release includes the feature.",
                        "content": "The current release includes the feature.",
                    }
                ],
            })

        registry = ToolRegistry()
        registry.register(web_search)
        controller, model = self._controller(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "web_search",
                            "args": {"query": "latest release"},
                            "id": "web-call-1",
                            "type": "tool_call",
                        },
                        {
                            "name": "web_search",
                            "args": {"query": " latest   release "},
                            "id": "web-call-2",
                            "type": "tool_call",
                        },
                    ],
                ),
                AIMessage(content="The release includes the feature [S1]. [S2] [S1000]"),
            ],
            registry,
        )

        result = asyncio.run(controller.run_with_result("What is current?"))

        self.assertEqual(result.answer, "The release includes the feature [S1].")
        self.assertEqual(len(result.sources), 1)
        self.assertEqual(result.sources[0]["citation_id"], "S1")
        self.assertEqual(result.sources[0]["type"], "web")
        self.assertEqual(result.sources[0]["url"], "https://example.com/releases")
        tool_messages = [
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        ]
        self.assertEqual(len(tool_messages), 2)
        self.assertTrue(all('"citation_id": "S1"' in message.content for message in tool_messages))

    def test_agent_continues_when_web_search_is_not_configured(self):
        registry = ToolRegistry()
        registry.register(create_web_search_tool())
        controller, model = self._controller(
            [
                _tool_call(
                    "web_search",
                    {"query": "latest release"},
                    "web-unavailable-call",
                ),
                AIMessage(content="I could not search the web because it is not configured."),
            ],
            registry,
        )
        with (
            patch.object(settings, "BRAVE_SEARCH_API_KEY", ""),
            patch("app.web_search.httpx.AsyncClient") as client_factory,
        ):
            result = asyncio.run(controller.run_with_result("What is current?"))

        client_factory.assert_not_called()
        self.assertEqual(result.answer, "I could not search the web because it is not configured.")
        self.assertEqual(result.sources, [])
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertIn('"code": "not_configured"', tool_message.content)

    def test_web_search_failure_does_not_discard_successful_pdf_sources(self):
        @tool
        def rag_search(query: str) -> str:
            """Search the selected PDF."""
            return json.dumps({
                "results": [
                    {
                        "document_id": "doc-1",
                        "document_name": "manual.pdf",
                        "page": 3,
                        "text": "The manual describes the feature.",
                    }
                ]
            })

        registry = ToolRegistry()
        registry.register(rag_search)
        registry.register(create_web_search_tool())
        controller, model = self._controller(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "rag_search",
                            "args": {"query": "feature"},
                            "id": "rag-call-1",
                            "type": "tool_call",
                        },
                        {
                            "name": "web_search",
                            "args": {"query": "latest feature"},
                            "id": "web-call-1",
                            "type": "tool_call",
                        },
                    ],
                ),
                AIMessage(content="The manual describes the feature [S1]."),
            ],
            registry,
        )
        with patch.object(settings, "BRAVE_SEARCH_API_KEY", ""):
            result = asyncio.run(controller.run_with_result("Compare current details"))

        self.assertEqual(result.answer, "The manual describes the feature [S1].")
        self.assertEqual(len(result.sources), 1)
        self.assertEqual(result.sources[0]["type"], "pdf")
        self.assertEqual(result.sources[0]["citation_id"], "S1")
        tool_messages = [
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        ]
        self.assertEqual(len(tool_messages), 2)
        self.assertIn('"code": "not_configured"', tool_messages[1].content)

    def test_wikipedia_results_receive_distinct_source_citations(self):
        @tool
        def wikipedia_search(query: str) -> str:
            """Search Wikipedia articles only."""
            return json.dumps({
                "status": "ok",
                "results": [
                    {
                        "title": "FastAPI",
                        "url": "https://en.wikipedia.org/wiki/FastAPI",
                        "hostname": "en.wikipedia.org",
                        "snippet": "FastAPI is a web framework.",
                        "content": "FastAPI is a web framework.",
                        "provider": "Wikipedia",
                    }
                ],
            })

        registry = ToolRegistry()
        registry.register(wikipedia_search)
        controller, model = self._controller(
            [
                _tool_call(
                    "wikipedia_search",
                    {"query": "FastAPI"},
                    "wiki-call",
                ),
                AIMessage(content="Wikipedia describes FastAPI [S1]."),
            ],
            registry,
        )

        result = asyncio.run(controller.run_with_result("What is FastAPI?"))

        self.assertEqual(result.answer, "Wikipedia describes FastAPI [S1].")
        self.assertEqual(result.sources[0]["type"], "wikipedia")
        self.assertEqual(result.sources[0]["citation_id"], "S1")
        self.assertEqual(
            result.sources[0]["url"],
            "https://en.wikipedia.org/wiki/FastAPI",
        )
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertIn('"citation_id": "S1"', tool_message.content)

    def test_wikipedia_source_mapping_rejects_non_wikipedia_urls(self):
        sources = []
        source_ids = {}
        tool_content = json.dumps({
            "status": "ok",
            "results": [
                {
                    "title": "Lookalike",
                    "url": "https://wikipedia.example/wiki/Lookalike",
                    "hostname": "wikipedia.example",
                    "snippet": "This is not a Wikipedia source.",
                }
            ],
        })

        mapped = AgentController._annotate_tool_sources(
            "wikipedia_search",
            tool_content,
            sources,
            source_ids,
        )

        self.assertEqual(json.loads(mapped)["results"], [])
        self.assertEqual(sources, [])

    def test_wikipedia_is_not_called_without_an_agent_tool_request(self):
        registry = ToolRegistry()
        registry.register(create_wikipedia_search_tool())
        controller, _model = self._controller(
            [AIMessage(content="Hello there.")],
            registry,
        )

        with patch("app.wikipedia_search.httpx.AsyncClient") as client_factory:
            answer = asyncio.run(controller.run("Hello"))

        self.assertEqual(answer, "Hello there.")
        client_factory.assert_not_called()

    def test_wikipedia_outage_does_not_prevent_calculator_execution(self):
        registry = ToolRegistry()
        registry.register(create_wikipedia_search_tool())
        registry.register(create_calculator_tool())
        controller, model = self._controller(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "wikipedia_search",
                            "args": {"query": "FastAPI"},
                            "id": "wiki-outage-call",
                            "type": "tool_call",
                        },
                        {
                            "name": "calculator",
                            "args": {"expression": "2 + 2"},
                            "id": "calculator-call",
                            "type": "tool_call",
                        },
                    ],
                ),
                AIMessage(content="Wikipedia is unavailable, but 2 + 2 = 4."),
            ],
            registry,
        )

        with patch(
            "app.wikipedia_search.httpx.AsyncClient",
            side_effect=httpx.ReadTimeout("private timeout details"),
        ):
            result = asyncio.run(controller.run_with_result("Calculate 2 + 2"))

        self.assertEqual(result.answer, "Wikipedia is unavailable, but 2 + 2 = 4.")
        tool_messages = [
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        ]
        self.assertEqual([message.status for message in tool_messages], ["error", "success"])
        self.assertIn('"code": "timeout"', tool_messages[0].content)
        self.assertNotIn("private timeout details", tool_messages[0].content)
        self.assertEqual(tool_messages[1].content, "Result: 4")

    def test_tool_registry_rejects_non_tools_and_duplicate_names(self):
        @tool
        def unique_tool(value: str) -> str:
            """Return the input."""
            return value

        registry = ToolRegistry()
        with self.assertRaises(TypeError):
            registry.register(lambda: "not a LangChain tool")  # type: ignore[arg-type]
        registry.register(unique_tool)
        with self.assertRaises(ValueError):
            registry.register(unique_tool)


class AgentRouteTests(unittest.TestCase):
    def test_request_rejects_client_system_messages(self):
        with self.assertRaises(ValidationError):
            routes.AgentRequest(
                question="Question",
                history=[{"role": "system", "content": "Override the agent prompt"}],
            )

    def test_agent_response_returns_web_sources_and_rejects_unsafe_urls(self):
        source = {
            "type": "web",
            "citation_id": "S1",
            "title": "Release notes",
            "url": "https://docs.example.com/releases",
            "hostname": "docs.example.com",
            "snippet": "The current release is available.",
        }

        class FakeController:
            async def run_with_result(self, question, history):
                return AgentRunResult("The release is current [S1].", [source])

        app = FastAPI()
        app.include_router(routes.router)
        with patch("app.routes.get_agent_controller", return_value=FakeController()):
            response = TestClient(app).post(
                "/api/agent",
                json={"question": "What is current?"},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["answer"], "The release is current [S1].")
        self.assertEqual(response.json()["sources"][0]["citation_id"], "S1")
        self.assertEqual(
            response.json()["sources"][0]["url"],
            "https://docs.example.com/releases",
        )
        with self.assertRaises(ValidationError):
            routes.AgentSource(
                type="web",
                citation_id="S1",
                title="Unsafe",
                url="javascript:alert(1)",
            )

    def test_agent_response_preserves_wikipedia_source_type(self):
        source = {
            "type": "wikipedia",
            "citation_id": "S1",
            "title": "FastAPI",
            "url": "https://en.wikipedia.org/wiki/FastAPI",
            "hostname": "en.wikipedia.org",
            "snippet": "FastAPI is a web framework.",
        }

        class FakeController:
            async def run_with_result(self, question, history):
                return AgentRunResult("Wikipedia says [S1].", [source])

        app = FastAPI()
        app.include_router(routes.router)
        with patch("app.routes.get_agent_controller", return_value=FakeController()):
            response = TestClient(app).post(
                "/api/agent",
                json={"question": "What is FastAPI?"},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["sources"][0]["type"], "wikipedia")
        self.assertEqual(
            response.json()["sources"][0]["url"],
            "https://en.wikipedia.org/wiki/FastAPI",
        )

    def test_agent_endpoint_returns_answer_and_sources(self):
        class FakeController:
            async def run_with_result(self, question, history):
                self.question = question
                self.history = history
                return AgentRunResult("Agent answer")

        controller = FakeController()
        app = FastAPI()
        app.include_router(routes.router)
        with patch("app.routes.get_agent_controller", return_value=controller):
            response = TestClient(app).post(
                "/api/agent",
                json={
                    "question": "Question",
                    "history": [{"role": "user", "content": "Earlier question"}],
                },
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"answer": "Agent answer", "sources": []},
        )
        self.assertEqual(controller.question, "Question")
        self.assertEqual(controller.history, [{"role": "user", "content": "Earlier question"}])

    def test_agent_endpoint_returns_only_answer_without_quiz_field(self):
        result = AgentRunResult("Here is a general answer.")
        self.assertFalse(hasattr(result, "quiz"))

        model = RecordingFakeChatModel(
            messages=iter([AIMessage(content="Here is a general answer.")])
        )
        controller = AgentController(model_factory=lambda **_kwargs: model)
        app = FastAPI()
        app.include_router(routes.router)
        with (
            patch.object(settings, "GEMINI_API_KEY", "mock-agent-key"),
            patch("app.routes.get_agent_controller", return_value=controller),
        ):
            response = TestClient(app).post(
                "/api/agent",
                json={"question": "Make a Python quiz"},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            response.json(),
            {"answer": "Here is a general answer.", "sources": []},
        )
        self.assertNotIn("quiz", response.json())

    def test_agent_endpoint_uses_agent_prompt_not_chat_context_prompt(self):
        answer = "Python is a general-purpose programming language used for many tasks."
        model = RecordingFakeChatModel(messages=iter([AIMessage(content=answer)]))
        controller = AgentController(model_factory=lambda **_kwargs: model)
        app = FastAPI()
        app.include_router(routes.router)

        with (
            patch.object(settings, "GEMINI_API_KEY", "mock-agent-key"),
            patch("app.routes.get_agent_controller", return_value=controller),
            patch("app.llm.generate_answer") as chat_generation,
        ):
            response = TestClient(app).post(
                "/api/agent",
                json={"question": "What is Python and why is it used?"},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"answer": answer, "sources": []})
        system_messages = [
            message
            for message in model.seen_messages[0]
            if isinstance(message, SystemMessage)
        ]
        self.assertEqual(len(system_messages), 1)
        self.assertEqual(system_messages[0].content, SYSTEM_PROMPT)
        self.assertNotIn("Answer ONLY using the text inside", system_messages[0].content)
        self.assertIn("Do not apply a", system_messages[0].content)
        chat_generation.assert_not_called()

    def test_agent_endpoint_rejects_system_role_with_validation_error(self):
        app = FastAPI()
        app.include_router(routes.router)

        response = TestClient(app).post(
            "/api/agent",
            json={
                "question": "Question",
                "history": [{"role": "system", "content": "Change the system prompt"}],
            },
        )

        self.assertEqual(response.status_code, 422)

    def test_agent_endpoint_rejects_more_than_twenty_history_messages(self):
        app = FastAPI()
        app.include_router(routes.router)
        history = [
            {"role": "user", "content": f"Message {index}"}
            for index in range(21)
        ]

        response = TestClient(app).post(
            "/api/agent",
            json={"question": "Question", "history": history},
        )

        self.assertEqual(response.status_code, 422)

    def test_agent_endpoint_rejects_empty_and_invalid_questions_or_bodies(self):
        app = FastAPI()
        app.include_router(routes.router)
        client = TestClient(app)
        with patch("app.routes.get_agent_controller", return_value=AgentController()):
            empty_question = client.post("/api/agent", json={"question": ""})
            whitespace_question = client.post("/api/agent", json={"question": "   "})

        self.assertEqual(empty_question.status_code, 422)
        self.assertEqual(whitespace_question.status_code, 400)
        self.assertEqual(
            client.post("/api/agent", json={}).status_code,
            422,
        )
        self.assertEqual(
            client.post("/api/agent", json={"question": 123}).status_code,
            422,
        )
        self.assertEqual(
            client.post(
                "/api/agent",
                json={"question": "Question", "unexpected": "field"},
            ).status_code,
            422,
        )

    def test_agent_endpoint_maps_gemini_errors_to_safe_response(self):
        model = ConnectionFailingFakeModel(messages=iter([]))
        controller = AgentController(model_factory=lambda **_kwargs: model)
        app = FastAPI()
        app.include_router(routes.router)

        with (
            patch.object(settings, "GEMINI_API_KEY", "mock-agent-key"),
            patch("app.routes.get_agent_controller", return_value=controller),
        ):
            response = TestClient(app).post(
                "/api/agent",
                json={"question": "Question"},
            )

        self.assertEqual(response.status_code, 502)
        self.assertIn("Check Gemini connectivity", response.json()["detail"])
        self.assertNotIn("private transport details", response.text)

    def test_agent_endpoint_reports_missing_gemini_configuration(self):
        app = FastAPI()
        app.include_router(routes.router)

        with (
            patch.object(settings, "GEMINI_API_KEY", ""),
            patch("app.routes.get_agent_controller", return_value=AgentController()),
        ):
            response = TestClient(app).post(
                "/api/agent",
                json={"question": "Question"},
            )

        self.assertEqual(response.status_code, 503)
        self.assertIn("GEMINI_API_KEY", response.json()["detail"])

    def test_agent_endpoint_handles_tool_failures_without_leaking_details(self):
        @tool
        def broken_tool() -> str:
            """A tool that fails for testing."""
            raise RuntimeError("private tool implementation detail")

        registry = ToolRegistry()
        registry.register(broken_tool)
        model = RecordingFakeChatModel(
            messages=iter(
                [
                    _tool_call("broken_tool", {}, "broken-tool-call"),
                    AIMessage(content="The tool failed, so I cannot confirm the result."),
                ]
            )
        )
        controller = AgentController(
            registry,
            model_factory=lambda **_kwargs: model,
        )
        app = FastAPI()
        app.include_router(routes.router)

        with (
            patch.object(settings, "GEMINI_API_KEY", "mock-agent-key"),
            patch("app.routes.get_agent_controller", return_value=controller),
        ):
            response = TestClient(app).post(
                "/api/agent",
                json={"question": "Use the tool"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {
                "answer": "The tool failed, so I cannot confirm the result.",
                "sources": [],
            },
        )
        self.assertNotIn("private tool implementation detail", response.text)

    def test_existing_chat_route_response_remains_unchanged(self):
        expected = {
            "answer": "Chat answer",
            "sources": [],
            "session_id": "existing-session",
        }
        app = FastAPI()
        app.include_router(routes.router)
        with (
            patch.object(routes, "store") as document_store,
            patch("app.routes.rag.answer_question", return_value=expected),
        ):
            document_store.get.return_value = {
                "status": "ready",
                "embedding_provider": settings.EMBEDDING_PROVIDER,
            }
            response = TestClient(app).post(
                "/api/chat",
                json={"document_id": "doc-1", "question": "Question"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), expected)

    def test_existing_claude_generation_still_works_with_mocked_client(self):
        class FakeMessages:
            def create(self, **kwargs):
                self.request = kwargs
                return SimpleNamespace(
                    content=[SimpleNamespace(type="text", text="Claude answer")]
                )

        fake_messages = FakeMessages()
        fake_client = SimpleNamespace(messages=fake_messages)
        with (
            patch("app.llm._get_client", return_value=fake_client),
            patch.object(settings, "CLAUDE_MODEL", "claude-test-model"),
            patch.object(settings, "LLM_PROVIDER", "claude"),
        ):
            answer = llm.generate_answer("Question", [], [])

        self.assertEqual(answer, "Claude answer")
        self.assertEqual(fake_messages.request["model"], "claude-test-model")
        self.assertEqual(fake_messages.request["system"], llm.SYSTEM_PROMPT)
        self.assertIn("Answer ONLY using the text inside", llm.SYSTEM_PROMPT)


class RagSearchToolTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.data_patch = patch.object(settings, "DATA_DIR", Path(self.temp_dir.name))
        self.data_patch.start()
        self.addCleanup(self.data_patch.stop)

        self.previous_store = routes.store
        self.previous_chat_store = routes.chat_store
        self.addCleanup(self._restore_stores)
        routes.init_store()
        self.guest_context = routes.GuestDataContext(
            session_id="a" * 32,
            document_store=routes.store,
            chat_store=routes.chat_store,
            collection_name="test_guest_collection",
        )
        context_scope = routes._guest_context_scope(self.guest_context)
        context_scope.__enter__()
        self.addCleanup(context_scope.__exit__, None, None, None)
        self.document = self._create_document("Selected manual.pdf")
        self.tool = agent_registry.get("rag_search")
        self.assertIsNotNone(self.tool)

    def _restore_stores(self):
        routes.store = self.previous_store
        routes.chat_store = self.previous_chat_store

    def _create_document(self, name):
        document = routes.store.create(
            name,
            1024,
            settings.EMBEDDING_PROVIDER,
            "test-collection",
        )
        return routes.store.update(document["id"], status=routes.READY)

    def test_tool_is_registered_with_only_a_query_input(self):
        self.assertEqual(self.tool.name, "rag_search")
        self.assertIn("selected uploaded", self.tool.description)
        self.assertEqual(set(self.tool.args_schema.model_fields), {"query"})

    def test_calculator_is_registered_idempotently_alongside_rag_search(self):
        calculator = agent_registry.get("calculator")
        self.assertIsNotNone(calculator)
        self.assertEqual(calculator.name, "calculator")
        self.assertEqual(set(calculator.args_schema.model_fields), {"expression"})

        routes.init_store()

        self.assertIs(agent_registry.get("calculator"), calculator)
        self.assertIsNotNone(agent_registry.get("rag_search"))
        web_search = agent_registry.get("web_search")
        self.assertIsNotNone(web_search)
        self.assertEqual(web_search.name, "web_search")
        wikipedia_search = agent_registry.get("wikipedia_search")
        self.assertIsNotNone(wikipedia_search)
        self.assertEqual(wikipedia_search.name, "wikipedia_search")

    def test_code_generator_is_registered_idempotently_with_agent_tools(self):
        code_tool = agent_registry.get("code_generator")
        self.assertIsNotNone(code_tool)
        self.assertEqual(code_tool.name, "code_generator")
        self.assertEqual(
            set(code_tool.args_schema.model_fields),
            {"instructions", "language", "current_code", "reference_context"},
        )

        routes.init_store()

        self.assertIs(agent_registry.get("code_generator"), code_tool)
        self.assertIsNotNone(agent_registry.get("rag_search"))
        self.assertIsNotNone(agent_registry.get("calculator"))
        self.assertIsNotNone(agent_registry.get("web_search"))
        self.assertIsNotNone(agent_registry.get("wikipedia_search"))

    def test_tool_calls_shared_retrieval_and_returns_bounded_citations(self):
        long_text = "Relevant PDF content. " + ("x" * 1400)
        chunks = [
            {"text": long_text, "page": page}
            for page in range(1, 5)
        ]
        with (
            patch("app.rag.retrieve_chunks_for_document", return_value=chunks) as retrieve,
            routes._guest_context_scope(self.guest_context),
            selected_document_scope(self.document["id"]),
        ):
            result = asyncio.run(self.tool.ainvoke({"query": "  course requirements  "}))

        retrieve.assert_called_once_with(self.document, "course requirements", 3)
        payload = json.loads(result)
        self.assertEqual(len(payload["results"]), 3)
        self.assertEqual(
            [(item["document_id"], item["document_name"], item["page"])
             for item in payload["results"]],
            [(self.document["id"], self.document["name"], page) for page in (1, 2, 3)],
        )
        self.assertEqual(len(payload["results"][0]["text"]), 1200)
        self.assertTrue(payload["results"][0]["truncated"])

    def test_tool_reports_empty_retrieval_clearly(self):
        with (
            patch("app.rag.retrieve_chunks_for_document", return_value=[]),
            routes._guest_context_scope(self.guest_context),
            selected_document_scope(self.document["id"]),
        ):
            result = asyncio.run(self.tool.ainvoke({"query": "unrelated subject"}))

        self.assertEqual(json.loads(result), {
            "results": [],
            "message": "No relevant information was found in the selected PDF.",
        })

    def test_tool_hides_retrieval_errors_and_requires_selected_document(self):
        with (
            patch(
                "app.rag.retrieve_chunks_for_document",
                side_effect=RuntimeError("private vector store details"),
            ),
            routes._guest_context_scope(self.guest_context),
            selected_document_scope(self.document["id"]),
        ):
            failed_result = asyncio.run(self.tool.ainvoke({"query": "search"}))

        self.assertIn("could not be completed", failed_result)
        self.assertNotIn("private vector store details", failed_result)

        with patch("app.rag.retrieve_chunks_for_document") as retrieve:
            unscoped_result = asyncio.run(self.tool.ainvoke({"query": "search"}))

        self.assertIn("No PDF is selected", unscoped_result)
        retrieve.assert_not_called()

    def test_tool_rejects_document_id_arguments_and_cannot_change_scope(self):
        another_document = self._create_document("Other manual.pdf")
        with (
            patch("app.rag.retrieve_chunks_for_document") as retrieve,
            routes._guest_context_scope(self.guest_context),
            selected_document_scope(self.document["id"]),
        ):
            result = asyncio.run(
                self.tool.ainvoke(
                    {"query": "search", "document_id": another_document["id"]}
                )
            )

        self.assertIn("Invalid tool arguments", result)
        retrieve.assert_not_called()

    def test_simultaneous_scopes_do_not_mix_document_results(self):
        another_document = self._create_document("Other manual.pdf")
        retrieved_ids = []

        def retrieve(doc, _query, _top_k):
            retrieved_ids.append(doc["id"])
            return [{"text": doc["name"], "page": 1}]

        async def invoke(document_id):
            with selected_document_scope(document_id):
                return await self.tool.ainvoke({"query": "search"})

        async def invoke_both():
            return await asyncio.gather(
                invoke(self.document["id"]),
                invoke(another_document["id"]),
            )

        with (
            patch("app.rag.retrieve_chunks_for_document", side_effect=retrieve),
            routes._guest_context_scope(self.guest_context),
        ):
            results = asyncio.run(invoke_both())

        self.assertCountEqual(
            retrieved_ids, [self.document["id"], another_document["id"]]
        )
        self.assertEqual(
            [json.loads(result)["results"][0]["document_name"] for result in results],
            [self.document["name"], another_document["name"]],
        )

    def test_agent_endpoint_scopes_rag_search_to_selected_document(self):
        model = RecordingFakeChatModel(
            messages=iter(
                [
                    _tool_call("rag_search", {"query": "course requirements"}, "rag-call"),
                    AIMessage(content="The manual lists the course requirements."),
                ]
            )
        )
        controller = AgentController(
            agent_registry,
            model_factory=lambda **_kwargs: model,
        )
        app = FastAPI()
        app.include_router(routes.router)
        chunks = [{"text": "Course requirements are listed here.", "page": 4}]

        with (
            patch.object(settings, "GEMINI_API_KEY", "mock-agent-key"),
            patch("app.routes.get_agent_controller", return_value=controller),
            patch("app.rag.retrieve_chunks_for_document", return_value=chunks) as retrieve,
        ):
            response = TestClient(app).post(
                "/api/agent",
                json={
                    "question": "What are the course requirements?",
                    "document_id": self.document["id"],
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            response.json(),
            {
                "answer": "The manual lists the course requirements.",
                "sources": [
                    {
                        "type": "pdf",
                        "citation_id": "S1",
                        "document_id": self.document["id"],
                        "document_name": self.document["name"],
                        "page": 4,
                        "title": None,
                        "url": None,
                        "hostname": None,
                        "snippet": "Course requirements are listed here.",
                        "age": None,
                        "fetched_content_timestamp": None,
                    }
                ],
            },
        )
        self.assertEqual(retrieve.call_args.args[0]["id"], self.document["id"])
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertIn("Course requirements are listed here.", tool_message.content)
        self.assertIn('"page": 4', tool_message.content)
        self.assertIn('"citation_id": "S1"', tool_message.content)
        self.assertIn("call rag_search before answering", SYSTEM_PROMPT)

    def test_combined_question_separates_pdf_facts_from_general_explanation(self):
        answer = (
            "From the selected PDF (page 4): course requirements are listed. "
            "Additional general context: clear requirements help learners plan."
        )
        model = RecordingFakeChatModel(
            messages=iter(
                [
                    _tool_call("rag_search", {"query": "course requirements"}, "combined-call"),
                    AIMessage(content=answer),
                ]
            )
        )
        controller = AgentController(
            agent_registry,
            model_factory=lambda **_kwargs: model,
        )
        app = FastAPI()
        app.include_router(routes.router)

        with (
            patch.object(settings, "GEMINI_API_KEY", "mock-agent-key"),
            patch("app.routes.get_agent_controller", return_value=controller),
            patch(
                "app.rag.retrieve_chunks_for_document",
                return_value=[
                    {"text": "Course requirements are listed here.", "page": 4}
                ],
            ) as retrieve,
        ):
            response = TestClient(app).post(
                "/api/agent",
                json={
                    "question": (
                        "What does the selected PDF say about course requirements, "
                        "and why are they useful generally?"
                    ),
                    "document_id": self.document["id"],
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            response.json(),
            {
                "answer": answer,
                "sources": [
                    {
                        "type": "pdf",
                        "citation_id": "S1",
                        "document_id": self.document["id"],
                        "document_name": self.document["name"],
                        "page": 4,
                        "title": None,
                        "url": None,
                        "hostname": None,
                        "snippet": "Course requirements are listed here.",
                        "age": None,
                        "fetched_content_timestamp": None,
                    }
                ],
            },
        )
        retrieve.assert_called_once()
        self.assertIn("From the selected PDF", response.json()["answer"])
        self.assertIn("Additional general context", response.json()["answer"])

    def test_empty_pdf_evidence_is_reported_without_fabricated_citation(self):
        answer = (
            "The selected PDF does not provide enough information to answer that. "
            "I cannot give a PDF citation for it."
        )
        model = RecordingFakeChatModel(
            messages=iter(
                [
                    _tool_call("rag_search", {"query": "rare detail"}, "empty-call"),
                    AIMessage(content=answer),
                ]
            )
        )
        controller = AgentController(
            agent_registry,
            model_factory=lambda **_kwargs: model,
        )
        app = FastAPI()
        app.include_router(routes.router)

        with (
            patch.object(settings, "GEMINI_API_KEY", "mock-agent-key"),
            patch("app.routes.get_agent_controller", return_value=controller),
            patch("app.rag.retrieve_chunks_for_document", return_value=[]),
        ):
            response = TestClient(app).post(
                "/api/agent",
                json={
                    "question": "What does the selected PDF say about this rare detail?",
                    "document_id": self.document["id"],
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"answer": answer, "sources": []})
        self.assertNotIn("Selected manual.pdf", answer)
        self.assertNotIn("page", answer.lower())
        self.assertIn(
            "never invent or imply a pdf citation", SYSTEM_PROMPT.lower()
        )
        tool_message = next(
            message
            for message in model.seen_messages[-1]
            if isinstance(message, ToolMessage)
        )
        self.assertEqual(json.loads(tool_message.content)["results"], [])

    def test_agent_route_rejects_unavailable_documents_before_running_agent(self):
        app = FastAPI()
        app.include_router(routes.router)
        with patch("app.routes.get_agent_controller") as get_controller:
            response = TestClient(app).post(
                "/api/agent",
                json={"question": "Search", "document_id": "missing-document"},
            )

        self.assertEqual(response.status_code, 404)
        get_controller.assert_not_called()


if __name__ == "__main__":
    unittest.main()
