"""Strict JSON parsing tests (PROJECT_BOOK section 0.6; VALIDATOR_NOTES D7/D8)."""

from __future__ import annotations

import pytest

from pageintegrity_oracle.errors import (
    DuplicatePropertyError,
    FieldTooLargeError,
    MaxDepthExceededError,
    ParseError,
)
from pageintegrity_oracle.parse import parse_json_bytes, parse_json_text


def test_valid_json_parses():
    assert parse_json_text('{"a": [1, 2.5, true, null, "x"]}') == {
        "a": [1.0, 2.5, True, None, "x"]
    }


def test_numbers_parse_as_floats_for_jcs_semantics():
    # ECMAScript double semantics: integers arrive as floats.
    assert parse_json_text("9007199254740993") == float(9007199254740993)
    assert parse_json_text("10") == 10.0


def test_duplicate_property_top_level():
    with pytest.raises(DuplicatePropertyError) as excinfo:
        parse_json_text('{"schema": "a", "schema": "b"}')
    assert excinfo.value.field_path == "/schema"


def test_duplicate_property_nested_path():
    text = '{"pages": [{"records": [{"key": "a", "key": "b"}]}]}'
    with pytest.raises(DuplicatePropertyError) as excinfo:
        parse_json_text(text)
    assert excinfo.value.field_path == "/pages/0/records/0/key"


def test_duplicate_property_after_array_scalars():
    # Array indices in the reported path must count scalar elements.
    text = '[1, 2, {"a": 1, "a": 2}]'
    with pytest.raises(DuplicatePropertyError) as excinfo:
        parse_json_text(text)
    assert excinfo.value.field_path == "/2/a"


def test_duplicate_property_escaped_key():
    # Keys compare decoded: "a" and "\u0061" are the same key.
    with pytest.raises(DuplicatePropertyError):
        parse_json_text('{"a": 1, "\\u0061": 2}')


def test_malformed_json():
    with pytest.raises(ParseError):
        parse_json_text('{"a": ')
    with pytest.raises(ParseError):
        parse_json_text('{"a": 1,}')
    with pytest.raises(ParseError):
        parse_json_text('{"a": 1} extra')


def test_bom_rejected():
    with pytest.raises(ParseError):
        parse_json_bytes(b"\xef\xbb\xbf{}")
    with pytest.raises(ParseError):
        parse_json_text("\ufeff{}")


def test_invalid_utf8_rejected():
    with pytest.raises(ParseError):
        parse_json_bytes(b'{"a": "\xff"}')


def test_non_finite_rejected():
    with pytest.raises(ParseError):
        parse_json_text('{"a": NaN}')
    with pytest.raises(ParseError):
        parse_json_text('{"a": Infinity}')


def test_lone_surrogate_rejected():
    with pytest.raises(ParseError):
        parse_json_text(r'{"a": "\ud800"}')
    with pytest.raises(ParseError):
        parse_json_text(r'{"a": "\udc00"}')


def test_surrogate_pair_accepted():
    assert parse_json_text(r'{"a": "\ud83d\ude00"}') == {"a": "😀"}


def test_depth_limit():
    deep = "[" * 101 + "]" * 101
    with pytest.raises(MaxDepthExceededError):
        parse_json_text(deep)
    ok = "[" * 100 + "]" * 100
    assert parse_json_text(ok) is not None


def test_string_size_limit():
    big = '"' + "x" * (1024 * 1024 + 1) + '"'
    with pytest.raises(FieldTooLargeError):
        parse_json_text(big)
    ok = '"' + "x" * (1024 * 1024) + '"'
    assert parse_json_text(ok) is not None
