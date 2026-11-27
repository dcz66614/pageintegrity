"""Command-line entry point for the PageIntegrity Oracle.

Usage (from oracle/python/):
    python -m pageintegrity_oracle --self-test
    python -m pageintegrity_oracle audit --trace TRACE.json [--output OUTPUT]
        [--out REPORT.json]

Exit codes (PROJECT_BOOK section 9.3): 0 COMPLETE, 1 INCOMPLETE,
2 UNPROVABLE, 3 INVALID_INPUT, 4 INTERNAL_ERROR.

--self-test runs, without any fixture regeneration:
  1. the RFC 8785 JCS vectors from tests/contract/jcs-vectors.json,
     including the T001 fixture digests;
  2. all 27 T003 fixed cases against their manifest verdicts/codes;
  3. the fail-closed variants of IMPLEMENTATION_PLAN section 4.4
     (test_no_integrity_oracle_never_complete): removing the expected
     total, the snapshot id / kind, the stable key, or full capture must
     never yield COMPLETE;
  4. a determinism check: auditing the same bundle twice yields the
     identical report.
"""

from __future__ import annotations

import argparse
import copy
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from . import __version__
from .audit import audit_bundle, audit_parsed, verdict_exit_code
from .digests import page_sha256, row_sha256
from .jcs import canonicalize

PACKAGE_DIR = Path(__file__).resolve().parent
REPO_ROOT = PACKAGE_DIR.parents[2]


def _load_json(path: Path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def _check_jcs_vectors() -> tuple[int, int, list[str]]:
    """RFC 8785 vectors + T001 fixture digests. Returns (passed, total, failures)."""
    vectors_path = REPO_ROOT / "tests" / "contract" / "jcs-vectors.json"
    doc = _load_json(vectors_path)
    passed = 0
    total = 0
    failures: list[str] = []
    for vector in doc["vectors"]:
        total += 1
        got = canonicalize(vector["input"])
        if got == vector["expected"]:
            passed += 1
        else:
            failures.append(
                f"vector {vector['id']}: expected {vector['expected']!r}, got {got!r}"
            )
    raw_records = doc["fixtureDigests"]["rawRecords"]
    expected = doc["fixtureDigests"]["expected"]
    for page_name in ("page0", "page1"):
        pairs = []
        for record in raw_records[page_name]:
            total += 1
            digest = row_sha256(record)
            pairs.append((record["id"], digest))
            if digest == expected[page_name]["rowSha256"][record["id"]]:
                passed += 1
            else:
                failures.append(
                    f"fixture {page_name} row {record['id']}: expected "
                    f"{expected[page_name]['rowSha256'][record['id']]}, got {digest}"
                )
        total += 1
        digest = page_sha256(pairs)
        if digest == expected[page_name]["pageSha256"]:
            passed += 1
        else:
            failures.append(
                f"fixture {page_name} pageSha256: expected "
                f"{expected[page_name]['pageSha256']}, got {digest}"
            )
    return passed, total, failures


def _output_bytes_for_fixed_case(case_dir: Path, trace: dict | None) -> bytes | None:
    # Locate the output file by name, not by parsing the trace: the
    # invalid-input cases include a malformed trace.json that plain
    # json.load cannot read.
    if trace is not None and trace.get("output", {}).get("path") is None:
        return None
    for name in ("output.jsonl", "output.json"):
        candidate = case_dir / name
        if candidate.exists():
            return candidate.read_bytes()
    return None


def _check_fixed_cases() -> tuple[int, int, list[str]]:
    """All 29 T003 fixed cases must match their manifest verdict/code."""
    manifest_path = REPO_ROOT / "fixtures" / "s0" / "fixed" / "manifest.json"
    manifest = _load_json(manifest_path)
    passed = 0
    total = 0
    failures: list[str] = []
    for case in manifest["cases"]:
        total += 1
        case_dir = REPO_ROOT / "fixtures" / "s0" / "fixed" / case["id"]
        trace_bytes = (case_dir / "trace.json").read_bytes()
        try:
            trace = _load_json(case_dir / "trace.json")
        except json.JSONDecodeError:
            trace = None  # malformed trace: the Oracle must report PARSE_ERROR
        output_bytes = _output_bytes_for_fixed_case(case_dir, trace)
        report = audit_bundle(trace_bytes, output_bytes)
        ok = report["verdict"] == case["expectedVerdict"]
        if ok and case.get("expectedCode"):
            codes = {f["code"] for f in report["findings"]}
            ok = case["expectedCode"] in codes
        if ok:
            passed += 1
        else:
            failures.append(
                f"case {case['id']}: expected verdict {case['expectedVerdict']}"
                + (f" code {case['expectedCode']}" if case.get("expectedCode") else "")
                + f", got verdict {report['verdict']} findings "
                + f"{sorted({f['code'] for f in report['findings']})}"
            )
    return passed, total, failures


def _check_fail_closed() -> tuple[int, int, list[str]]:
    """IMPLEMENTATION_PLAN section 4.4: removing any integrity premise
    must never yield COMPLETE."""
    clean_dir = REPO_ROOT / "fixtures" / "s0" / "fixed" / "clean-3-records"
    base_trace = _load_json(clean_dir / "trace.json")
    output_bytes = (clean_dir / "output.jsonl").read_bytes()
    variants: list[tuple[str, object]] = []

    def variant(name: str, mutate) -> None:
        trace = copy.deepcopy(base_trace)
        mutate(trace)
        variants.append((name, trace))

    variant("expectedTotal.value=null", lambda t: t["expectedTotal"].update(value=None))
    variant("snapshot.id=null", lambda t: t["snapshot"].update(id=None))
    variant("snapshot.kind=UNKNOWN", lambda t: t["snapshot"].update(kind="UNKNOWN"))
    variant("key.path=null", lambda t: t["key"].update(path=None))
    variant(
        "key.uniqueWithinSnapshot=false",
        lambda t: t["key"].update(uniqueWithinSnapshot=False),
    )
    variant(
        "recordsCaptured=false on page 1",
        lambda t: t["pages"][1].update(recordsCaptured=False, pageSha256=None, records=[]),
    )
    passed = 0
    total = 0
    failures: list[str] = []
    for name, trace in variants:
        total += 1
        report = audit_parsed(trace, output_bytes)
        if report["verdict"] in ("UNPROVABLE", "INVALID_INPUT"):
            passed += 1
        else:
            failures.append(f"fail-closed variant {name}: got {report['verdict']}")
    return passed, total, failures


def _check_determinism() -> tuple[int, int, list[str]]:
    clean_dir = REPO_ROOT / "fixtures" / "s0" / "fixed" / "clean-3-records"
    trace_bytes = (clean_dir / "trace.json").read_bytes()
    output_bytes = (clean_dir / "output.jsonl").read_bytes()
    first = audit_bundle(trace_bytes, output_bytes)
    second = audit_bundle(trace_bytes, output_bytes)
    if canonicalize(first) == canonicalize(second):
        return 1, 1, []
    return 0, 1, ["determinism: two audits of the same bundle differ"]


def self_test() -> int:
    """Run all self-test groups; print a summary; return 0 iff all pass."""
    groups = [
        ("JCS vectors + fixture digests", _check_jcs_vectors),
        ("T003 fixed cases (29)", _check_fixed_cases),
        ("fail-closed variants (4.4)", _check_fail_closed),
        ("determinism", _check_determinism),
    ]
    total_passed = 0
    total = 0
    all_failures: list[str] = []
    for name, check in groups:
        passed, count, failures = check()
        total_passed += passed
        total += count
        all_failures.extend(failures)
        status = "PASS" if not failures else "FAIL"
        print(f"[{status}] {name}: {passed}/{count} passed")
    for failure in all_failures:
        print(f"  FAIL {failure}")
    print(f"self-test: {total_passed}/{total} checks passed")
    return 0 if not all_failures else 1


def _cmd_audit(args: argparse.Namespace) -> int:
    trace_path = Path(args.trace)
    try:
        trace_bytes = trace_path.read_bytes()
    except OSError as exc:
        print(f"cannot read trace file: {exc}", file=sys.stderr)
        return 4
    output_bytes = None
    if args.output:
        try:
            output_bytes = Path(args.output).read_bytes()
        except OSError as exc:
            print(f"cannot read output file: {exc}", file=sys.stderr)
            return 4
    generated_at = None
    if args.generated_at:
        generated_at = args.generated_at
    elif not args.no_generated_at:
        generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        report = audit_bundle(trace_bytes, output_bytes, generated_at=generated_at)
    except Exception as exc:  # internal error: never emit a verdict
        print(f"internal error: {exc}", file=sys.stderr)
        return 4
    text = json.dumps(report, indent=2, ensure_ascii=False, sort_keys=True) + "\n"
    if args.out:
        try:
            Path(args.out).write_text(text, encoding="utf-8")
        except OSError as exc:
            print(f"cannot write report: {exc}", file=sys.stderr)
            return 4
    else:
        sys.stdout.write(text)
    return verdict_exit_code(report["verdict"])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="pageintegrity_oracle",
        description="Independent Python Oracle for P034 PageIntegrity (T004).",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="run JCS vectors, fixed-case sweep, fail-closed variants and determinism check",
    )
    subparsers = parser.add_subparsers(dest="command")
    audit_parser = subparsers.add_parser("audit", help="audit one trace+output bundle")
    audit_parser.add_argument("--trace", required=True, help="trace.json file")
    audit_parser.add_argument("--output", help="output file (JSONL or JSON_ARRAY)")
    audit_parser.add_argument("--out", help="write the report JSON to this file")
    audit_parser.add_argument(
        "--generated-at", help="generatedAt timestamp for the report"
    )
    audit_parser.add_argument(
        "--no-generated-at",
        action="store_true",
        help="omit generatedAt (deterministic report)",
    )
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    if args.command == "audit":
        return _cmd_audit(args)
    parser.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
