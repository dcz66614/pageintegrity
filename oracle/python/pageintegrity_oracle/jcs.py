"""RFC 8785 JSON Canonicalization Scheme (JCS) — independent implementation.

Derived directly from RFC 8785 section 3.2 and ECMA-262 Number::toString
(section 7.1.12.1) as cited by PROJECT_BOOK section 0.2 and
TRACE_CONTRACT section 4. This module was written from the RFC text; it
does not import scripts/jcs_parity.py or any TypeScript code. Parity with
those implementations is verified by the test suite (tests/test_jcs.py),
not assumed here.

Rules implemented:
- Objects: keys sorted by UTF-16 code unit (RFC 8785 section 3.2.3);
  no insignificant whitespace.
- Strings: only '"', '\\' and C0 controls are escaped (section 3.2.2.2);
  controls without a short escape use \\u00xx with lowercase hex.
- Numbers: ECMAScript Number::toString semantics (section 3.2.2.3);
  -0 serializes as 0; non-finite numbers are rejected.
- JSON values are dict / list / str / int / float / bool / None.
  Integers parsed from JSON arrive here as floats (see parse.py), so the
  int branch only fires for ints constructed in Python code.
"""

from __future__ import annotations

import math

__all__ = ["canonicalize", "ecmascript_number_string"]

_SHORT_ESCAPES = {
    '"': '\\"',
    "\\": "\\\\",
    "\b": "\\b",
    "\t": "\\t",
    "\n": "\\n",
    "\f": "\\f",
    "\r": "\\r",
}


def _split_repr(value: float) -> tuple[str, int]:
    """Return (digits, k) for a finite float, from repr()'s shortest form.

    repr() of a float is the shortest decimal that round-trips the
    double, exactly like ECMAScript's shortest-representation algorithm.
    digits is the digit string with trailing zeros stripped; k is the
    decimal-point position such that value == 0.digits * 10**k.
    """
    text = repr(value)
    mantissa, _, exponent = text.partition("e")
    exp = int(exponent) if exponent else 0
    if "." in mantissa:
        int_part, frac_part = mantissa.split(".")
    else:
        int_part, frac_part = mantissa, ""
    digits = (int_part + frac_part).rstrip("0") or "0"
    # k counts the integer digits plus the exponent; stripping trailing
    # zeros does not move k because value == 0.digits * 10**k still holds
    # for the shortened digit string (e.g. 100.0 -> digits "1", k 3).
    k = len(int_part) + exp
    return digits, k


def ecmascript_number_string(value: float) -> str:
    """Format a finite double exactly as ECMAScript Number::toString does.

    Placement rules (ECMA-262 7.1.12.1), with n = len(digits) and k the
    decimal-point position (value = 0.digits * 10**k):
    - 0 < k <= n <= 21: digits, point inserted after k digits.
    - 0 < n < k <= 21: digits followed by (k - n) zeros.
    - -6 < k <= 0: "0." + (-k) zeros + digits.
    - otherwise: exponential, first digit, optional "." + rest, "e",
      explicit "+" for non-negative exponents, exponent (k - 1).
    """
    if value == 0.0:
        # JCS serializes -0 as 0 (RFC 8785 section 3.2.2.3).
        return "0"
    if not math.isfinite(value):
        raise ValueError(f"non-finite number cannot be serialized: {value!r}")
    negative = value < 0
    digits, k = _split_repr(abs(value))
    n = len(digits)
    if 0 < k <= n <= 21:
        out = digits if k == n else digits[:k] + "." + digits[k:]
    elif 0 < n < k <= 21:
        out = digits + "0" * (k - n)
    elif -6 < k <= 0:
        out = "0." + "0" * (-k) + digits
    else:
        mantissa = digits if n == 1 else digits[0] + "." + digits[1:]
        exponent = k - 1
        sign = "+" if exponent >= 0 else "-"
        out = f"{mantissa}e{sign}{abs(exponent)}"
    return ("-" + out) if negative else out


def _escape_string(text: str) -> str:
    """Escape a string per RFC 8785 section 3.2.2.2."""
    parts = ['"']
    for ch in text:
        short = _SHORT_ESCAPES.get(ch)
        if short is not None:
            parts.append(short)
        elif ord(ch) < 0x20:
            parts.append(f"\\u{ord(ch):04x}")
        else:
            parts.append(ch)
    parts.append('"')
    return "".join(parts)


def _utf16_sort_key(text: str) -> bytes:
    """Sort key: the UTF-16BE byte sequence (RFC 8785 section 3.2.3).

    Sorting by UTF-16BE bytes is exactly sorting by UTF-16 code units:
    astral characters sort by their high surrogate first.
    """
    return text.encode("utf-16-be")


def canonicalize(value) -> str:
    """Return the JCS canonical form of a JSON value."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return _escape_string(value)
    if isinstance(value, bool):  # unreachable; bool handled above, kept explicit
        raise TypeError(f"value is not a JSON value: {value!r}")
    if isinstance(value, int):
        return ecmascript_number_string(float(value))
    if isinstance(value, float):
        return ecmascript_number_string(value)
    if isinstance(value, list):
        return "[" + ",".join(canonicalize(item) for item in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value.keys(), key=_utf16_sort_key)
        return (
            "{"
            + ",".join(
                _escape_string(key) + ":" + canonicalize(value[key]) for key in keys
            )
            + "}"
        )
    raise TypeError(f"value is not a JSON value: {value!r}")
