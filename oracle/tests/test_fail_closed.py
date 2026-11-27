"""Fail-closed tests (IMPLEMENTATION_PLAN section 4.4).

The test name is fixed by the plan: test_no_integrity_oracle_never_complete.
Removing any integrity premise from a clean bundle must never yield
COMPLETE: the result must be UNPROVABLE or INVALID_INPUT.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

from pageintegrity_oracle.audit import audit_parsed


def _clean_bundle(repo_root: Path):
    case_dir = repo_root / "fixtures" / "s0" / "fixed" / "clean-3-records"
    with open(case_dir / "trace.json", encoding="utf-8") as handle:
        trace = json.load(handle)
    output_bytes = (case_dir / "output.jsonl").read_bytes()
    return trace, output_bytes


def test_no_integrity_oracle_never_complete(repo_root):
    base_trace, output_bytes = _clean_bundle(repo_root)
    assert audit_parsed(copy.deepcopy(base_trace), output_bytes)["verdict"] == "COMPLETE"

    def variant(mutate):
        trace = copy.deepcopy(base_trace)
        mutate(trace)
        return audit_parsed(trace, output_bytes)["verdict"]

    variants = {
        "expectedTotal.value removed": lambda t: t["expectedTotal"].update(value=None),
        "snapshot.id removed": lambda t: t["snapshot"].update(id=None),
        "snapshot.kind=UNKNOWN": lambda t: t["snapshot"].update(kind="UNKNOWN"),
        "key.path removed": lambda t: t["key"].update(path=None),
        "key.uniqueWithinSnapshot=false": lambda t: t["key"].update(
            uniqueWithinSnapshot=False
        ),
        "key.uniquenessBasis=UNKNOWN": lambda t: t["key"].update(
            uniquenessBasis="UNKNOWN"
        ),
        "recordsCaptured=false": lambda t: t["pages"][1].update(
            recordsCaptured=False, pageSha256=None, records=[]
        ),
        "scope.sha256 omitted": lambda t: t["scope"].pop("sha256"),
        "capture.mode=MANUAL": lambda t: t["capture"].update(mode="MANUAL"),
        "expectedTotal.basis=USER_ASSERTED": lambda t: t["expectedTotal"].update(
            basis="USER_ASSERTED"
        ),
        "output not provided": lambda t: t["output"].update(
            path=None, sha256=None, recordCount=None
        ),
    }
    failures = []
    for name, mutate in variants.items():
        verdict = variant(mutate)
        if verdict == "COMPLETE":
            failures.append(f"{name}: verdict COMPLETE")
    assert not failures, "\n".join(failures)


def test_fail_closed_variants_are_unprovable_not_incomplete(repo_root):
    # The section 4.4 variants are premise gaps, not contradictions:
    # they must be UNPROVABLE (not INCOMPLETE) when the rest is clean.
    base_trace, output_bytes = _clean_bundle(repo_root)
    for name, mutate in {
        "expectedTotal.value removed": lambda t: t["expectedTotal"].update(value=None),
        "snapshot.id removed": lambda t: t["snapshot"].update(id=None),
        "key.path removed": lambda t: t["key"].update(path=None),
    }.items():
        trace = copy.deepcopy(base_trace)
        mutate(trace)
        report = audit_parsed(trace, output_bytes)
        assert report["verdict"] == "UNPROVABLE", (name, report["verdict"])
        assert report["findings"] == [], (name, report["findings"])
