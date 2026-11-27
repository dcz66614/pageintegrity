"""CLI tests: the Oracle's command-line interface and exit codes.

PROJECT_BOOK section 9.3 exit codes: 0 COMPLETE, 1 INCOMPLETE,
2 UNPROVABLE, 3 INVALID_INPUT, 4 INTERNAL_ERROR.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parents[1] / "python"


def _run_cli(*args, cwd=None):
    return subprocess.run(
        [sys.executable, "-m", "pageintegrity_oracle", *args],
        cwd=cwd or PACKAGE_DIR,
        capture_output=True,
        text=True,
        timeout=180,
    )


def test_self_test_exits_zero():
    result = _run_cli("--self-test")
    assert result.returncode == 0, result.stdout + result.stderr
    assert "59/59 checks passed" in result.stdout


def test_audit_cli_exit_codes(repo_root):
    cases = [
        ("clean-3-records", 0, "COMPLETE"),
        ("F01-duplicate-key-same-page", 1, "INCOMPLETE"),
        ("proof-gap-expected-total-missing", 2, "UNPROVABLE"),
        ("invalid-input-malformed-json", 3, "INVALID_INPUT"),
    ]
    for case_id, expected_code, expected_verdict in cases:
        case_dir = repo_root / "fixtures" / "s0" / "fixed" / case_id
        args = ["audit", "--trace", str(case_dir / "trace.json"), "--no-generated-at"]
        for name in ("output.jsonl", "output.json"):
            candidate = case_dir / name
            if candidate.exists():
                args += ["--output", str(candidate)]
                break
        result = _run_cli(*args)
        assert result.returncode == expected_code, (case_id, result.stdout, result.stderr)
        report = json.loads(result.stdout)
        assert report["verdict"] == expected_verdict, case_id


def test_audit_cli_missing_trace_file():
    result = _run_cli("audit", "--trace", "/nonexistent/trace.json")
    assert result.returncode == 4


def test_audit_cli_report_is_deterministic(repo_root):
    case_dir = repo_root / "fixtures" / "s0" / "fixed" / "clean-3-records"
    args = [
        "audit",
        "--trace",
        str(case_dir / "trace.json"),
        "--output",
        str(case_dir / "output.jsonl"),
        "--no-generated-at",
    ]
    first = _run_cli(*args)
    second = _run_cli(*args)
    assert first.returncode == 0
    assert first.stdout == second.stdout
