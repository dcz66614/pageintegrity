"""T003 generated-case tests: all 1,000 bundles, seed 20261127.

The Oracle must agree with every manifest expectedVerdict, detect each
labelled fault family (recall per family), and keep the clean-control
false-positive rate within the S0 thresholds (IMPLEMENTATION_PLAN
section 4.3: recall >= 0.95 per family, FP / 200 <= 0.02).

Output bytes are serialized with the T002 reference canonicalizer
(scripts/jcs_parity.py), NOT the Oracle's own — so the output.sha256
check cross-validates the two independent JCS implementations.

The run writes machine-readable evidence to oracle/evidence/:
oracle-s0-results.jsonl (one line per case) and oracle-s0-summary.json.
"""

from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

import pytest

from pageintegrity_oracle.audit import audit_parsed
from pageintegrity_oracle.jcs import canonicalize

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "scripts"))
import jcs_parity as reference_jcs  # noqa: E402  (T002 reference, test use only)


def _serialize_output(bundle: dict) -> bytes:
    output = bundle["output"]
    if output["format"] == "JSONL":
        return "".join(
            reference_jcs.canonicalize(record) + "\n" for record in output["records"]
        ).encode("utf-8")
    if output["format"] == "JSON_ARRAY":
        return reference_jcs.canonicalize(output["records"]).encode("utf-8")
    raise ValueError(f"unknown output format {output['format']!r}")


def _families(report) -> set:
    return {f["family"] for f in report["findings"] if f["family"]}


@pytest.fixture(scope="module")
def generated_results(repo_root, generated_manifest):
    """Audit all 1,000 generated bundles once; share across tests."""
    results = []
    for case in generated_manifest["cases"]:
        bundle_path = repo_root / "fixtures" / "s0" / "generator" / case["file"]
        with open(bundle_path, encoding="utf-8") as handle:
            bundle = json.load(handle)
        output_bytes = _serialize_output(bundle)
        report = audit_parsed(bundle["trace"], output_bytes)
        results.append(
            {
                "caseId": bundle["caseId"],
                "labels": list(case["labels"]),
                "expectedVerdict": case["expectedVerdict"],
                "verdict": report["verdict"],
                "findingCodes": sorted({f["code"] for f in report["findings"]}),
                "families": sorted(_families(report)),
            }
        )
    evidence_dir = repo_root / "oracle" / "evidence"
    evidence_dir.mkdir(parents=True, exist_ok=True)
    with open(evidence_dir / "oracle-s0-results.jsonl", "w", encoding="utf-8") as handle:
        for row in results:
            handle.write(json.dumps(row, sort_keys=True) + "\n")
    summary = _summarize(results)
    with open(evidence_dir / "oracle-s0-summary.json", "w", encoding="utf-8") as handle:
        json.dump(summary, handle, indent=2, sort_keys=True)
        handle.write("\n")
    return results, summary


def _summarize(results) -> dict:
    total = len(results)
    mismatches = [r for r in results if r["verdict"] != r["expectedVerdict"]]
    per_family: dict[str, dict] = {}
    for family in [f"F{i:02d}" for i in range(1, 13)]:
        labelled = [r for r in results if family in r["labels"]]
        detected = [r for r in labelled if family in r["families"]]
        per_family[family] = {
            "labelled": len(labelled),
            "familyDetected": len(detected),
            "recall": (len(detected) / len(labelled)) if labelled else None,
        }
    clean = [r for r in results if not r["labels"]]
    false_positives = [r for r in clean if r["verdict"] == "INCOMPLETE"]
    return {
        "total": total,
        "verdictMismatches": len(mismatches),
        "mismatchCaseIds": [r["caseId"] for r in mismatches],
        "perFamily": per_family,
        "cleanTotal": len(clean),
        "cleanFalsePositives": len(false_positives),
        "cleanFalsePositiveCaseIds": [r["caseId"] for r in false_positives],
        "verdictCounts": dict(Counter(r["verdict"] for r in results)),
    }


def test_generated_verdicts_match_manifest(generated_results):
    _, summary = generated_results
    assert summary["verdictMismatches"] == 0, (
        f"{summary['verdictMismatches']} mismatches: "
        f"{summary['mismatchCaseIds'][:20]}"
    )


def test_generated_per_family_recall(generated_results):
    _, summary = generated_results
    failures = []
    for family, stats in summary["perFamily"].items():
        recall = stats["recall"]
        assert stats["labelled"] > 0, f"{family} has no labelled cases"
        if recall is None or recall < 0.95:
            failures.append(f"{family}: recall {recall} < 0.95")
    assert not failures, "\n".join(failures)


def test_generated_clean_false_positive_rate(generated_results):
    _, summary = generated_results
    assert summary["cleanTotal"] == 200
    assert summary["cleanFalsePositives"] <= 4, (
        f"FP {summary['cleanFalsePositives']}/200 exceeds the 0.02 S0 cap: "
        f"{summary['cleanFalsePositiveCaseIds']}"
    )


def test_generated_families_cover_all_twelve(generated_results):
    results, _ = generated_results
    covered = {family for r in results for family in r["families"]}
    assert {f"F{i:02d}" for i in range(1, 13)} <= covered
