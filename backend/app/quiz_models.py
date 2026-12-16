"""Request and response models for quiz generation."""
from typing import Annotated, Literal, Union

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    field_validator,
    model_validator,
)


QuizSourceType = Literal["general", "selected_pdf"]
QuizQuestionType = Literal["single_choice", "true_false", "multiple_select"]


def _trim_nonempty(value: str) -> str:
    value = value.strip()
    if not value:
        raise ValueError("must not be empty")
    return value


class QuizRequest(BaseModel):
    """Quiz-generation options; selected document identity comes from request context."""

    model_config = ConfigDict(extra="forbid")

    source: QuizSourceType
    topic: str | None = Field(default=None, min_length=1, max_length=200)
    question_count: int = Field(default=5, ge=1, le=10)
    difficulty: Literal["easy", "medium", "hard"] = "medium"
    question_type: QuizQuestionType = "single_choice"

    @field_validator("topic")
    @classmethod
    def trim_topic(cls, value: str | None) -> str | None:
        return _trim_nonempty(value) if value is not None else None

    @model_validator(mode="after")
    def require_general_topic(self) -> "QuizRequest":
        if self.source == "general" and self.topic is None:
            raise ValueError("topic is required for a general-knowledge quiz")
        return self


class GeneralQuizSource(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["general"]
    topic: str = Field(min_length=1, max_length=200)

    @field_validator("topic")
    @classmethod
    def trim_topic(cls, value: str) -> str:
        return _trim_nonempty(value)


class SelectedPdfQuizSource(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["selected_pdf"]
    document_id: str = Field(min_length=1, max_length=100)
    document_name: str = Field(min_length=1, max_length=200)

    @field_validator("document_id", "document_name")
    @classmethod
    def trim_metadata(cls, value: str) -> str:
        return _trim_nonempty(value)


QuizSource = Annotated[
    Union[GeneralQuizSource, SelectedPdfQuizSource],
    Field(discriminator="type"),
]


class QuizChoice(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=40)
    text: str = Field(min_length=1, max_length=500)

    @field_validator("id", "text")
    @classmethod
    def trim_choice_text(cls, value: str) -> str:
        return _trim_nonempty(value)


class QuizQuestionBase(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=100)
    prompt: str = Field(min_length=1, max_length=1000)
    explanation: str = Field(min_length=1, max_length=2000)
    source_pages: list[StrictInt] = Field(default_factory=list, max_length=20)

    @field_validator("id", "prompt", "explanation")
    @classmethod
    def trim_question_text(cls, value: str) -> str:
        return _trim_nonempty(value)

    @field_validator("source_pages")
    @classmethod
    def validate_source_pages(cls, pages: list[int]) -> list[int]:
        if any(page < 1 for page in pages):
            raise ValueError("source page numbers must be positive")
        if len(pages) != len(set(pages)):
            raise ValueError("source page numbers must be unique")
        return pages


def _validate_choice_answers(
    choices: list[QuizChoice], answers: list[str]
) -> None:
    choice_ids = [choice.id for choice in choices]
    if len(choice_ids) != len(set(choice_ids)):
        raise ValueError("choice IDs must be unique")
    choice_texts = [choice.text.casefold() for choice in choices]
    if len(choice_texts) != len(set(choice_texts)):
        raise ValueError("choice text must be unique")
    if len(answers) != len(set(answers)):
        raise ValueError("correct answers must be unique")
    if any(answer not in choice_ids for answer in answers):
        raise ValueError("correct answers must refer to declared choices")


class SingleChoiceQuestion(QuizQuestionBase):
    type: Literal["single_choice"]
    choices: list[QuizChoice] = Field(min_length=2, max_length=6)
    correct_answer: str = Field(min_length=1, max_length=40)

    @model_validator(mode="after")
    def validate_answer(self) -> "SingleChoiceQuestion":
        _validate_choice_answers(self.choices, [self.correct_answer])
        return self


class MultipleSelectQuestion(QuizQuestionBase):
    type: Literal["multiple_select"]
    choices: list[QuizChoice] = Field(min_length=2, max_length=6)
    correct_answer: list[str] = Field(min_length=1, max_length=6)

    @model_validator(mode="after")
    def validate_answers(self) -> "MultipleSelectQuestion":
        _validate_choice_answers(self.choices, self.correct_answer)
        return self


class TrueFalseQuestion(QuizQuestionBase):
    type: Literal["true_false"]
    correct_answer: StrictBool


QuizQuestion = Annotated[
    Union[SingleChoiceQuestion, MultipleSelectQuestion, TrueFalseQuestion],
    Field(discriminator="type"),
]


class QuizResponse(BaseModel):
    """Validated quiz payload suitable for an interactive frontend."""

    model_config = ConfigDict(extra="forbid")

    title: str = Field(min_length=1, max_length=200)
    source: QuizSource
    questions: list[QuizQuestion] = Field(min_length=1, max_length=10)

    @field_validator("title")
    @classmethod
    def trim_title(cls, value: str) -> str:
        return _trim_nonempty(value)

    @model_validator(mode="after")
    def validate_questions(self) -> "QuizResponse":
        question_ids = [question.id for question in self.questions]
        if len(question_ids) != len(set(question_ids)):
            raise ValueError("question IDs must be unique")
        if isinstance(self.source, GeneralQuizSource) and any(
            question.source_pages for question in self.questions
        ):
            raise ValueError("general-knowledge questions cannot reference PDF pages")
        return self
