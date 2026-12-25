"""Focused tests for page-level PDF OCR fallback."""
from pathlib import Path
import unittest
from unittest.mock import patch

from app.pdf_processing import extract_pages


class PdfOcrFallbackTests(unittest.TestCase):
    def test_only_pages_with_insufficient_text_are_sent_to_ocr(self):
        class FakePage:
            def __init__(self, text):
                self.text = text

            def extract_text(self):
                return self.text

        class FakeReader:
            is_encrypted = False
            pages = [
                FakePage(""),
                FakePage("Selectable text from this page. " * 4),
            ]

        with (
            patch("app.pdf_processing.PdfReader", return_value=FakeReader()),
            patch(
                "app.pdf_processing._ocr_missing_pages",
                return_value={0: "Recognized Amharic and English text " * 4},
            ) as run_ocr,
        ):
            pages = extract_pages(Path("mixed.pdf"))

        run_ocr.assert_called_once_with(
            Path("mixed.pdf"), [0], 2, on_page_processed=None
        )
        self.assertEqual([number for number, _ in pages], [1, 2])
        self.assertIn("Recognized Amharic", pages[0][1])
        self.assertIn("Selectable text", pages[1][1])

    def test_readable_text_pages_do_not_trigger_ocr(self):
        class FakePage:
            def extract_text(self):
                return "Readable selectable text. " * 5

        class FakeReader:
            is_encrypted = False
            pages = [FakePage(), FakePage()]

        with (
            patch("app.pdf_processing.PdfReader", return_value=FakeReader()),
            patch("app.pdf_processing._ocr_missing_pages") as run_ocr,
        ):
            pages = extract_pages(Path("text.pdf"))

        run_ocr.assert_not_called()
        self.assertEqual(len(pages), 2)

    def test_progress_callback_runs_as_pages_finish_during_ocr(self):
        class FakePage:
            def __init__(self, text):
                self.text = text

            def extract_text(self):
                return self.text

        class FakeReader:
            is_encrypted = False
            pages = [FakePage(""), FakePage("Readable selectable text. " * 4)]

        reported = []

        def fake_ocr(path, page_indexes, total_pages, on_page_processed=None):
            if on_page_processed:
                on_page_processed(1, total_pages)
                on_page_processed(2, total_pages)
            return {0: "Recognized OCR content " * 4}

        with (
            patch("app.pdf_processing.PdfReader", return_value=FakeReader()),
            patch("app.pdf_processing._ocr_missing_pages", side_effect=fake_ocr),
        ):
            extract_pages(
                Path("mixed.pdf"),
                on_page_processed=lambda completed, total: reported.append((completed, total)),
            )

        self.assertEqual(reported, [(1, 2), (2, 2)])

    def test_short_but_nonempty_ocr_result_is_accepted(self):
        class FakePage:
            def extract_text(self):
                return ""

        class FakeReader:
            is_encrypted = False
            pages = [FakePage()]

        with (
            patch("app.pdf_processing.PdfReader", return_value=FakeReader()),
            patch(
                "app.pdf_processing._ocr_missing_pages",
                return_value={0: "ይህ የአማርኛ ጽሑፍ ነው።"},
            ),
        ):
            pages = extract_pages(Path("amharic-scan.pdf"))

        self.assertEqual(len(pages), 1)
        self.assertIn("ይህ", pages[0][1])


if __name__ == "__main__":
    unittest.main()
