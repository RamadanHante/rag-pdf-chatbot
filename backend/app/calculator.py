"""Safe, deterministic calculator tool for Agent Mode."""
import ast
import re
from decimal import Decimal, DecimalException, localcontext
from typing import TYPE_CHECKING

from langchain_core.tools import tool
from pydantic import BaseModel, ConfigDict, Field

if TYPE_CHECKING:
    from langchain_core.tools import BaseTool

MAX_EXPRESSION_LENGTH = 512
MAX_AST_NODES = 128
MAX_AST_DEPTH = 20
MAX_ARGUMENTS = 100
MAX_EXPONENT = 100
MAX_NUMERIC_MAGNITUDE = Decimal("1e100")
MAX_DECIMAL_EXPONENT = 1000
MAX_OUTPUT_LENGTH = 128

_NUMERIC_LITERAL = re.compile(
    r"(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?"
)

_ALLOWED_AST_NODES = (
    ast.Expression,
    ast.Constant,
    ast.BinOp,
    ast.UnaryOp,
    ast.Call,
    ast.Name,
    ast.Load,
    ast.Add,
    ast.Sub,
    ast.Mult,
    ast.Div,
    ast.Pow,
    ast.UAdd,
    ast.USub,
    ast.List,
    ast.Tuple,
)

_LENGTH_UNITS = {
    "mm": Decimal("0.001"),
    "cm": Decimal("0.01"),
    "m": Decimal("1"),
    "km": Decimal("1000"),
    "in": Decimal("0.0254"),
    "inch": Decimal("0.0254"),
    "inches": Decimal("0.0254"),
    "ft": Decimal("0.3048"),
    "foot": Decimal("0.3048"),
    "feet": Decimal("0.3048"),
    "mi": Decimal("1609.344"),
    "mile": Decimal("1609.344"),
    "miles": Decimal("1609.344"),
}
_MASS_UNITS = {
    "mg": Decimal("0.000001"),
    "g": Decimal("0.001"),
    "kg": Decimal("1"),
    "tonne": Decimal("1000"),
    "tonnes": Decimal("1000"),
    "lb": Decimal("0.45359237"),
    "lbs": Decimal("0.45359237"),
    "pound": Decimal("0.45359237"),
    "pounds": Decimal("0.45359237"),
}
_TEMPERATURE_UNITS = {
    "c": "celsius",
    "celsius": "celsius",
    "f": "fahrenheit",
    "fahrenheit": "fahrenheit",
    "k": "kelvin",
    "kelvin": "kelvin",
}


class CalculatorError(ValueError):
    """Raised for invalid or unsupported calculator input."""


class CalculatorInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expression: str = Field(
        min_length=1,
        max_length=MAX_EXPRESSION_LENGTH,
        description=(
            "A supported arithmetic expression or function call. Examples: "
            "2 * (3 + 4), percent_of(percent, value), "
            "percent_change(starting_value, ending_value), average([2, 4, 6]), "
            'convert(5, "km", "m"), solve_linear("2*x + 3 = 11").'
        ),
    )


def _checked(value: Decimal) -> Decimal:
    if not value.is_finite():
        raise CalculatorError("The calculation must produce a finite number.")
    if value and abs(value.adjusted()) > MAX_DECIMAL_EXPONENT:
        raise CalculatorError("The numeric exponent exceeds the supported limit.")
    if abs(value) > MAX_NUMERIC_MAGNITUDE:
        raise CalculatorError("The numeric result exceeds the supported limit.")
    return value


def _format_decimal(value: Decimal, max_length: int) -> str:
    value = _checked(value)
    if value == 0:
        return "0"

    sign, digits, exponent = value.as_tuple()
    digit_count = len(digits)
    while digit_count > 1 and digits[digit_count - 1] == 0:
        digit_count -= 1
        exponent += 1

    sign_text = "-" if sign else ""
    adjusted_exponent = exponent + digit_count - 1
    if exponent >= 0:
        fixed_length = len(sign_text) + digit_count + exponent
    else:
        decimal_position = digit_count + exponent
        if decimal_position > 0:
            fixed_length = len(sign_text) + digit_count + 1
        else:
            fixed_length = len(sign_text) + 2 - decimal_position + digit_count

    if fixed_length <= max_length:
        coefficient = "".join(str(digit) for digit in digits[:digit_count])
        if exponent >= 0:
            return f"{sign_text}{coefficient}{'0' * exponent}"
        decimal_position = digit_count + exponent
        if decimal_position > 0:
            return (
                f"{sign_text}{coefficient[:decimal_position]}."
                f"{coefficient[decimal_position:]}"
            )
        return f"{sign_text}0.{'0' * -decimal_position}{coefficient}"

    exponent_text = str(adjusted_exponent)
    scientific_length = (
        len(sign_text)
        + digit_count
        + (1 if digit_count > 1 else 0)
        + 1
        + len(exponent_text)
    )
    if scientific_length > max_length:
        raise CalculatorError("The exact result exceeds the supported output length.")

    coefficient = "".join(str(digit) for digit in digits[:digit_count])
    mantissa = coefficient[0]
    if digit_count > 1:
        mantissa += f".{coefficient[1:]}"
    return f"{sign_text}{mantissa}e{adjusted_exponent}"


def _result_text(value: Decimal, suffix: str = "") -> str:
    prefix = "Result: "
    number = _format_decimal(
        value,
        MAX_OUTPUT_LENGTH - len(prefix) - len(suffix),
    )
    return f"{prefix}{number}{suffix}"


def _parse_decimal_literal(text: str) -> Decimal:
    if not _NUMERIC_LITERAL.fullmatch(text):
        raise CalculatorError("Unsupported numeric literal syntax.")
    exponent_match = re.search(r"[eE]([+-]?[0-9]+)$", text)
    if exponent_match is not None:
        exponent_text = exponent_match.group(1)
        if len(exponent_text.lstrip("+-")) > 4:
            raise CalculatorError("The numeric exponent exceeds the supported limit.")
        if abs(int(exponent_text)) > MAX_DECIMAL_EXPONENT:
            raise CalculatorError("The numeric exponent exceeds the supported limit.")
    try:
        value = Decimal(text)
    except (DecimalException, ValueError):
        raise CalculatorError("Invalid numeric literal.") from None
    return _checked(value)


def _validate_tree(tree: ast.AST) -> None:
    pending = [(tree, 0)]
    count = 0
    while pending:
        node, depth = pending.pop()
        count += 1
        if count > MAX_AST_NODES:
            raise CalculatorError("The expression contains too many parts.")
        if depth > MAX_AST_DEPTH:
            raise CalculatorError("The expression is nested too deeply.")
        if not isinstance(node, _ALLOWED_AST_NODES):
            raise CalculatorError(
                "Unsupported expression. Use only numbers, arithmetic operators, "
                "and documented calculator functions."
            )
        pending.extend((child, depth + 1) for child in ast.iter_child_nodes(node))


def _validate_delimiter_depth(expression: str) -> None:
    depth = 0
    quote = None
    escaped = False
    for character in expression:
        if quote is not None:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == quote:
                quote = None
            continue
        if character in ("'", '"'):
            quote = character
        elif character in ("(", "["):
            depth += 1
            if depth > MAX_AST_DEPTH:
                raise CalculatorError("The expression is nested too deeply.")
        elif character in (")", "]"):
            depth = max(0, depth - 1)


def _numeric_literal(node: ast.Constant, expression: str) -> Decimal:
    literal = ast.get_source_segment(expression, node)
    if literal is None:
        raise CalculatorError("Invalid numeric literal.")
    return _parse_decimal_literal(literal)


def _evaluate_numeric(node: ast.AST, expression: str) -> Decimal:
    if isinstance(node, ast.Constant):
        return _numeric_literal(node, expression)

    if isinstance(node, ast.UnaryOp):
        value = _evaluate_numeric(node.operand, expression)
        if isinstance(node.op, ast.UAdd):
            return _checked(value)
        if isinstance(node.op, ast.USub):
            return _checked(-value)
        raise CalculatorError("Unsupported arithmetic operator.")

    if isinstance(node, ast.BinOp):
        left = _evaluate_numeric(node.left, expression)
        right = _evaluate_numeric(node.right, expression)
        try:
            if isinstance(node.op, ast.Add):
                result = left + right
            elif isinstance(node.op, ast.Sub):
                result = left - right
            elif isinstance(node.op, ast.Mult):
                result = left * right
            elif isinstance(node.op, ast.Div):
                if right == 0:
                    raise CalculatorError("Division by zero is not allowed.")
                result = left / right
            elif isinstance(node.op, ast.Pow):
                if right != right.to_integral_value() or abs(right) > MAX_EXPONENT:
                    raise CalculatorError(
                        f"Exponents must be whole numbers from -{MAX_EXPONENT} "
                        f"to {MAX_EXPONENT}."
                    )
                if left == 0 and right < 0:
                    raise CalculatorError("Division by zero is not allowed.")
                result = left ** int(right)
            else:
                raise CalculatorError("Unsupported arithmetic operator.")
        except DecimalException:
            raise CalculatorError("The calculation produced an invalid numeric result.") from None
        return _checked(result)

    if isinstance(node, ast.Call):
        if not isinstance(node.func, ast.Name) or node.keywords:
            raise CalculatorError("Unsupported calculator function.")
        name = node.func.id
        if name not in ("average", "percent_of", "percent_change"):
            raise CalculatorError(
                "Unsupported function. Use average, percent_of, percent_change, "
                "convert, or solve_linear."
            )
        if len(node.args) > MAX_ARGUMENTS:
            raise CalculatorError("The function has too many arguments.")

        if name == "average":
            if len(node.args) == 1 and isinstance(node.args[0], (ast.List, ast.Tuple)):
                value_nodes = node.args[0].elts
            else:
                value_nodes = node.args
            if not value_nodes:
                raise CalculatorError("Average requires at least one number.")
            if len(value_nodes) > MAX_ARGUMENTS:
                raise CalculatorError("Average supports at most 100 numbers.")
            values = [
                _evaluate_numeric(value, expression) for value in value_nodes
            ]
            return _checked(sum(values, Decimal(0)) / Decimal(len(values)))

        if len(node.args) != 2:
            raise CalculatorError(f"{name} requires exactly two numeric arguments.")
        first = _evaluate_numeric(node.args[0], expression)
        second = _evaluate_numeric(node.args[1], expression)
        if name == "percent_of":
            return _checked(first * second / Decimal(100))
        if first == 0:
            raise CalculatorError(
                "Percentage change is undefined when the starting value is zero."
            )
        return _checked((second - first) * Decimal(100) / first)

    raise CalculatorError(
        "Unsupported expression. Use only numbers, arithmetic operators, "
        "and documented calculator functions."
    )


def _convert_temperature(value: Decimal, source: str, target: str) -> Decimal:
    if source == "celsius":
        kelvin = value + Decimal("273.15")
    elif source == "fahrenheit":
        kelvin = (value - Decimal(32)) * Decimal(5) / Decimal(9) + Decimal("273.15")
    else:
        kelvin = value
    _checked(kelvin)
    if kelvin < 0:
        raise CalculatorError("Temperature cannot be below absolute zero.")

    if target == "celsius":
        return _checked(kelvin - Decimal("273.15"))
    if target == "fahrenheit":
        return _checked((kelvin - Decimal("273.15")) * Decimal(9) / Decimal(5) + Decimal(32))
    return _checked(kelvin)


def _evaluate_conversion(node: ast.Call, expression: str) -> str:
    if node.keywords or len(node.args) != 3:
        raise CalculatorError("convert requires a value, a source unit, and a target unit.")
    value = _evaluate_numeric(node.args[0], expression)
    source_node, target_node = node.args[1:]
    if (
        not isinstance(source_node, ast.Constant)
        or not isinstance(source_node.value, str)
        or not isinstance(target_node, ast.Constant)
        or not isinstance(target_node.value, str)
    ):
        raise CalculatorError("Conversion units must be quoted unit names.")
    source = source_node.value.strip().lower()
    target = target_node.value.strip().lower()

    if source in _LENGTH_UNITS and target in _LENGTH_UNITS:
        converted = value * _LENGTH_UNITS[source] / _LENGTH_UNITS[target]
    elif source in _MASS_UNITS and target in _MASS_UNITS:
        converted = value * _MASS_UNITS[source] / _MASS_UNITS[target]
    elif source in _TEMPERATURE_UNITS and target in _TEMPERATURE_UNITS:
        converted = _convert_temperature(
            value, _TEMPERATURE_UNITS[source], _TEMPERATURE_UNITS[target]
        )
    elif source not in _LENGTH_UNITS | _MASS_UNITS | _TEMPERATURE_UNITS or (
        target not in _LENGTH_UNITS | _MASS_UNITS | _TEMPERATURE_UNITS
    ):
        raise CalculatorError("Unknown conversion unit.")
    else:
        raise CalculatorError("Units from different dimensions cannot be converted.")

    _checked(converted)
    return _result_text(converted, f" {target_node.value.strip()}")


_EQUATION_TOKEN = re.compile(
    r"\s*(?:(?P<number>(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)|"
    r"(?P<variable>x)|(?P<operator>[()+\-*/]))"
)


class _LinearExpressionParser:
    def __init__(self, expression: str) -> None:
        self.tokens: list[tuple[str, str]] = []
        position = 0
        while position < len(expression):
            if not expression[position:].strip():
                break
            match = _EQUATION_TOKEN.match(expression, position)
            if match is None:
                raise CalculatorError("The equation contains unsupported syntax.")
            kind = "number" if match.group("number") is not None else (
                "variable" if match.group("variable") is not None else "operator"
            )
            value = match.group(kind)
            self.tokens.append((kind, value))
            if len(self.tokens) > MAX_AST_NODES:
                raise CalculatorError("The equation contains too many parts.")
            position = match.end()
        self.position = 0
        self.parenthesis_depth = 0

    def parse(self) -> tuple[Decimal, Decimal]:
        value = self._expression()
        if self.position != len(self.tokens):
            raise CalculatorError("The equation contains unsupported syntax.")
        return value

    def _peek(self, value: str) -> bool:
        return (
            self.position < len(self.tokens)
            and self.tokens[self.position][1] == value
        )

    def _take(self) -> tuple[str, str]:
        if self.position >= len(self.tokens):
            raise CalculatorError("The equation is incomplete.")
        token = self.tokens[self.position]
        self.position += 1
        return token

    def _expression(self) -> tuple[Decimal, Decimal]:
        value = self._term()
        while self._peek("+") or self._peek("-"):
            operator = self._take()[1]
            right = self._term()
            sign = Decimal(1) if operator == "+" else Decimal(-1)
            value = _checked(value[0] + sign * right[0]), _checked(value[1] + sign * right[1])
        return value

    def _term(self) -> tuple[Decimal, Decimal]:
        value = self._unary()
        while self._peek("*") or self._peek("/"):
            operator = self._take()[1]
            right = self._unary()
            if operator == "*":
                if value[0] != 0 and right[0] != 0:
                    raise CalculatorError("Nonlinear equations are not supported.")
                value = (
                    _checked(value[0] * right[1] + right[0] * value[1]),
                    _checked(value[1] * right[1]),
                )
            else:
                if right[0] != 0:
                    raise CalculatorError("A variable cannot be used as a divisor.")
                if right[1] == 0:
                    raise CalculatorError("Division by zero is not allowed.")
                value = _checked(value[0] / right[1]), _checked(value[1] / right[1])
        return value

    def _unary(self) -> tuple[Decimal, Decimal]:
        sign = Decimal(1)
        while self._peek("+") or self._peek("-"):
            if self._take()[1] == "-":
                sign = -sign
        value = self._primary()
        return _checked(sign * value[0]), _checked(sign * value[1])

    def _primary(self) -> tuple[Decimal, Decimal]:
        if self._peek("("):
            self._take()
            self.parenthesis_depth += 1
            if self.parenthesis_depth > MAX_AST_DEPTH:
                raise CalculatorError("The equation is nested too deeply.")
            value = self._expression()
            if not self._peek(")"):
                raise CalculatorError("The equation has unmatched parentheses.")
            self._take()
            self.parenthesis_depth -= 1
            return value

        kind, value = self._take()
        if kind == "variable":
            return Decimal(1), Decimal(0)
        if kind == "number":
            return Decimal(0), _parse_decimal_literal(value)
        raise CalculatorError("The equation contains unsupported syntax.")


def _solve_linear(equation: str) -> str:
    if equation.count("=") != 1:
        raise CalculatorError("Provide exactly one equality sign in the equation.")
    left_text, right_text = equation.split("=", 1)
    if not left_text.strip() or not right_text.strip():
        raise CalculatorError("The equation is incomplete.")

    left = _LinearExpressionParser(left_text).parse()
    right = _LinearExpressionParser(right_text).parse()
    coefficient = _checked(left[0] - right[0])
    constant = _checked(right[1] - left[1])
    if coefficient == 0:
        if constant == 0:
            return "Every real value of x is a solution."
        return "The equation has no solution."
    try:
        solution = _checked(constant / coefficient)
    except DecimalException:
        raise CalculatorError("The equation produced an invalid numeric result.") from None
    prefix = "Solution: x = "
    return f"{prefix}{_format_decimal(solution, MAX_OUTPUT_LENGTH - len(prefix))}"


def evaluate_expression(expression: str) -> str:
    """Evaluate one supported calculator expression without executing Python."""
    if not isinstance(expression, str) or not expression.strip():
        raise CalculatorError("Enter a calculation.")
    if len(expression) > MAX_EXPRESSION_LENGTH:
        raise CalculatorError("The expression exceeds the supported length.")
    _validate_delimiter_depth(expression)

    try:
        tree = ast.parse(expression, mode="eval")
    except (SyntaxError, ValueError, RecursionError):
        raise CalculatorError("Invalid calculation syntax.") from None
    _validate_tree(tree)

    with localcontext() as context:
        context.prec = 28
        try:
            node = tree.body
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                if node.func.id == "convert":
                    return _evaluate_conversion(node, expression)
                if node.func.id == "solve_linear":
                    if (
                        node.keywords
                        or len(node.args) != 1
                        or not isinstance(node.args[0], ast.Constant)
                        or not isinstance(node.args[0].value, str)
                    ):
                        raise CalculatorError(
                            'solve_linear requires one quoted equation, such as '
                            '"2*x + 3 = 11".'
                        )
                    return _solve_linear(node.args[0].value)
            return _result_text(_evaluate_numeric(node, expression))
        except DecimalException:
            raise CalculatorError("The calculation produced an invalid numeric result.") from None


def create_calculator_tool() -> "BaseTool":
    @tool("calculator", args_schema=CalculatorInput)
    def calculator(expression: str) -> str:
        """Calculate exact numeric expressions with supported arithmetic.

        Functions include average([numbers]), percent_of(percent, value),
        percent_change(starting_value, ending_value), convert(value, from_unit,
        to_unit), and solve_linear("equation"). Use only documented syntax.
        """
        try:
            return evaluate_expression(expression)
        except CalculatorError as exc:
            return f"Calculation error: {exc}"

    return calculator
