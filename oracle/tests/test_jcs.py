"""RFC 8785 JCS tests for the Oracle's own canonicalizer.

The Oracle's jcs.py was written from the RFC text. These tests check it
against:
  1. the T002 vector file (tests/contract/jcs-vectors.json), including
     the T001 fixture digests;
  2. the independent T002 Python reference (scripts/jcs_parity.py),
     run as a subprocess — agreement between two independently written
     implementations, not a self-comparison;
  3. ECMAScript number-formatting edge cases.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

from pageintegrity_oracle.digests import page_sha256, row_sha256
from pageintegrity_oracle.jcs import canonicalize, ecmascript_number_string


def test_jcs_vectors(jcs_vectors):
    for vector in jcs_vectors["vectors"]:
        assert canonicalize(vector["input"]) == vector["expected"], vector["id"]


def test_fixture_digests(jcs_vectors):
    raw_records = jcs_vectors["fixtureDigests"]["rawRecords"]
    expected = jcs_vectors["fixtureDigests"]["expected"]
    for page_name in ("page0", "page1"):
        pairs = []
        for record in raw_records[page_name]:
            digest = row_sha256(record)
            assert digest == expected[page_name]["rowSha256"][record["id"]], (
                page_name,
                record["id"],
            )
            pairs.append((record["id"], digest))
        assert page_sha256(pairs) == expected[page_name]["pageSha256"], page_name


def test_jcs_agrees_with_t002_reference(repo_root):
    """The T002 reference script (scripts/jcs_parity.py) must also pass
    on the same vectors — two independent implementations, one verdict."""
    result = subprocess.run(
        [sys.executable, "scripts/jcs_parity.py"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "JCS vectors:" in result.stdout


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (0.0, "0"),
        (-0.0, "0"),
        (1.0, "1"),
        (-1.0, "-1"),
        (10.0, "10"),
        (100.0, "100"),
        (1.5, "1.5"),
        (0.1, "0.1"),
        (0.000001, "0.000001"),
        (0.0000001, "1e-7"),
        (1e21, "1e+21"),
        (1e20, "100000000000000000000"),
        (123456789.0, "123456789"),
        (1.23e-7, "1.23e-7"),
        (-2.5e-10, "-2.5e-10"),
        (5e-324, "5e-324"),
    ],
)
def test_ecmascript_number_string(value, expected):
    assert ecmascript_number_string(value) == expected


def test_canonicalize_sorts_by_utf16_code_units():
    # RFC 8785 section 3.2.3: keys sort by UTF-16 code units. U+10000
    # is the surrogate pair (0xD800, 0xDC00), whose first unit 0xD800
    # sorts before U+FFFF, so the astral key comes first.
    assert canonicalize({"￿": 1, "𐀀": 2}) == '{"𐀀":2,"￿":1}'
    assert canonicalize({"b": 1, "a": 2}) == '{"a":2,"b":1}'


def test_canonicalize_string_escapes():
    assert canonicalize({"a": 'x"y\\z\n\t\x01'}) == '{"a":"x\\"y\\\\z\\n\\t\\u0001"}'
    assert canonicalize({"a": "x/y\x7f"}) == '{"a":"x/y\x7f"}'  # / and DEL unescaped


def test_canonicalize_rejects_non_finite():
    with pytest.raises(ValueError):
        canonicalize(float("inf"))
    with pytest.raises(ValueError):
        canonicalize(float("nan"))


def test_page_sha256_uses_objects_not_tuples():
    # The encoding is [{key,rowSha256}] objects (TRACE_CONTRACT 8.1);
    # a tuple encoding would hash differently.
    pairs = [("id-001", "a" * 64), ("id-002", "b" * 64)]
    digest = page_sha256(pairs)
    import hashlib

    from pageintegrity_oracle.jcs import canonicalize as canon

    expected = hashlib.sha256(
        canon([{"key": "id-001", "rowSha256": "a" * 64}, {"key": "id-002", "rowSha256": "b" * 64}]).encode()
    ).hexdigest()
    assert digest == expected
