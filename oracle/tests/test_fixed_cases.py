"""T003 fixed-case tests: all 27 cases must match their manifest.

For fault cases the Oracle must report the labelled fault family in
its findings (not merely the right verdict): a verdict of INCOMPLETE
with the wrong family would be a false pass. Clean cases must be
COMPLETE with no findings; proof-gap cases UNPROVABLE; invalid-input
cases INVALID_INPUT with the manifest's expected code.
"""

from __future__ import annotations

from conftest import load_fixed_case

from pageintegrity_oracle.audit import audit_bundle

FAULT_FAMILIES = [f"F{i:02d}" for i in range(1, 13)]


def _families(report) -> set:
    return {f["family"] for f in report["findings"] if f["family"]}


def test_all_fixed_cases_match_manifest(repo_root, fixed_manifest):
    failures = []
    for case in fixed_manifest["cases"]:
        trace_bytes, output_bytes = load_fixed_case(repo_root, case["id"])
        report = audit_bundle(trace_bytes, output_bytes)
        if report["verdict"] != case["expectedVerdict"]:
            failures.append(
                f"{case['id']}: verdict {report['verdict']} != {case['expectedVerdict']}"
            )
            continue
        if case.get("expectedCode"):
            codes = {f["code"] for f in report["findings"]}
            if case["expectedCode"] not in codes:
                failures.append(
                    f"{case['id']}: code {case['expectedCode']} not in {sorted(codes)}"
                )
    assert not failures, "\n".join(failures)


def test_each_fault_family_detected(repo_root, fixed_manifest):
    failures = []
    for case in fixed_manifest["cases"]:
        if case["kind"] != "fault":
            continue
        trace_bytes, output_bytes = load_fixed_case(repo_root, case["id"])
        report = audit_bundle(trace_bytes, output_bytes)
        family = case["faultFamily"]
        if family not in _families(report):
            failures.append(
                f"{case['id']}: family {family} not in findings "
                f"{sorted(_families(report))}"
            )
    assert not failures, "\n".join(failures)


def test_clean_cases_complete_with_no_findings(repo_root, fixed_manifest):
    for case in fixed_manifest["cases"]:
        if case["kind"] != "clean":
            continue
        trace_bytes, output_bytes = load_fixed_case(repo_root, case["id"])
        report = audit_bundle(trace_bytes, output_bytes)
        assert report["verdict"] == "COMPLETE", case["id"]
        assert report["findings"] == [], case["id"]
        assert all(c["status"] == "PASS" for c in report["proofConditions"]), case["id"]


def test_proof_gap_cases_unprovable_without_findings(repo_root, fixed_manifest):
    # A premise gap is not a contradiction: UNPROVABLE with no
    # BLOCKING findings (PROJECT_BOOK section 0.5).
    for case in fixed_manifest["cases"]:
        if case["kind"] != "proof-gap":
            continue
        trace_bytes, output_bytes = load_fixed_case(repo_root, case["id"])
        report = audit_bundle(trace_bytes, output_bytes)
        assert report["verdict"] == "UNPROVABLE", case["id"]
        assert report["findings"] == [], (case["id"], report["findings"])
        assert any(c["status"] != "PASS" for c in report["proofConditions"]), case["id"]


def test_invalid_input_cases_carry_expected_code(repo_root, fixed_manifest):
    for case in fixed_manifest["cases"]:
        if case["kind"] != "invalid-input":
            continue
        trace_bytes, output_bytes = load_fixed_case(repo_root, case["id"])
        report = audit_bundle(trace_bytes, output_bytes)
        assert report["verdict"] == "INVALID_INPUT", case["id"]
        codes = [f["code"] for f in report["findings"]]
        # Every finding must carry the manifest's expected code (one
        # code may fire once per offending cursor/field, e.g. the same
        # protocol-relative cursor on two pages fires twice).
        assert codes, case["id"]
        assert set(codes) == {case["expectedCode"]}, (case["id"], codes)


def test_f03_also_shows_f02_and_f10_signals(repo_root):
    # T003 review O1: the F03 fixed case fires F02 and F10 signals in
    # addition to F03 (PROJECT_BOOK section 12.1 expects DUPLICATE_KEY
    # and PAGE_OUTPUT_MULTIPLICITY_MISMATCH for this scenario). The
    # Oracle must report them honestly, not suppress the overlap.
    trace_bytes, output_bytes = load_fixed_case(repo_root, "F03-duplicate-substitutes-missing")
    report = audit_bundle(trace_bytes, output_bytes)
    families = _families(report)
    assert {"F02", "F03", "F10"} <= families, sorted(families)
    assert any(
        f["code"] == "PAGE_OUTPUT_MULTIPLICITY_MISMATCH" for f in report["findings"]
    )


def test_f06_also_shows_f02_overlap(repo_root):
    trace_bytes, output_bytes = load_fixed_case(repo_root, "F06-duplicate-page-digest")
    report = audit_bundle(trace_bytes, output_bytes)
    families = _families(report)
    assert {"F02", "F06"} <= families, sorted(families)
