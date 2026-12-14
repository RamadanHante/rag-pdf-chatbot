"""Focused tests for structured Agent Mode quiz generation."""
import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from langchain_core.messages import AIMessage, HumanMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from pydantic import ValidationError

from app.agent_controller import (
    AgentConfigurationError,
    AgentController,
    AgentExecutionError,
    ToolRegistry,
)
from app import rag, routes
from app.config import settings
from app.quiz_generation import (
    QuizGenerationError,
    QuizDraft,
    QuizQuestionDraft,
    QuizToolInput,
    QuizPayload,
    QuizVerification,
    create_generate_quiz_tool,
    explicit_quiz_source,
    is_explicit_quiz_request,
    _parse_json_response,
    _gemini_provider_schema,
    _sanitize_gemini_json_schema,
)
from app.rag_search import selected_document_scope


def _question(
    question_type="single_select",
    *,
    evidence_ids=None,
    correct_choice_ids=None,
):
    choices = [
        {"id": "A", "text": "Correct option"},
        {"id": "B", "text": "Incorrect option"},
        {"id": "C", "text": "Another incorrect option"},
    ]
    if question_type == "true_false":
        choices = [{"id": "A", "text": "True"}, {"id": "B", "text": "False"}]
    return {
        "type": question_type,
        "prompt": "Which option is correct?",
        "choices": choices,
        "correct_choice_ids": correct_choice_ids or ["A"],
        "explanation": "The first option is supported by the relevant facts.",
        "choice_explanations": {
            choice["id"]: f"Explanation for {choice['text']}." for choice in choices
        },
        "evidence_ids": evidence_ids or [],
    }


def _draft(question=None):
    return json.dumps({"title": "Practice Quiz", "questions": [question or _question()]})


def _verification(correct_choice_ids=None):
    return json.dumps(
        {
            "verified": True,
            "checks": [
                {
                    "question_index": 1,
                    "verified": True,
                    "correct_choice_ids": correct_choice_ids or ["A"],
                }
            ],
        }
    )


def _mixed_five_question_draft():
    questions = []
    types = ["single_select", "multiple_select", "true_false", "single_select", "multiple_select"]
    for index, question_type in enumerate(types, start=1):
        question = _question(question_type)
        question["prompt"] = f"Python fact question {index}?"
        questions.append(question)
    return json.dumps({"title": "Python Quiz", "questions": questions})


def _verification_for(count):
    return json.dumps({
        "verified": True,
        "checks": [
            {"question_index": index, "verified": True, "correct_choice_ids": ["A"]}
            for index in range(1, count + 1)
        ],
    })


class QueuedQuizModel:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.seen_messages = []
        self.structured_schemas = []

    def with_structured_output(self, schema, *, method, include_raw):
        self.structured_schemas.append((schema, method, include_raw))
        return self

    async def ainvoke(self, messages):
        self.seen_messages.append(messages)
        response = next(self.responses)
        if isinstance(response, BaseException):
            raise response
        if isinstance(response, (dict, AIMessage)):
            return response
        return AIMessage(content=response)


class QueuedAgentModel:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.seen_messages = []
        self.bound_tool_names = []
        self.bound_tools = []
        self.tool_choices = []
        self.structured_schemas = []

    def with_structured_output(self, schema, *, method, include_raw):
        self.structured_schemas.append((schema, method, include_raw))
        return self

    def bind_tools(self, tools, *, tool_choice=None, **_kwargs):
        self.bound_tools = list(tools)
        self.bound_tool_names.append([tool.name for tool in tools])
        self.tool_choices.append(tool_choice)
        return self

    async def ainvoke(self, messages):
        self.seen_messages.append(list(messages))
        response = next(self.responses)
        if isinstance(response, BaseException):
            raise response
        return response


class QuizToolTests(unittest.TestCase):
    def _tool(self, model, store_provider=None):
        return create_generate_quiz_tool(
            store_provider or Mock(), lambda: model
        )

    def test_general_knowledge_quiz_uses_defaults_and_returns_structured_data(self):
        model = QueuedQuizModel([_draft(), _verification()])
        store_provider = Mock()
        tool = self._tool(model, store_provider)

        with selected_document_scope(None):
            raw = asyncio.run(
                tool.ainvoke(
                    {
                        "subject": "Python lists",
                        "question_count": 1,
                    }
                )
            )

        quiz = QuizPayload.model_validate_json(raw)
        self.assertEqual(quiz.question_count, 1)
        self.assertEqual(quiz.difficulty, "medium")
        self.assertEqual(quiz.source_type, "general")
        self.assertEqual(quiz.questions[0].sources, [])
        store_provider.assert_not_called()
        self.assertEqual(len(model.seen_messages), 2)
        self.assertEqual(
            [(method, include_raw) for _, method, include_raw in model.structured_schemas],
            [("json_schema", True), ("json_schema", True)],
        )
        self.assertEqual(model.structured_schemas[0][0], _gemini_provider_schema(QuizDraft))
        self.assertEqual(model.structured_schemas[1][0], _gemini_provider_schema(QuizVerification))

    def test_gemini_schema_sanitization_is_recursive_and_preserves_supported_structure(self):
        schema = {
            "type": "object",
            "properties": {
                # A property name matching a removed keyword must remain a property.
                "pattern": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 3,
                    "items": {
                        "anyOf": [
                            {"type": "string", "pattern": "^[A-F]$", "minLength": 1, "maxLength": 1},
                            {
                                "type": "object",
                                "minProperties": 1,
                                "maxProperties": 2,
                                "properties": {
                                    "answer": {"type": "string", "maxLength": 20},
                                },
                                "required": ["answer"],
                                "additionalProperties": False,
                            },
                        ],
                    },
                },
            },
            "required": ["pattern"],
            "additionalProperties": False,
        }

        sanitized = _sanitize_gemini_json_schema(schema)
        self.assertIn("pattern", sanitized["properties"])
        array_schema = sanitized["properties"]["pattern"]
        self.assertEqual((array_schema["minItems"], array_schema["maxItems"]), (1, 3))
        string_schema, object_schema = array_schema["items"]["anyOf"]
        self.assertEqual(string_schema, {"type": "string"})
        self.assertNotIn("minProperties", object_schema)
        self.assertNotIn("maxProperties", object_schema)
        self.assertNotIn("maxLength", object_schema["properties"]["answer"])
        self.assertEqual(object_schema["required"], ["answer"])
        self.assertIs(object_schema["additionalProperties"], False)
        self.assertEqual(sanitized["required"], ["pattern"])

        # The actual Pydantic schema has nested $defs; constraints there are
        # sanitized too before LangChain passes it to Gemini.
        provider_schema = _gemini_provider_schema(QuizDraft)
        choice_schema = provider_schema["$defs"]["QuizChoice"]["properties"]["id"]
        self.assertNotIn("pattern", choice_schema)
        self.assertNotIn("maxLength", provider_schema["properties"]["title"])

    def test_original_pydantic_constraints_still_reject_invalid_structured_data(self):
        invalid_question = _question()
        invalid_question["choices"][0]["id"] = "Z"
        invalid_payload = {"title": "Practice Quiz", "questions": [invalid_question]}
        with self.assertRaises(ValidationError):
            QuizDraft.model_validate(invalid_payload)
        with self.assertRaises(QuizGenerationError) as caught:
            _parse_json_response(
                {
                    "raw": AIMessage(content="private raw response"),
                    "parsed": invalid_payload,
                    "parsing_error": None,
                },
                QuizDraft,
                phase="generation",
            )
        self.assertEqual(caught.exception.category, "schema_validation")

    def test_installed_langchain_dict_schema_returns_a_validated_structured_result(self):
        model = ChatGoogleGenerativeAI(
            model="gemini-3.5-flash-lite",
            api_key="unit-test-placeholder",
            vertexai=False,
        )
        provider_schema = _gemini_provider_schema(QuizDraft)
        prepared = model._prepare_request(
            [HumanMessage(content="schema smoke test")],
            response_mime_type="application/json",
            response_json_schema=provider_schema,
        )
        self.assertEqual(prepared["config"].response_json_schema, provider_schema)

        structured_model = model.with_structured_output(
            provider_schema,
            method="json_schema",
            include_raw=True,
        )
        with patch.object(
            ChatGoogleGenerativeAI,
            "ainvoke",
            new=AsyncMock(return_value=AIMessage(content=_draft())),
        ):
            response = asyncio.run(
                structured_model.ainvoke([HumanMessage(content="Return a quiz")])
            )

        self.assertIsNone(response["parsing_error"])
        self.assertIsInstance(response["parsed"], dict)
        parsed = _parse_json_response(response, QuizDraft, phase="generation")
        self.assertIsInstance(parsed, QuizDraft)
        self.assertEqual(parsed.title, "Practice Quiz")

    def test_provider_error_logs_safe_status_and_redacted_message(self):
        class ProviderError(Exception):
            code = 400
            message = (
                "INVALID_ARGUMENT: unsupported schema keyword maxLength; "
                "api_key=AIza123456789012345678901234; 'PRIVATE PDF CONTENT'"
            )

        model = QueuedQuizModel([ProviderError("do not log this exception text")])
        tool = self._tool(model)
        with (
            selected_document_scope(None),
            self.assertLogs("rag.agent.quiz", level="WARNING") as logs,
            self.assertRaises(QuizGenerationError) as caught,
        ):
            asyncio.run(tool.ainvoke({
                "subject": "Python", "question_count": 1, "knowledge_source": "general"
            }))
        output = "\n".join(logs.output)
        self.assertEqual(caught.exception.category, "model_api")
        self.assertIn("provider_status=400", output)
        self.assertIn("unsupported schema keyword maxLength", output)
        self.assertNotIn("AIza123456789012345678901234", output)
        self.assertNotIn("PRIVATE PDF CONTENT", output)
        self.assertNotIn("do not log this exception text", output)
        self.assertEqual(len(model.seen_messages), 1)

    def test_native_structured_results_are_accepted_and_validated(self):
        draft = QuizDraft.model_validate_json(_draft())
        with self.assertLogs("rag.agent.quiz", level="WARNING") as logs:
            parsed = _parse_json_response(
                {
                    "raw": AIMessage(content="PRIVATE RAW OUTPUT"),
                    "parsed": draft,
                    "parsing_error": ValueError("private parser detail"),
                },
                QuizDraft,
                phase="generation",
            )
        self.assertEqual(parsed.title, "Practice Quiz")
        self.assertIn("exception=ValueError", "\n".join(logs.output))
        self.assertNotIn("PRIVATE RAW OUTPUT", "\n".join(logs.output))
        self.assertNotIn("private parser detail", "\n".join(logs.output))

        parsed_dict = _parse_json_response(
            {"title": "Practice Quiz", "questions": [draft.questions[0].model_dump()]},
            QuizDraft,
            phase="generation",
        )
        self.assertEqual(parsed_dict.title, "Practice Quiz")

        structured_dict = _parse_json_response(
            {
                "raw": AIMessage(content="private raw response"),
                "parsed": json.loads(_draft()),
                "parsing_error": None,
            },
            QuizDraft,
            phase="generation",
        )
        self.assertIsInstance(structured_dict, QuizDraft)
        self.assertEqual(structured_dict.questions[0].choices[0].id, "A")

    def test_pdf_quiz_reuses_scoped_rag_retrieval_and_server_citations(self):
        model = QueuedQuizModel(
            [_draft(_question(evidence_ids=["E1"])), _verification()]
        )
        doc = {
            "id": "doc-selected",
            "name": "Architecture.pdf",
            "status": "ready",
            "embedding_provider": "local",
        }
        store = Mock()
        store.get.return_value = doc
        tool = self._tool(model, lambda: store)
        chunks = [{"text": "A cache stores recently used data.", "page": 7}]

        with (
            patch.object(settings, "EMBEDDING_PROVIDER", "local"),
            patch("app.quiz_generation.rag.retrieve_chunks_for_document", return_value=chunks) as retrieve,
            selected_document_scope("doc-selected"),
        ):
            raw = asyncio.run(
                tool.ainvoke(
                    {
                        "subject": "Cache memory",
                        "question_count": 1,
                    }
                )
            )

        quiz = QuizPayload.model_validate_json(raw)
        self.assertEqual(quiz.source_type, "pdf")
        self.assertEqual(quiz.questions[0].sources[0].document_id, "doc-selected")
        self.assertEqual(quiz.questions[0].sources[0].document_name, "Architecture.pdf")
        self.assertEqual(quiz.questions[0].sources[0].page, 7)
        store.get.assert_called_once_with("doc-selected")
        retrieve.assert_called_once_with(doc, "Cache memory", 8)

    def test_tool_cannot_accept_a_caller_chosen_document_id(self):
        with self.assertRaises(ValidationError):
            QuizToolInput.model_validate(
                {"subject": "Python", "document_id": "arbitrary-document"}
            )

    def test_application_startup_registers_quiz_alongside_rag_search(self):
        previous_store = routes.store
        previous_chat_store = routes.chat_store
        previous_rag_chat_store = rag._chat_store
        registry = ToolRegistry()
        try:
            with tempfile.TemporaryDirectory() as directory:
                with (
                    patch.object(settings, "DATA_DIR", Path(directory)),
                    patch.object(routes, "agent_registry", registry),
                ):
                    routes.init_store()
                    self.assertIsNotNone(registry.get("rag_search"))
                    self.assertIsNotNone(registry.get("generate_quiz"))
        finally:
            routes.store = previous_store
            routes.chat_store = previous_chat_store
            rag._chat_store = previous_rag_chat_store

    def test_default_and_render_model_match_the_supported_flash_lite_model(self):
        repository_root = Path(__file__).resolve().parents[2]
        config = (repository_root / "backend" / "app" / "config.py").read_text(encoding="utf-8")
        render = (repository_root / "render.yaml").read_text(encoding="utf-8")
        self.assertIn('GEMINI_MODEL: str = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite")', config)
        self.assertRegex(
            render,
            r"key:\s*GEMINI_MODEL\s+value:\s*gemini-3\.5-flash-lite",
        )

    def test_question_count_limits_are_enforced(self):
        self.assertEqual(QuizToolInput.model_validate({"subject": "Python"}).question_count, 5)
        with self.assertRaises(ValidationError):
            QuizToolInput.model_validate({"subject": "Python", "question_count": 11})
        with self.assertRaises(ValidationError):
            QuizToolInput.model_validate({"subject": "Python", "question_count": 0})

    def test_explicit_quiz_requests_are_detected_without_forcing_information_questions(self):
        for question in (
            "Generate a 5-question general knowledge quiz about Python.",
            "Create a 5-question quiz.",
            "Make an interactive quiz.",
            "Generate a quiz using my selected PDF.",
            "Create a poll-form quiz.",
            "Generate 10 difficult multiple-choice questions from this PDF.",
            "Quiz me on Python lists.",
        ):
            with self.subTest(question=question):
                self.assertTrue(is_explicit_quiz_request(question))

        for question in (
            "What is a quiz?",
            "How do I build a quiz app in Python?",
            "Can you create a quiz app in Python?",
            "Do not generate a quiz for this question.",
            "Explain Python lists.",
        ):
            with self.subTest(question=question):
                self.assertFalse(is_explicit_quiz_request(question))

        self.assertEqual(
            explicit_quiz_source("Generate a general knowledge quiz about Python."),
            "general",
        )
        self.assertEqual(
            explicit_quiz_source("Generate a quiz using my selected PDF."),
            "pdf",
        )
        self.assertEqual(explicit_quiz_source("Generate a quiz about Python."), "auto")

    def test_explicit_quiz_forces_the_registered_tool_and_schema(self):
        registry = ToolRegistry()
        model = QueuedAgentModel([AIMessage(content="Quiz tool response")])
        controller = AgentController(registry, model_factory=lambda **_kwargs: model)
        registry.register(create_generate_quiz_tool(Mock(), lambda: model))

        with patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"), self.assertRaises(
            AgentExecutionError
        ):
            asyncio.run(
                controller.run_with_result("Generate a quiz about Python")
            )

        self.assertEqual(model.tool_choices, ["generate_quiz"])
        self.assertEqual(model.bound_tool_names, [["generate_quiz"]])
        self.assertEqual(len(model.seen_messages), 1)

    def test_installed_gemini_adapter_accepts_named_quiz_tool_choice(self):
        tool = create_generate_quiz_tool(Mock(), Mock())
        model = ChatGoogleGenerativeAI(
            model="gemini-3.5-flash-lite",
            api_key="test-key-not-used-for-binding",
        )

        bound = model.bind_tools([tool], tool_choice="generate_quiz")

        self.assertEqual(bound.kwargs["tool_choice"], "generate_quiz")
        declarations = bound.kwargs["tools"]
        self.assertEqual(declarations[0]["function"]["name"], "generate_quiz")
        self.assertIn(
            "question_types",
            declarations[0]["function"]["parameters"]["properties"],
        )

    def test_non_quiz_agent_question_keeps_automatic_tool_selection(self):
        model = QueuedAgentModel([AIMessage(content="A quiz is a knowledge check.")])
        controller = AgentController(model_factory=lambda **_kwargs: model)

        with patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"):
            result = asyncio.run(controller.run_with_result("What is a quiz?"))

        self.assertEqual(result.answer, "A quiz is a knowledge check.")
        self.assertEqual(model.tool_choices, [None])

    def test_explicit_quiz_reports_missing_runtime_registration(self):
        model_factory = Mock()
        controller = AgentController(ToolRegistry(), model_factory=model_factory)

        with patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"), self.assertRaises(
            AgentConfigurationError
        ) as caught:
            asyncio.run(controller.run_with_result("Make an interactive quiz"))

        self.assertIn("not registered", str(caught.exception))
        model_factory.assert_not_called()

    def test_agent_endpoint_never_returns_markdown_quiz_when_tool_was_not_called(self):
        registry = ToolRegistry()
        agent_model = QueuedAgentModel(
            [AIMessage(content="I can write a quiz directly in chat.")]
        )
        controller = AgentController(registry, model_factory=lambda **_kwargs: agent_model)
        registry.register(
            create_generate_quiz_tool(
                Mock(), lambda: controller.get_generation_model()
            )
        )
        app = FastAPI()
        app.include_router(routes.router)

        with (
            patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"),
            patch("app.routes.get_agent_controller", return_value=controller),
        ):
            response = TestClient(app).post(
                "/api/agent",
                json={"question": "Generate a 5-question general knowledge quiz about Python."},
            )

        self.assertEqual(response.status_code, 502)
        self.assertIn("did not start the interactive quiz", response.json()["detail"])
        self.assertNotIn("I can write a quiz", response.text)

    def test_explicit_quiz_tool_failures_do_not_fall_back_to_markdown(self):
        registry = ToolRegistry()
        agent_model = QueuedAgentModel(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "generate_quiz",
                            "args": {
                                "subject": "Python",
                                "question_count": 1,
                            },
                            "id": "quiz-timeout",
                            "type": "tool_call",
                        }
                    ],
                ),
                TimeoutError("private network detail"),
            ]
        )
        controller = AgentController(registry, model_factory=lambda **_kwargs: agent_model)
        registry.register(
            create_generate_quiz_tool(
                Mock(), lambda: controller.get_generation_model()
            )
        )

        with patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"), self.assertRaises(
            AgentExecutionError
        ) as caught:
            asyncio.run(
                controller.run_with_result(
                    "Generate a quiz about Python"
                )
            )

        self.assertIn("timed out", str(caught.exception))
        self.assertNotIn("private network detail", str(caught.exception))
        self.assertEqual(len(agent_model.seen_messages), 2)

    def test_explicit_quiz_gemini_api_error_is_actionable_and_redacted(self):
        registry = ToolRegistry()
        model = QueuedAgentModel([ConnectionError("private provider response body")])
        controller = AgentController(registry, model_factory=lambda **_kwargs: model)
        registry.register(create_generate_quiz_tool(Mock(), lambda: model))

        with patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"), self.assertRaises(
            AgentExecutionError
        ) as caught:
            asyncio.run(
                controller.run_with_result("Create an interactive quiz about Python")
            )

        self.assertIn("Gemini could not start quiz generation", str(caught.exception))
        self.assertNotIn("private provider response body", str(caught.exception))

    def test_explicit_quiz_invalid_tool_arguments_return_a_useful_error(self):
        registry = ToolRegistry()
        agent_model = QueuedAgentModel(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "generate_quiz",
                            "args": {"subject": "Python", "question_count": 99},
                            "id": "quiz-invalid-args",
                            "type": "tool_call",
                        }
                    ],
                )
            ]
        )
        controller = AgentController(registry, model_factory=lambda **_kwargs: agent_model)
        registry.register(
            create_generate_quiz_tool(
                Mock(), lambda: controller.get_generation_model()
            )
        )

        with patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"), self.assertRaises(
            AgentExecutionError
        ) as caught:
            asyncio.run(
                controller.run_with_result("Generate a quiz about Python")
            )

        self.assertIn("couldn't interpret the quiz options", str(caught.exception))
        self.assertEqual(len(agent_model.seen_messages), 1)

    def test_explicit_pdf_quiz_never_falls_back_to_general_knowledge_without_selection(self):
        registry = ToolRegistry()
        agent_model = QueuedAgentModel(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "generate_quiz",
                            "args": {"subject": "Chapter 2", "question_count": 5},
                            "id": "quiz-pdf-selection",
                            "type": "tool_call",
                        }
                    ],
                )
            ]
        )
        controller = AgentController(registry, model_factory=lambda **_kwargs: agent_model)
        document_store_provider = Mock()
        registry.register(
            create_generate_quiz_tool(
                document_store_provider,
                lambda: controller.get_generation_model(),
            )
        )

        with patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"), selected_document_scope(None), self.assertRaises(
            AgentExecutionError
        ) as caught:
            asyncio.run(
                controller.run_with_result("Generate a quiz using my selected PDF")
            )

        self.assertIn("Select a ready PDF", str(caught.exception))
        document_store_provider.assert_not_called()
        self.assertEqual(len(agent_model.seen_messages), 1)

    def test_single_select_requires_exactly_one_correct_choice(self):
        with self.assertRaises(ValidationError):
            QuizQuestionDraft.model_validate(
                _question("single_select", correct_choice_ids=["A", "B"])
            )

    def test_multiple_select_requires_correct_and_incorrect_choices(self):
        valid = QuizQuestionDraft.model_validate(
            _question("multiple_select", correct_choice_ids=["A", "B"])
        )
        self.assertEqual(valid.correct_choice_ids, ["A", "B"])
        with self.assertRaises(ValidationError):
            QuizQuestionDraft.model_validate(
                _question("multiple_select", correct_choice_ids=["A", "B", "C"])
            )

    def test_true_false_requires_two_labeled_choices_and_one_answer(self):
        valid = QuizQuestionDraft.model_validate(_question("true_false"))
        self.assertEqual(len(valid.choices), 2)
        with self.assertRaises(ValidationError):
            QuizQuestionDraft.model_validate(
                _question("true_false", correct_choice_ids=["A", "B"])
            )
        malformed = _question("true_false")
        malformed["choices"][0]["text"] = "Yes"
        with self.assertRaises(ValidationError):
            QuizQuestionDraft.model_validate(malformed)

    def test_malformed_generation_is_repaired_once_before_validation(self):
        malformed_model = QueuedQuizModel([
            {
                "raw": AIMessage(content="PRIVATE INVALID RESPONSE"),
                "parsed": None,
                "parsing_error": ValueError("private parser details"),
            },
            _draft(),
            _verification(),
        ])
        tool = self._tool(malformed_model)
        with selected_document_scope(None), self.assertLogs("rag.agent.quiz", level="WARNING") as logs:
            raw = asyncio.run(
                tool.ainvoke(
                    {"subject": "Python", "question_count": 1, "knowledge_source": "general"}
                )
            )
        self.assertEqual(QuizPayload.model_validate_json(raw).question_count, 1)
        self.assertEqual(len(malformed_model.seen_messages), 3)
        self.assertIn("Repair the previous response", malformed_model.seen_messages[1][0].content)
        repair_context = malformed_model.seen_messages[1][1].content
        self.assertIn('"previous_output": "PRIVATE INVALID RESPONSE"', repair_context)
        self.assertNotIn('"raw"', repair_context)
        self.assertNotIn("PRIVATE INVALID RESPONSE", "\n".join(logs.output))

    def test_failed_repair_returns_a_clear_final_category(self):
        model = QueuedQuizModel(["not json", "still not json"])
        tool = self._tool(model)
        with selected_document_scope(None), self.assertRaises(QuizGenerationError) as caught:
            asyncio.run(tool.ainvoke({"subject": "Python", "question_count": 1, "knowledge_source": "general"}))
        self.assertEqual(caught.exception.category, "repair_failed")
        self.assertIn("one repair attempt", str(caught.exception))
        self.assertEqual(len(model.seen_messages), 2)

    def test_malformed_verification_is_repaired_once(self):
        model = QueuedQuizModel([
            _draft(),
            {
                "raw": AIMessage(content="BAD VERIFICATION JSON"),
                "parsed": None,
                "parsing_error": ValueError("private verification parser detail"),
            },
            _verification(),
        ])
        tool = self._tool(model)
        with selected_document_scope(None):
            raw = asyncio.run(tool.ainvoke({
                "subject": "Python", "question_count": 1, "knowledge_source": "general"
            }))
        self.assertEqual(QuizPayload.model_validate_json(raw).question_count, 1)
        self.assertIn("Repair the previous response", model.seen_messages[2][0].content)
        repair_context = model.seen_messages[2][1].content
        self.assertIn('"previous_output": "BAD VERIFICATION JSON"', repair_context)
        self.assertNotIn('"raw"', repair_context)

    def test_parse_errors_distinguish_json_from_schema_failures(self):
        with self.assertRaises(QuizGenerationError) as malformed:
            _parse_json_response(
                {
                    "raw": AIMessage(content="not json"),
                    "parsed": None,
                    "parsing_error": ValueError("parser detail is deliberately not logged"),
                },
                QuizDraft,
                phase="generation",
            )
        self.assertEqual(malformed.exception.category, "json_syntax")

        bad_option_count = _question("true_false")
        bad_option_count["choices"].append({"id": "C", "text": "Maybe"})
        bad_option_count["choice_explanations"]["C"] = "This should not be an option."
        for payload in (
            {"title": "Missing questions"},
            {"title": "Bad type", "questions": [{**_question(), "type": "essay"}]},
            {"title": "Bad answer", "questions": [_question(correct_choice_ids=["Z"])]},
            {"title": "Bad options", "questions": [bad_option_count]},
        ):
            with self.subTest(payload=payload), self.assertRaises(QuizGenerationError) as schema_error:
                _parse_json_response(json.dumps(payload), QuizDraft, phase="generation")
            self.assertEqual(schema_error.exception.category, "schema_validation")

    def test_five_question_request_includes_each_requested_type(self):
        model = QueuedQuizModel([_mixed_five_question_draft(), _verification_for(5)])
        tool = self._tool(model)
        with selected_document_scope(None):
            raw = asyncio.run(tool.ainvoke({
                "subject": "Python",
                "question_count": 5,
                "question_types": ["single_select", "multiple_select", "true_false"],
                "knowledge_source": "general",
            }))
        quiz = QuizPayload.model_validate_json(raw)
        self.assertEqual(quiz.question_count, 5)
        self.assertEqual(
            {question.type for question in quiz.questions},
            {"single_select", "multiple_select", "true_false"},
        )

    def test_failed_answer_verification_is_rejected(self):
        mismatch_model = QueuedQuizModel([_draft(), _verification(["B"])])
        tool = self._tool(mismatch_model)
        with selected_document_scope(None), self.assertRaises(QuizGenerationError):
            asyncio.run(
                tool.ainvoke(
                    {"subject": "Python", "question_count": 1, "knowledge_source": "general"}
                )
            )

    def test_pdf_quiz_requires_evidence_from_the_selected_document(self):
        model = QueuedQuizModel([_draft(), _verification()])
        store = Mock()
        store.get.return_value = {
            "id": "doc-1",
            "name": "Notes.pdf",
            "status": "ready",
            "embedding_provider": "local",
        }
        tool = self._tool(model, lambda: store)
        with (
            patch.object(settings, "EMBEDDING_PROVIDER", "local"),
            patch("app.quiz_generation.rag.retrieve_chunks_for_document", return_value=[]),
            selected_document_scope("doc-1"),
            self.assertRaises(QuizGenerationError),
        ):
            asyncio.run(tool.ainvoke({"subject": "Missing topic", "knowledge_source": "pdf"}))
        self.assertEqual(len(model.seen_messages), 0)

    def test_registered_tool_returns_quiz_separately_without_answer_key_in_agent_history(self):
        registry = ToolRegistry()
        agent_model = QueuedAgentModel(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "generate_quiz",
                            "args": {
                                "subject": "Python lists",
                                "question_count": 1,
                            },
                            "id": "quiz-call",
                            "type": "tool_call",
                        }
                    ],
                ),
                AIMessage(content=_draft()),
                AIMessage(content=_verification()),
            ]
        )
        model_factory = Mock(return_value=agent_model)
        document_store_provider = Mock()
        controller = AgentController(registry, model_factory=model_factory)
        registry.register(
            create_generate_quiz_tool(
                document_store_provider,
                lambda: controller.get_generation_model(),
            )
        )
        with patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"), selected_document_scope("selected-doc"):
            result = asyncio.run(
                controller.run_with_result(
                    "Create a general knowledge quiz about Python lists"
                )
            )

        self.assertIn("Submit it below", result.answer)
        self.assertNotIn("Correct option", result.answer)
        self.assertEqual(result.quiz["source_type"], "general")
        self.assertEqual(result.quiz["questions"][0]["correct_choice_ids"], ["A"])
        document_store_provider.assert_not_called()
        self.assertEqual(len(agent_model.seen_messages), 3)
        self.assertEqual(agent_model.tool_choices, ["generate_quiz"])
        self.assertEqual(agent_model.bound_tool_names, [["generate_quiz"]])
        self.assertTrue(
            {"subject", "question_count", "difficulty", "question_types", "knowledge_source"}
            .issubset(agent_model.bound_tools[0].get_input_schema().model_fields)
        )
        model_factory.assert_called_once()


if __name__ == "__main__":
    unittest.main()
