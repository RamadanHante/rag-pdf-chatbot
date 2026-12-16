"""Validation tests for quiz request and response models."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from pydantic import ValidationError

from app.quiz_models import QuizRequest, QuizResponse


def _choice(choice_id: str, text: str) -> dict[str, str]:
    return {"id": choice_id, "text": text}


def _question(
    question_id: str = "q1",
    *,
    question_type: str = "single_choice",
    source_pages: list[int] | None = None,
) -> dict:
    question = {
        "id": question_id,
        "type": question_type,
        "prompt": "Which planet is known as the Red Planet?",
        "explanation": "Mars appears red because of iron oxide on its surface.",
        "source_pages": source_pages or [],
        "choices": [
            _choice("mars", "Mars"),
            _choice("venus", "Venus"),
            _choice("jupiter", "Jupiter"),
        ],
        "correct_answer": "mars",
    }
    return question


def _valid_quiz(questions: list[dict] | None = None, source: dict | None = None) -> dict:
    return {
        "title": "A short science quiz",
        "source": source or {"type": "general", "topic": "the Solar System"},
        "questions": questions if questions is not None else [
            _question("q1"),
            {
                **_question("q2", question_type="multiple_select"),
                "prompt": "Which are inner planets?",
                "correct_answer": ["mars", "venus"],
            },
            {
                "id": "q3",
                "type": "true_false",
                "prompt": "Jupiter is a gas giant.",
                "correct_answer": True,
                "explanation": "Jupiter is primarily composed of hydrogen and helium.",
            },
        ],
    }


class QuizRequestTests(unittest.TestCase):
    def test_valid_general_quiz_request(self):
        request = QuizRequest(source="general", topic="  photosynthesis  ")

        self.assertEqual(request.topic, "photosynthesis")
        self.assertEqual(request.question_count, 5)
        self.assertEqual(request.difficulty, "medium")
        self.assertEqual(request.question_type, "single_choice")

    def test_request_accepts_each_supported_question_type(self):
        for question_type in ("single_choice", "true_false", "multiple_select"):
            with self.subTest(question_type=question_type):
                request = QuizRequest(
                    source="general",
                    topic="photosynthesis",
                    question_type=question_type,
                )
                self.assertEqual(request.question_type, question_type)

    def test_request_accepts_question_counts_from_one_through_ten(self):
        for question_count in (1, 7, 8, 9, 10):
            with self.subTest(question_count=question_count):
                request = QuizRequest(
                    source="general",
                    topic="photosynthesis",
                    question_count=question_count,
                )
                self.assertEqual(request.question_count, question_count)

    def test_valid_selected_pdf_request_does_not_need_a_document_id(self):
        request = QuizRequest(
            source="selected_pdf",
            topic="chapter two",
            question_count=8,
            difficulty="hard",
        )
        whole_document_request = QuizRequest(source="selected_pdf")

        self.assertEqual(request.source, "selected_pdf")
        self.assertEqual(request.topic, "chapter two")
        self.assertFalse(hasattr(request, "document_id"))
        self.assertIsNone(whole_document_request.topic)

    def test_general_quiz_requires_a_nonempty_topic(self):
        for payload in (
            {"source": "general"},
            {"source": "general", "topic": "   "},
        ):
            with self.subTest(payload=payload), self.assertRaises(ValidationError):
                QuizRequest.model_validate(payload)

    def test_request_rejects_invalid_source_settings_and_document_ids(self):
        invalid_payloads = (
            {"source": "all_documents", "topic": "science"},
            {"source": "selected_pdf", "question_count": 0},
            {"source": "selected_pdf", "question_count": 11},
            {"source": "selected_pdf", "difficulty": "expert"},
            {"source": "selected_pdf", "question_type": "mixed"},
            {"source": "selected_pdf", "document_id": "untrusted-id"},
        )

        for payload in invalid_payloads:
            with self.subTest(payload=payload), self.assertRaises(ValidationError):
                QuizRequest.model_validate(payload)


class QuizResponseTests(unittest.TestCase):
    def test_response_accepts_one_question(self):
        quiz = QuizResponse.model_validate(
            _valid_quiz(questions=[_question("q1")])
        )

        self.assertEqual(len(quiz.questions), 1)

    def test_valid_single_choice_multiple_select_and_true_false_questions(self):
        quiz = QuizResponse.model_validate(_valid_quiz())

        self.assertEqual(
            [question.type for question in quiz.questions],
            ["single_choice", "multiple_select", "true_false"],
        )
        self.assertEqual(quiz.questions[0].correct_answer, "mars")
        self.assertEqual(quiz.questions[1].correct_answer, ["mars", "venus"])
        self.assertIs(quiz.questions[2].correct_answer, True)

    def test_valid_selected_pdf_source_and_page_references(self):
        quiz = QuizResponse.model_validate(
            _valid_quiz(
                source={
                    "type": "selected_pdf",
                    "document_id": "doc-123",
                    "document_name": "biology.pdf",
                },
                questions=[
                    _question("q1", source_pages=[2, 3]),
                    {
                        **_question("q2", question_type="multiple_select", source_pages=[4]),
                        "correct_answer": ["mars", "venus"],
                    },
                    {
                        "id": "q3",
                        "type": "true_false",
                        "prompt": "The chapter describes photosynthesis.",
                        "correct_answer": True,
                        "explanation": "This is stated in the selected PDF.",
                    },
                ],
            )
        )

        self.assertEqual(quiz.source.document_id, "doc-123")
        self.assertEqual(quiz.questions[0].source_pages, [2, 3])

    def test_title_and_question_text_must_not_be_blank(self):
        invalid_quiz = _valid_quiz()
        invalid_quiz["title"] = "   "
        with self.assertRaises(ValidationError):
            QuizResponse.model_validate(invalid_quiz)

        invalid_question = _valid_quiz()
        invalid_question["questions"][0]["prompt"] = "  "
        with self.assertRaises(ValidationError):
            QuizResponse.model_validate(invalid_question)

    def test_question_ids_must_be_unique(self):
        questions = _valid_quiz()["questions"]
        questions[1]["id"] = "q1"

        with self.assertRaises(ValidationError):
            QuizResponse.model_validate(_valid_quiz(questions=questions))

    def test_unknown_question_type_is_rejected(self):
        questions = _valid_quiz()["questions"]
        questions[0]["type"] = "matching"

        with self.assertRaises(ValidationError):
            QuizResponse.model_validate(_valid_quiz(questions=questions))

    def test_single_choice_requires_distinct_choices_and_a_declared_answer(self):
        invalid_choice_sets = (
            [_choice("same", "First"), _choice("same", "Second")],
            [_choice("only", "One")],
            [_choice("a", " "), _choice("b", "Two")],
            [_choice("a", "Mars"), _choice("b", "mars")],
        )
        for choices in invalid_choice_sets:
            question = _question()
            question["choices"] = choices
            with self.subTest(choices=choices), self.assertRaises(ValidationError):
                QuizResponse.model_validate(
                    _valid_quiz(questions=[question, _question("q2"), _question("q3")])
                )

        question = _question()
        question["correct_answer"] = "not-a-choice"
        with self.assertRaises(ValidationError):
            QuizResponse.model_validate(_valid_quiz(questions=[question, _question("q2"), _question("q3")]))

    def test_multiple_select_requires_unique_declared_answers(self):
        for answers in ([], ["mars", "mars"], ["not-a-choice"]):
            question = _question("q1", question_type="multiple_select")
            question["correct_answer"] = answers
            with self.subTest(answers=answers), self.assertRaises(ValidationError):
                QuizResponse.model_validate(
                    _valid_quiz(questions=[question, _question("q2"), _question("q3")])
                )

    def test_true_false_answer_must_be_a_boolean_and_needs_no_choices(self):
        question = {
            "id": "q1",
            "type": "true_false",
            "prompt": "The Earth orbits the Sun.",
            "correct_answer": "true",
            "explanation": "Earth orbits the Sun.",
        }
        with self.assertRaises(ValidationError):
            QuizResponse.model_validate(
                _valid_quiz(questions=[question, _question("q2"), _question("q3")])
            )

        question["correct_answer"] = False
        quiz = QuizResponse.model_validate(
            _valid_quiz(questions=[question, _question("q2"), _question("q3")])
        )
        self.assertIs(quiz.questions[0].correct_answer, False)

    def test_source_page_numbers_must_be_positive_unique_integers(self):
        for pages in ([0], [-1], [2, 2], [True]):
            question = _question("q1", source_pages=pages)
            with self.subTest(pages=pages), self.assertRaises(ValidationError):
                QuizResponse.model_validate(
                    _valid_quiz(
                        source={
                            "type": "selected_pdf",
                            "document_id": "doc-123",
                            "document_name": "biology.pdf",
                        },
                        questions=[question, _question("q2"), _question("q3")],
                    )
                )

    def test_general_quiz_cannot_include_pdf_page_references(self):
        questions = _valid_quiz()["questions"]
        questions[0]["source_pages"] = [1]

        with self.assertRaises(ValidationError):
            QuizResponse.model_validate(_valid_quiz(questions=questions))


if __name__ == "__main__":
    unittest.main()
