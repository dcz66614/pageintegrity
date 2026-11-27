"""Strict JSON parsing for the PageIntegrity Oracle.

PROJECT_BOOK section 0.6 requires rejecting duplicate JSON object
properties, malformed JSON, over-deep nesting and over-limit fields.
VALIDATOR_NOTES D7 fixes the numeric bounds (depth 100, string 1 MiB)
and D8 fixes lone-surrogate handling; this module implements the same
bounds independently, from the frozen spec text.

Layer order (VALIDATOR_NOTES D1): parse failures are reported before
any schema or cross-field rule. Numbers are parsed as floats
(parse_int=float) so that JCS number formatting follows ECMAScript
double semantics exactly (PROJECT_BOOK section 0.2: JSON numbers obey
JCS/ECMAScript number semantics; integers beyond the safe range must
be stored as strings, so no precision is lost by the float parse).
"""

from __future__ import annotations

import json

from .errors import (
    MAX_JSON_DEPTH,
    MAX_STRING_BYTES,
    DuplicatePropertyError,
    FieldTooLargeError,
    MaxDepthExceededError,
    OracleError,
    ParseError,
)

__all__ = ["parse_json_bytes", "parse_json_text", "parse_json_line"]

_SURROGATE_LOW = 0xD800
_SURROGATE_HIGH = 0xDFFF


def _pointer_escape(token: str) -> str:
    """Escape one JSON Pointer path segment (RFC 6901)."""
    return token.replace("~", "~0").replace("/", "~1")


def _scan_string(text: str, i: int) -> int:
    """Return the index just past the string starting at text[i] == '"'.

    Raises IndexError if the string is unterminated (caller treats that
    as "no duplicate found here; let json.loads raise the real error").
    """
    i += 1
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\":
            i += 2
            continue
        if ch == '"':
            return i + 1
        i += 1
    raise IndexError("unterminated string")


def _value_path(stack: list) -> str:
    """JSON Pointer path of the value about to start, given the frame stack.

    Consumes one array element slot when the parent is an array.
    """
    if not stack:
        return ""
    top = stack[-1]
    if top[0] == "object":
        if top[3]:  # a key is expected here: malformed JSON; best effort
            return top[1]
        return top[1] + "/" + _pointer_escape(top[4])
    # array frame: this value is element top[2]; consume the slot.
    path = top[1] + "/" + str(top[2])
    top[2] += 1
    return path


def _scan_duplicates(text: str) -> tuple[str, str] | None:
    """Best-effort scan for a duplicate object property.

    Returns (json_pointer_path, duplicated_key) for the first duplicate
    found, or None. The scanner only tracks structure (braces, brackets,
    strings, commas, colons); real JSON validation is json.loads' job,
    so on any structural surprise it bails out with None instead of
    raising.
    """
    # Frame: ["object", path, set(keys), expecting_key, current_key]
    #     or ["array", path, next_index]
    stack: list[list] = []
    i = 0
    n = len(text)
    try:
        while i < n:
            ch = text[i]
            if ch in " \t\n\r":
                i += 1
                continue
            if ch == "{":
                stack.append(["object", _value_path(stack), set(), True, None])
                i += 1
                continue
            if ch == "[":
                stack.append(["array", _value_path(stack), 0])
                i += 1
                continue
            if ch in "}]":
                if not stack:
                    return None
                stack.pop()
                i += 1
                continue
            if ch == ",":
                if stack and stack[-1][0] == "object":
                    stack[-1][3] = True
                i += 1
                continue
            if ch == ":":
                i += 1
                continue
            if ch == '"':
                end = _scan_string(text, i)
                if stack and stack[-1][0] == "object" and stack[-1][3]:
                    # A key. Compare on the decoded key, matching
                    # json.loads (which decodes escapes the same way).
                    key = json.loads(text[i:end])
                    if key in stack[-1][2]:
                        return (stack[-1][1] + "/" + _pointer_escape(key), key)
                    stack[-1][2].add(key)
                    stack[-1][4] = key
                    stack[-1][3] = False
                elif stack and stack[-1][0] == "array":
                    stack[-1][2] += 1  # a string element is consumed
                i = end
                continue
            # A scalar token (number, true, false, null): consume the
            # whole token so an array element is counted exactly once.
            j = i
            while j < n and text[j] in "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.+-":
                j += 1
            if j == i:
                return None  # unexpected character; let json.loads report
            if stack and stack[-1][0] == "array":
                stack[-1][2] += 1
            i = j
    except (IndexError, ValueError):
        return None
    return None


def _check_tree(value, depth: int = 1) -> None:
    """Walk the parsed tree iteratively: depth, string size, surrogates."""
    stack = [(value, depth)]
    while stack:
        node, node_depth = stack.pop()
        if node_depth > MAX_JSON_DEPTH:
            raise MaxDepthExceededError(
                f"JSON nesting deeper than {MAX_JSON_DEPTH}",
                field_path="",
            )
        if isinstance(node, str):
            for ch in node:
                code = ord(ch)
                if _SURROGATE_LOW <= code <= _SURROGATE_HIGH:
                    raise ParseError(
                        "lone surrogate in JSON string cannot be encoded",
                        field_path="",
                    )
            if len(node.encode("utf-8")) > MAX_STRING_BYTES:
                raise FieldTooLargeError(
                    f"single string larger than {MAX_STRING_BYTES} bytes",
                    field_path="",
                )
        elif isinstance(node, dict):
            for child in node.values():
                stack.append((child, node_depth + 1))
        elif isinstance(node, list):
            for child in node:
                stack.append((child, node_depth + 1))


def _reject_non_finite(value) -> None:
    raise ParseError(f"non-finite number is not valid JSON: {value!r}")


def parse_json_text(text: str):
    """Parse strict JSON text. Raises an OracleError subclass on failure."""
    if text.startswith("\ufeff"):
        raise ParseError("byte order mark is not allowed", field_path="")
    duplicate = _scan_duplicates(text)
    if duplicate is not None:
        path, key = duplicate
        raise DuplicatePropertyError(
            f"duplicate JSON object property {key!r}", field_path=path
        )
    try:
        value = json.loads(
            text,
            parse_int=float,
            parse_float=float,
            parse_constant=_reject_non_finite,
        )
    except RecursionError:
        raise MaxDepthExceededError(
            f"JSON nesting deeper than {MAX_JSON_DEPTH}", field_path=""
        ) from None
    except json.JSONDecodeError as exc:
        raise ParseError(f"malformed JSON: {exc.msg} at line {exc.lineno} column {exc.colno}") from None
    _check_tree(value)
    return value


def parse_json_bytes(data: bytes):
    """Parse strict JSON from raw bytes (UTF-8, no BOM)."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ParseError(f"input is not valid UTF-8: {exc}") from None
    return parse_json_text(text)


def parse_json_line(line: str):
    """Parse one JSONL record line with the same strict rules."""
    return parse_json_text(line)


def check_duplicate_properties(text: str) -> None:
    """Raise DuplicatePropertyError if the text has a duplicate property."""
    duplicate = _scan_duplicates(text)
    if duplicate is not None:
        path, key = duplicate
        raise DuplicatePropertyError(
            f"duplicate JSON object property {key!r}", field_path=path
        )
