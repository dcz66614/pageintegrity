#!/usr/bin/env python3
"""Independent pure-stdlib Python JCS (RFC 8785) implementation and parity check.

P034-T002. This script is the independent implementation the T002 card
requires: it computes the same RFC 8785 vectors and the same fixture
digests as the TypeScript canonicalizer (src/core/canonicalize.ts) using
only the Python 3.12 standard library. It does not import any TypeScript
code. Both implementations must agree exactly; any disagreement is a
failure, not a rounding difference.

Usage:
    python3 scripts/jcs_parity.py [--vectors tests/contract/jcs-vectors.json]

Exit code 0 iff every vector and every fixture digest matches.
Writes scripts/../evidence/jcs-parity-report.json (machine-readable) and
prints a human-readable summary to stdout.
"""

from __future__ import annotations

import hashlib
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_VECTORS = ROOT / "tests" / "contract" / "jcs-vectors.json"
REPORT_PATH = ROOT / "evidence" / "jcs-parity-report.json"

# ---------------------------------------------------------------------------
# ECMAScript Number::toString (the number formatting JCS requires).
#
# Python's repr() gives the shortest string that round-trips the double,
# exactly like ECMAScript's shortest-representation algorithm. The digits
# and the decimal-point position k are taken from repr(), then the
# ECMAScript placement rules (ECMA-262 §7.1.12.1 / RFC 8785 §3.2.2.3)
# are applied:
#   let n = number of digits, k = position of the decimal point
#   (value = 0.digits * 10^k, i.e. digits[0] is the units digit of
#   digits * 10^(k-1)).
#   - k <= n <= 21: digits with the point inserted after k digits
#     (or no point when k == n).
#   - 0 < n < k <= 21: digits followed by (k - n) zeros.
#   - -6 < k <= 0: "0." followed by (-k) zeros, then digits.
#   - otherwise: exponential — first digit, optional "." + rest,
#     then "e", an explicit "+" for non-negative exponents, and the
#     exponent (k - 1) with no leading zeros.
# ---------------------------------------------------------------------------


def _split_repr(value: float) -> tuple[str, int]:
    """Return (digits, k) for a finite float, from repr()'s shortest form.

    repr() of a float is either a plain decimal or scientific notation
    (e.g. '1e+21', '1.5e-07'). Both forms yield the same digit string
    and point position after normalisation.
    """
    text = repr(value)
    mantissa, _, exponent = text.partition("e")
    exp = int(exponent) if exponent else 0
    if "." in mantissa:
        int_part, frac_part = mantissa.split(".")
    else:
        int_part, frac_part = mantissa, ""
    digits = int_part + frac_part
    # Position of the decimal point in the un-exponentiated form.
    k = len(int_part) + exp
    # Strip trailing zeros (repr never emits them except for "0" itself,
    # and "0.0" is handled by the caller).
    digits = digits.rstrip("0") or "0"
    # Trailing-zero stripping moves the point: each stripped zero that
    # was after the point leaves k unchanged; zeros stripped from the
    # integer part were already counted in k via len(int_part), and the
    # value is unchanged because the digits are the same number scaled.
    # Correct k for the stripped form: value = 0.digits * 10^k must hold.
    # repr's digits are the shortest digits of the value, so with the
    # trailing zeros removed k stays as computed: e.g. 100.0 -> repr
    # '100.0' -> digits '100', k = 3; stripped digits '1', k = 3 gives
    # 0.1 * 10^3 = 100. Correct.
    return digits, k


def ecmascript_number_string(value: float) -> str:
    """Format a finite double exactly as ECMAScript Number::toString does."""
    if value == 0.0:
        # JCS serializes -0 as 0 (RFC 8785 §3.2.2.3).
        return "0"
    if not math.isfinite(value):
        raise ValueError(f"non-finite number cannot be serialized: {value!r}")
    negative = value < 0
    digits, k = _split_repr(abs(value))
    n = len(digits)
    # ECMA-262 Number::toString placement rules, with k the decimal-point
    # position (value = 0.digits * 10^k). The first rule needs k > 0:
    # without it a small number such as 1e-6 (k = -5, n = 1) would take
    # the plain branch and come out as ".1".
    if 0 < k <= n <= 21:
        if k == n:
            out = digits
        else:
            out = digits[:k] + "." + digits[k:]
    elif 0 < n < k <= 21:
        out = digits + "0" * (k - n)
    elif -6 < k <= 0:
        out = "0." + "0" * (-k) + digits
    else:
        if n == 1:
            mantissa = digits
        else:
            mantissa = digits[0] + "." + digits[1:]
        exponent = k - 1
        sign = "+" if exponent >= 0 else "-"
        out = f"{mantissa}e{sign}{abs(exponent)}"
    return ("-" + out) if negative else out


# ---------------------------------------------------------------------------
# JCS canonicalization (RFC 8785 §3.2).
# ---------------------------------------------------------------------------

_ESCAPES = {
    '"': '\\"',
    "\\": "\\\\",
    "\b": "\\b",
    "\t": "\\t",
    "\n": "\\n",
    "\f": "\\f",
    "\r": "\\r",
}


def _escape_string(text: str) -> str:
    """Escape a string per RFC 8785 §3.2.2.2: only '"', '\\' and C0 controls.

    The DEL character (U+007F) and '/' are NOT escaped. Control characters
    without a short escape use \\u00xx with lowercase hex.
    """
    parts = ['"']
    for ch in text:
        short = _ESCAPES.get(ch)
        if short is not None:
            parts.append(short)
        elif ord(ch) < 0x20:
            parts.append(f"\\u{ord(ch):04x}")
        else:
            parts.append(ch)
    parts.append('"')
    return "".join(parts)


def _utf16_sort_key(text: str) -> bytes:
    """Sort key: the UTF-16BE byte sequence of the string (RFC 8785 §3.2.3).

    Sorting by UTF-16BE bytes is exactly sorting by UTF-16 code units:
    astral characters sort by their high surrogate first.
    """
    return text.encode("utf-16-be")


def canonicalize(value) -> str:
    """Return the JCS canonical form of a JSON value (dict/list/str/num/bool/None)."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return _escape_string(value)
    if isinstance(value, int):
        # json.load with parse_int=float turns every JSON integer into a
        # float, so this branch only fires for ints built in this script.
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


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def row_sha256(record) -> str:
    return sha256_hex(canonicalize(record))


def page_sha256(pairs) -> str:
    """pairs: ordered list of (key, rowSha256). Encoding matches T001."""
    return sha256_hex(
        canonicalize([{"key": key, "rowSha256": digest} for key, digest in pairs])
    )


def load_vectors(path: Path) -> dict:
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def main(argv: list[str]) -> int:
    vectors_path = Path(argv[1]) if len(argv) > 1 else DEFAULT_VECTORS
    doc = load_vectors(vectors_path)

    failures: list[dict] = []
    results: list[dict] = []
    for vector in doc["vectors"]:
        got = canonicalize(vector["input"])
        expected = vector["expected"]
        passed = got == expected
        results.append(
            {
                "id": vector["id"],
                "passed": passed,
                "expected": expected,
                "actual": got,
            }
        )
        if not passed:
            failures.append(
                {
                    "id": vector["id"],
                    "expected": expected,
                    "actual": got,
                }
            )

    fixture_results: list[dict] = []
    fixture_failures: list[dict] = []
    raw_records = doc["fixtureDigests"]["rawRecords"]
    expected_digests = doc["fixtureDigests"]["expected"]
    for page_name in ("page0", "page1"):
        records = raw_records[page_name]
        pairs = []
        for record in records:
            digest = row_sha256(record)
            pairs.append((record["id"], digest))
            ok = digest == expected_digests[page_name]["rowSha256"][record["id"]]
            fixture_results.append(
                {
                    "kind": "rowSha256",
                    "page": page_name,
                    "record": record["id"],
                    "passed": ok,
                    "expected": expected_digests[page_name]["rowSha256"][record["id"]],
                    "actual": digest,
                }
            )
            if not ok:
                fixture_failures.append(fixture_results[-1])
        digest = page_sha256(pairs)
        ok = digest == expected_digests[page_name]["pageSha256"]
        fixture_results.append(
            {
                "kind": "pageSha256",
                "page": page_name,
                "passed": ok,
                "expected": expected_digests[page_name]["pageSha256"],
                "actual": digest,
            }
        )
        if not ok:
            fixture_failures.append(fixture_results[-1])

    report = {
        "tool": "python3 (stdlib only)",
        "vectorsPath": str(vectors_path),
        "vectorCount": len(results),
        "vectorPassed": sum(1 for r in results if r["passed"]),
        "vectorFailures": failures,
        "fixtureCount": len(fixture_results),
        "fixturePassed": sum(1 for r in fixture_results if r["passed"]),
        "fixtureFailures": fixture_failures,
        "fixtureResults": fixture_results,
        "passed": not failures and not fixture_failures,
    }
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(REPORT_PATH, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2, ensure_ascii=False)
        handle.write("\n")

    total = len(results)
    passed = sum(1 for r in results if r["passed"])
    print(f"JCS vectors: {passed}/{total} passed")
    for result in results:
        if not result["passed"]:
            print(f"  FAIL {result['id']}: expected {result['expected']!r}, got {result['actual']!r}")
    f_total = len(fixture_results)
    f_passed = sum(1 for r in fixture_results if r["passed"])
    print(f"Fixture digests: {f_passed}/{f_total} passed")
    for result in fixture_results:
        if not result["passed"]:
            print(
                f"  FAIL {result['kind']} {result['page']} "
                f"{result.get('record', '')}: expected {result['expected']}, got {result['actual']}"
            )
    print(f"Report: {REPORT_PATH}")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
