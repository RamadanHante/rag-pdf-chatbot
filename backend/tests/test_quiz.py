"""Focused tests for structured Agent Mode quiz generation."""
import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from langchain_core.messages import AIMessage
from pydantic import ValidationError

from app.agent_controller import AgentController, ToolRegistry
from app import rag, routes
from app.config import settings
from app.quiz_generation import (
    QuizGenerationError,
    QuizQuestionDraft,
    QuizToolInput,
    QuizPayload,
    create_generate_quiz_tool,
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


class QueuedQuizModel:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.seen_messages = []

    async def ainvoke(self, messages):
        self.seen_messages.append(messages)
        response = next(self.responses)
        return AIMessage(content=response)


class QueuedAgentModel:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.seen_messages = []

    def bind_tools(self, _tools):
        return self

    async def ainvoke(self, messages):
        self.seen_messages.append(list(messages))
        return next(self.responses)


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

    def test_question_count_limits_are_enforced(self):
        self.assertEqual(QuizToolInput.model_validate({"subject": "Python"}).question_count, 5)
        with self.assertRaises(ValidationError):
            QuizToolInput.model_validate({"subject": "Python", "question_count": 11})
        with self.assertRaises(ValidationError):
            QuizToolInput.model_validate({"subject": "Python", "question_count": 0})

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

    def test_malformed_generation_and_failed_answer_verification_are_rejected(self):
        malformed_model = QueuedQuizModel(["not json"])
        tool = self._tool(malformed_model)
        with selected_document_scope(None), self.assertRaises(QuizGenerationError):
            asyncio.run(
                tool.ainvoke(
                    {"subject": "Python", "question_count": 1, "knowledge_source": "general"}
                )
            )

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
                                "knowledge_source": "general",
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
        controller = AgentController(
            registry,
            model_factory=model_factory,
        )
        registry.register(
            create_generate_quiz_tool(
                Mock(), lambda: controller.get_generation_model()
            )
        )

        with patch.object(settings, "GEMINI_API_KEY", "test-quiz-key"), selected_document_scope(None):
            result = asyncio.run(controller.run_with_result("Create a quiz about Python lists"))

        self.assertIn("Submit it below", result.answer)
        self.assertNotIn("Correct option", result.answer)
        self.assertEqual(result.quiz["source_type"], "general")
        self.assertEqual(result.quiz["questions"][0]["correct_choice_ids"], ["A"])
        self.assertEqual(len(agent_model.seen_messages), 3)
        model_factory.assert_called_once()


if __name__ == "__main__":
    unittest.main()
