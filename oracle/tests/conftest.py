"""Shared fixtures for the PageIntegrity Oracle test suite.

The Oracle package lives in oracle/python/; the tests live in
oracle/tests/. This conftest makes the package importable and exposes
the repo root and the T003 manifests.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
ORACLE_DIR = TESTS_DIR.parent
REPO_ROOT = ORACLE_DIR.parent
PACKAGE_DIR = ORACLE_DIR / "python"

sys.path.insert(0, str(PACKAGE_DIR))

import pytest  # noqa: E402


@pytest.fixture(scope="session")
def repo_root() -> Path:
    return REPO_ROOT


@pytest.fixture(scope="session")
def fixed_manifest() -> dict:
    with open(REPO_ROOT / "fixtures" / "s0" / "fixed" / "manifest.json", encoding="utf-8") as handle:
        return json.load(handle)


@pytest.fixture(scope="session")
def generated_manifest() -> dict:
    with open(REPO_ROOT / "fixtures" / "s0" / "generator" / "manifest.json", encoding="utf-8") as handle:
        return json.load(handle)


@pytest.fixture(scope="session")
def jcs_vectors() -> dict:
    with open(REPO_ROOT / "tests" / "contract" / "jcs-vectors.json", encoding="utf-8") as handle:
        return json.load(handle)


def load_fixed_case(repo_root: Path, case_id: str) -> tuple[bytes, bytes | None]:
    """Return (trace_bytes, output_bytes) for a fixed case dir."""
    case_dir = repo_root / "fixtures" / "s0" / "fixed" / case_id
    trace_bytes = (case_dir / "trace.json").read_bytes()
    output_bytes = None
    for name in ("output.jsonl", "output.json"):
        candidate = case_dir / name
        if candidate.exists():
            output_bytes = candidate.read_bytes()
            break
    return trace_bytes, output_bytes
