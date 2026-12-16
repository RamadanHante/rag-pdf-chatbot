"""Tests for the deterministic Agent Mode calculator."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.calculator import (
    MAX_OUTPUT_LENGTH,
    CalculatorError,
    evaluate_expression,
)


class CalculatorArithmeticTests(unittest.TestCase):
    def test_arithmetic_and_operator_precedence(self):
        self.assertEqual(evaluate_expression("2 + 3 * 4"), "Result: 14")
        self.assertEqual(evaluate_expression("2 ** 3 ** 2"), "Result: 512")
        self.assertEqual(evaluate_expression("-3 + 8 / 2"), "Result: 1")

    def test_parentheses_and_decimal_numbers(self):
        self.assertEqual(evaluate_expression("(2 + 3) * 4"), "Result: 20")
        self.assertEqual(evaluate_expression("0.1 + 0.2"), "Result: 0.3")

    def test_numeric_literals_preserve_underflow_and_decimal_precision(self):
        self.assertEqual(evaluate_expression("1e-1000"), "Result: 1e-1000")
        self.assertEqual(
            evaluate_expression("1e-1000 + 1e-1000"),
            "Result: 2e-1000",
        )
        self.assertEqual(
            evaluate_expression("0.123456789012345678901234567890123456789"),
            "Result: 0.123456789012345678901234567890123456789",
        )

    def test_percentages_and_percentage_change(self):
        self.assertEqual(evaluate_expression("percent_of(15, 240)"), "Result: 36")
        self.assertEqual(evaluate_expression("percent_change(80, 100)"), "Result: 25")
        self.assertEqual(evaluate_expression("percent_change(100, 80)"), "Result: -20")
        self.assertEqual(evaluate_expression("percent_change(-100, -50)"), "Result: -50")
        with self.assertRaisesRegex(CalculatorError, "starting value is zero"):
            evaluate_expression("percent_change(0, 10)")

    def test_average_of_list_and_variadic_values(self):
        self.assertEqual(evaluate_expression("average([2, 4, 6])"), "Result: 4")
        self.assertEqual(evaluate_expression("average(1.5, 2.5)"), "Result: 2")
        with self.assertRaisesRegex(CalculatorError, "at least one"):
            evaluate_expression("average([])")
        with self.assertRaisesRegex(CalculatorError, "at most 100"):
            evaluate_expression(f"average([{','.join(['1'] * 101)}])")

    def test_length_mass_and_temperature_conversions(self):
        cases = {
            'convert(1, "km", "m")': "Result: 1000 m",
            'convert(12, "inches", "feet")': "Result: 1 feet",
            'convert(1000, "mg", "g")': "Result: 1 g",
            'convert(1, "tonnes", "pounds")': "Result: 2204.622621848775807229738013 pounds",
            'convert(0, "Celsius", "fahrenheit")': "Result: 32 fahrenheit",
            'convert(32, "F", "C")': "Result: 0 C",
            'convert(0, "celsius", "kelvin")': "Result: 273.15 kelvin",
        }
        for expression, expected in cases.items():
            with self.subTest(expression=expression):
                self.assertEqual(evaluate_expression(expression), expected)

    def test_conversions_reject_unknown_and_incompatible_units(self):
        with self.assertRaisesRegex(CalculatorError, "different dimensions"):
            evaluate_expression('convert(2, "km", "kg")')
        with self.assertRaisesRegex(CalculatorError, "Unknown conversion unit"):
            evaluate_expression('convert(2, "parsec", "m")')
        with self.assertRaisesRegex(CalculatorError, "absolute zero"):
            evaluate_expression('convert(-300, "celsius", "kelvin")')


class CalculatorEquationTests(unittest.TestCase):
    def test_solves_supported_linear_equations(self):
        cases = {
            'solve_linear("2*x + 3 = 11")': "Solution: x = 4",
            'solve_linear("x - 5 = 0")': "Solution: x = 5",
            'solve_linear("2*(x + 1) = 10")': "Solution: x = 4",
            'solve_linear("2*x + 1 = x + 5")': "Solution: x = 4",
            'solve_linear("x = x")': "Every real value of x is a solution.",
            'solve_linear("x + 1 = x")': "The equation has no solution.",
            'solve_linear("x = 1e-1000")': "Solution: x = 1e-1000",
        }
        for expression, expected in cases.items():
            with self.subTest(expression=expression):
                self.assertEqual(evaluate_expression(expression), expected)

    def test_rejects_nonlinear_multiple_variable_and_invalid_equations(self):
        invalid_equations = (
            ("x*x = 4", "Nonlinear"),
            ("x*y = 4", "unsupported syntax"),
            ("x = 1 = 2", "exactly one"),
            ("x**2 = 4", "unsupported syntax"),
            ("x/(x + 1) = 2", "variable cannot be used as a divisor"),
        )
        for equation, error in invalid_equations:
            with self.subTest(equation=equation):
                expression = f"solve_linear({equation!r})"
                with self.assertRaisesRegex(CalculatorError, error):
                    evaluate_expression(expression)

    def test_equation_parser_enforces_size_and_syntax_limits(self):
        with self.assertRaisesRegex(CalculatorError, "too deeply"):
            evaluate_expression(
                'solve_linear("' + "(" * 25 + "x" + ")" * 25 + " = 1\")"
            )
        with self.assertRaisesRegex(CalculatorError, "unsupported syntax"):
            evaluate_expression('solve_linear("__import__(x) = 1")')


class CalculatorSafetyTests(unittest.TestCase):
    def test_division_by_zero_and_invalid_exponents(self):
        with self.assertRaisesRegex(CalculatorError, "Division by zero"):
            evaluate_expression("1 / 0")
        with self.assertRaisesRegex(CalculatorError, "whole numbers"):
            evaluate_expression("4 ** 0.5")
        with self.assertRaisesRegex(CalculatorError, "whole numbers"):
            evaluate_expression("2 ** 101")
        with self.assertRaisesRegex(CalculatorError, "Division by zero"):
            evaluate_expression("0 ** -1")

    def test_unknown_functions_and_rejected_ast_nodes(self):
        for expression in (
            "sqrt(4)",
            "abs(-2)",
            "1 % 2",
            "(lambda: 1)()",
            "[value for value in (1, 2)]",
            "(1).__class__",
            "__import__('os').system('echo unsafe')",
        ):
            with self.subTest(expression=expression):
                with self.assertRaises(CalculatorError):
                    evaluate_expression(expression)

    def test_malformed_and_hostile_inputs_are_rejected(self):
        for expression in ("", "1 +", "1; 2", "x + 1", "True + 1"):
            with self.subTest(expression=expression):
                with self.assertRaises(CalculatorError):
                    evaluate_expression(expression)

    def test_expression_ast_and_numeric_limits(self):
        with self.assertRaisesRegex(CalculatorError, "length"):
            evaluate_expression("1" * 513)
        with self.assertRaisesRegex(CalculatorError, "nested too deeply"):
            evaluate_expression("(" * 25 + "1" + ")" * 25)
        large_tree = "1"
        for _ in range(6):
            large_tree = f"({large_tree}+{large_tree})"
        with self.assertRaisesRegex(CalculatorError, "too many parts"):
            evaluate_expression(large_tree)
        with self.assertRaisesRegex(CalculatorError, "numeric result exceeds"):
            evaluate_expression("1e100 * 10")
        with self.assertRaisesRegex(CalculatorError, "numeric exponent"):
            evaluate_expression("1e9999")

    def test_decimal_exponent_limits_apply_to_arithmetic_and_equations(self):
        for expression in (
            "1e1001",
            "1e-1001",
            'solve_linear("x = 1e1001")',
            'solve_linear("x = 1e-1001")',
        ):
            with self.subTest(expression=expression):
                with self.assertRaisesRegex(CalculatorError, "numeric exponent"):
                    evaluate_expression(expression)

    def test_scientific_literal_exponent_regex_boundaries(self):
        self.assertEqual(evaluate_expression("1e-1000"), "Result: 1e-1000")
        for expression in ("1e1001", "1e-1001", "1e9999"):
            with self.subTest(expression=expression):
                with self.assertRaisesRegex(CalculatorError, "numeric exponent"):
                    evaluate_expression(expression)

    def test_output_is_length_bounded_and_small_values_use_scientific_notation(self):
        small_result = evaluate_expression("1e-1000")
        self.assertEqual(small_result, "Result: 1e-1000")
        self.assertLessEqual(len(small_result), MAX_OUTPUT_LENGTH)
        self.assertLessEqual(
            len(evaluate_expression('convert(1e-997, "m", "km")')),
            MAX_OUTPUT_LENGTH,
        )
        with self.assertRaisesRegex(CalculatorError, "output length"):
            evaluate_expression("0." + "1" * 150)

    def test_non_finite_results_are_rejected(self):
        with self.assertRaisesRegex(CalculatorError, "numeric exponent"):
            evaluate_expression("1e9999")
        with self.assertRaisesRegex(CalculatorError, "numeric exponent"):
            evaluate_expression("1e9999 + 1")
        with self.assertRaisesRegex(CalculatorError, "Unsupported numeric literal"):
            evaluate_expression("0x10")


if __name__ == "__main__":
    unittest.main()
