"""Three-state verdict engine for the PageIntegrity Oracle.

PROJECT_BOOK section 0.5 (normative verdict rules) and section 8.4
(priority):
1. Collect deterministic counter-evidence first. Any finding means
   INCOMPLETE — a concrete contradiction beats any premise gap.
2. With no counter-evidence, check every COMPLETE premise.
3. Any premise missing or untrusted means UNPROVABLE.
4. Only when every premise holds is COMPLETE allowed.

Fail-closed iron rule (section 0.5): expectedTotal.value null,
snapshot.kind UNKNOWN / snapshot.id null, no stable unique key, or
any page not fully captured must never yield COMPLETE. The fail-closed
test (IMPLEMENTATION_PLAN section 4.4, test_no_integrity_oracle_never_complete)
exercises exactly these variants against this module.

Proof-condition ids reuse the PROJECT_BOOK section 12.4 example ids
where they exist; the rest are named in the same style.
"""

from __future__ import annotations

from .errors import Finding, ProofCondition

__all__ = ["derive_verdict", "VerdictInputs"]


class VerdictInputs:
    """Everything the engine needs beyond the trace and the findings."""

    def __init__(
        self,
        *,
        key_usable: bool,
        all_captured: bool,
        total_authoritative: bool,
        counts_compared: bool,
        output_provided: bool,
        output_bytes_present: bool,
        output_multiset_compared: bool,
    ) -> None:
        self.key_usable = key_usable
        self.all_captured = all_captured
        self.total_authoritative = total_authoritative
        self.counts_compared = counts_compared
        self.output_provided = output_provided
        self.output_bytes_present = output_bytes_present
        self.output_multiset_compared = output_multiset_compared


def _condition(condition_id: str, ok: bool | None, message: str) -> ProofCondition:
    if ok is True:
        status = "PASS"
    elif ok is False:
        status = "FAIL"
    else:
        status = "UNKNOWN"
    return ProofCondition(
        condition_id=condition_id, status=status, message=message
    )


def derive_verdict(
    trace: dict, findings: list[Finding], inputs: VerdictInputs
) -> tuple[str, list[ProofCondition], list[str], list[str]]:
    """Return (verdict, proof_conditions, assumptions, limitations)."""
    scope = trace.get("scope", {})
    snapshot = trace.get("snapshot", {})
    key = trace.get("key", {})
    expected_total = trace.get("expectedTotal", {})
    output = trace.get("output", {})

    conditions: list[ProofCondition] = []
    conditions.append(
        _condition(
            "TRACE_STRUCTURE_VALID", True,
            "trace passed strict parsing, frozen-schema and cross-field checks",
        )
    )
    conditions.append(
        _condition(
            "CAPTURE_INSTRUMENTED",
            trace.get("capture", {}).get("mode") == "INSTRUMENTED",
            "capture.mode must be INSTRUMENTED for a COMPLETE verdict",
        )
    )

    scope_sha = scope.get("sha256")
    snapshot_scope = snapshot.get("scopeSha256")
    total_scope = expected_total.get("scopeSha256")
    scope_bound = (
        scope_sha is not None
        and snapshot_scope is not None
        and total_scope is not None
        and scope_sha == snapshot_scope == total_scope
    )
    conditions.append(
        _condition(
            "SCOPE_BOUND",
            scope_bound,
            "scope.sha256, snapshot.scopeSha256 and expectedTotal.scopeSha256 "
            "must be present and identical (a missing scope.sha256 caps the "
            "verdict at UNPROVABLE)",
        )
    )

    snapshot_bound = snapshot.get("kind") in ("SOURCE_SNAPSHOT", "IMMUTABLE_EXPORT") and bool(
        snapshot.get("id")
    )
    conditions.append(
        _condition(
            "SNAPSHOT_BOUND",
            snapshot_bound,
            "snapshot.kind must be SOURCE_SNAPSHOT or IMMUTABLE_EXPORT with a non-null id",
        )
    )

    total_bound = (
        expected_total.get("value") is not None
        and expected_total.get("basis") == "SOURCE_COUNT"
        and expected_total.get("snapshotId") is not None
        and expected_total.get("snapshotId") == snapshot.get("id")
        and expected_total.get("scopeSha256") is not None
        and expected_total.get("scopeSha256") == scope_sha
    )
    conditions.append(
        _condition(
            "EXPECTED_TOTAL_BOUND_TO_SNAPSHOT",
            total_bound,
            "expectedTotal must be a SOURCE_COUNT value bound to the same "
            "snapshot id and scope fingerprint",
        )
    )

    stable_key = (
        key.get("path") is not None
        and key.get("type") is not None
        and key.get("encoding") is not None
        and key.get("uniqueWithinSnapshot") is True
        and key.get("uniquenessBasis") in ("SOURCE_CONSTRAINT", "SOURCE_CONTRACT")
    )
    conditions.append(
        _condition(
            "STABLE_UNIQUE_KEY",
            stable_key,
            "a stable unique key must exist, declared unique within the "
            "snapshot on a SOURCE_CONSTRAINT or SOURCE_CONTRACT basis",
        )
    )

    conditions.append(
        _condition(
            "RECORDS_FULLY_CAPTURED",
            inputs.all_captured,
            "every page must have recordsCaptured=true",
        )
    )

    chain_codes = {
        "PAGE_INDEX_GAP",
        "CURSOR_MISMATCH",
        "CURSOR_CYCLE",
        "DUPLICATE_PAGE",
        "EARLY_TERMINATION",
        "HASMORE_WITHOUT_CURSOR",
        "CHAIN_NOT_CLOSED",
    }
    chain_ok = not any(f.code in chain_codes for f in findings)
    conditions.append(
        _condition(
            "PAGE_CHAIN_CLOSED",
            chain_ok,
            "page indices continuous, cursor chain linked and closed, "
            "no cycles, no duplicate pages, no early termination",
        )
    )

    if inputs.counts_compared:
        counts_ok = not any(f.code == "COUNT_MISMATCH" for f in findings)
    else:
        counts_ok = None  # suspended: the evidence was not available
    conditions.append(
        _condition(
            "COUNTS_MATCH_EXPECTED_TOTAL",
            counts_ok,
            "page record count and unique key count must both equal the "
            "authoritative expected total",
        )
    )

    if inputs.output_multiset_compared:
        multiset_ok = not any(
            f.code
            in {
                "OUTPUT_MISSING_RECORD",
                "OUTPUT_EXTRA_RECORD",
                "OUTPUT_ROW_CHANGED",
                "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
            }
            for f in findings
        )
    else:
        multiset_ok = None
    conditions.append(
        _condition(
            "OUTPUT_EQUALS_PAGE_MULTISET",
            multiset_ok,
            "the output (key,rowSha256) multiset must equal the page multiset",
        )
    )

    if not inputs.output_provided:
        file_ok = None  # no output file was declared: premise gap
    elif not inputs.output_bytes_present:
        file_ok = False  # declared but absent: already an INCOMPLETE finding
    else:
        mismatch = any(
            f.code in {"OUTPUT_SHA256_MISMATCH", "OUTPUT_RECORD_COUNT_MISMATCH"}
            for f in findings
        )
        # The file was audited, but a missing digest/count claim means
        # its identity cannot be fully verified: a premise gap.
        claim_missing = output.get("sha256") is None or output.get("recordCount") is None
        file_ok = (not mismatch) and (not claim_missing)
    conditions.append(
        _condition(
            "OUTPUT_FILE_VERIFIED",
            file_ok,
            "the output file must exist, its SHA-256 must match the claim, "
            "and its record count must match the claim",
        )
    )

    assumptions: list[str] = []
    limitations: list[str] = []
    for condition in conditions:
        if condition.status != "PASS":
            limitations.append(
                f"{condition.condition_id}: {condition.message}"
            )
    if findings:
        verdict = "INCOMPLETE"
    elif any(c.status in ("FAIL", "UNKNOWN") for c in conditions):
        verdict = "UNPROVABLE"
    else:
        verdict = "COMPLETE"
        assumptions.append(
            "条件性结论：依赖来源快照、总量和唯一键声明。"
            "The verdict proves coverage under the contract's assumptions; "
            "it does not prove the source data itself is correct, nor that "
            "the trace author did not forge the input."
        )
    return verdict, conditions, assumptions, limitations
