"""Audit orchestration for the PageIntegrity Oracle.

audit_bundle(trace_bytes, output_bytes) is the entry point (PROJECT_BOOK
section 9.2): it runs the layers in order — strict parse, frozen-schema
structure, cross-field rules, page-chain analysis, key-multiset
analysis, output audit — then derives the three-state verdict and
builds a pageintegrity.report/v1 report (section 9.4).

The function is pure and deterministic: same input bytes give the same
report bytes. The only clock-dependent field, generatedAt, is included
only when the caller supplies it (the CLI does; tests and the
determinism check do not).

Exit-code mapping (PROJECT_BOOK section 9.3): COMPLETE 0, INCOMPLETE 1,
UNPROVABLE 2, INVALID_INPUT 3, INTERNAL_ERROR 4.
"""

from __future__ import annotations

import copy

from .chain import analyze_page_chain
from .digests import sha256_bytes, sha256_hex
from .errors import Finding, OracleError, ValidationError
from .jcs import canonicalize
from .multiset import analyze_key_multiset
from .output_audit import audit_output
from .parse import parse_json_bytes
from .validate import cross_field_checks, validate_trace_structure
from .verdict import VerdictInputs, derive_verdict

__all__ = [
    "audit_bundle",
    "audit_parsed",
    "verdict_exit_code",
    "REPORT_SCHEMA",
]

REPORT_SCHEMA = "pageintegrity.report/v1"
TRACE_SCHEMA = "pageintegrity.trace/v1"

_VERDICT_EXIT_CODES = {
    "COMPLETE": 0,
    "INCOMPLETE": 1,
    "UNPROVABLE": 2,
    "INVALID_INPUT": 3,
    "INTERNAL_ERROR": 4,
}


def verdict_exit_code(verdict: str) -> int:
    return _VERDICT_EXIT_CODES[verdict]


def _invalid_input_report(
    errors: list[OracleError], *, trace_bytes: bytes | None, generated_at: str | None
) -> dict:
    findings = [
        Finding(
            code=getattr(error, "code", "INVALID_INPUT"),
            field_path=getattr(error, "field_path", ""),
            message=getattr(error, "message", str(error)),
        )
        for error in errors
    ]
    report: dict = {
        "schema": REPORT_SCHEMA,
        "verdict": "INVALID_INPUT",
        "runId": None,
        "schemaVersion": TRACE_SCHEMA,
        "scopeSha256": None,
        "snapshot": None,
        "expectedTotal": None,
        "counts": {
            "pageCount": None,
            "pageRecordCount": None,
            "uniqueKeyCount": None,
            "duplicateKeyCount": None,
            "outputRecordCount": None,
            "expectedTotal": None,
        },
        "proofConditions": [],
        "findings": [f.to_dict() for f in sorted(findings, key=lambda x: x.sort_key())],
        "artifactHashes": {
            "traceSha256": sha256_bytes(trace_bytes) if trace_bytes is not None else None,
        },
        "assumptions": [],
        "limitations": ["the trace failed validation; no verdict can be derived"],
    }
    if generated_at is not None:
        report["generatedAt"] = generated_at
    return report


def audit_parsed(
    trace: dict,
    output_bytes: bytes | None,
    *,
    trace_bytes: bytes | None = None,
    generated_at: str | None = None,
) -> dict:
    """Audit an already-parsed trace dict.

    Runs structure validation, cross-field checks, the three analyzers
    and the verdict engine. Raises nothing for verdict-relevant input:
    validation failures are reported as INVALID_INPUT reports.
    """
    trace = copy.deepcopy(trace)
    structure_errors = validate_trace_structure(trace)
    if structure_errors:
        return _invalid_input_report(
            structure_errors, trace_bytes=trace_bytes, generated_at=generated_at
        )
    cross_errors = cross_field_checks(trace)
    if cross_errors:
        return _invalid_input_report(
            cross_errors, trace_bytes=trace_bytes, generated_at=generated_at
        )

    try:
        chain_findings = analyze_page_chain(trace)
        multiset_findings, multiset = analyze_key_multiset(trace)
        output_findings, output_result = audit_output(
            trace,
            output_bytes,
            key_usable=multiset.key_usable,
            all_captured=multiset.all_captured,
        )
    except ValidationError as exc:
        return _invalid_input_report(
            [exc], trace_bytes=trace_bytes, generated_at=generated_at
        )

    findings = sorted(
        chain_findings + multiset_findings + output_findings,
        key=lambda f: f.sort_key(),
    )
    inputs = VerdictInputs(
        key_usable=multiset.key_usable,
        all_captured=multiset.all_captured,
        total_authoritative=multiset.total_authoritative,
        counts_compared=multiset.counts_compared,
        output_provided=output_result.provided,
        output_bytes_present=output_result.bytes_present,
        output_multiset_compared=output_result.multiset_compared,
    )
    verdict, conditions, assumptions, limitations = derive_verdict(
        trace, findings, inputs
    )

    pages = trace.get("pages", [])
    expected_total = trace.get("expectedTotal", {})
    report: dict = {
        "schema": REPORT_SCHEMA,
        "verdict": verdict,
        "runId": trace.get("run", {}).get("id"),
        "schemaVersion": TRACE_SCHEMA,
        "scopeSha256": trace.get("scope", {}).get("sha256"),
        "snapshot": trace.get("snapshot"),
        "expectedTotal": expected_total,
        "counts": {
            "pageCount": len(pages),
            "pageRecordCount": multiset.page_record_count,
            "uniqueKeyCount": multiset.unique_key_count,
            "duplicateKeyCount": multiset.duplicate_key_count,
            "outputRecordCount": output_result.record_count,
            "expectedTotal": expected_total.get("value"),
        },
        "proofConditions": [c.to_dict() for c in conditions],
        "findings": [f.to_dict() for f in findings],
        "artifactHashes": {
            "traceSha256": (
                sha256_bytes(trace_bytes)
                if trace_bytes is not None
                else sha256_hex(canonicalize(trace))
            ),
            "traceSha256Kind": "bytes" if trace_bytes is not None else "canonical",
            "outputSha256": output_result.file_sha256,
            "outputSha256Claimed": trace.get("output", {}).get("sha256"),
        },
        "assumptions": assumptions,
        "limitations": limitations,
    }
    if generated_at is not None:
        report["generatedAt"] = generated_at
    return report


def audit_bundle(
    trace_bytes: bytes,
    output_bytes: bytes | None = None,
    *,
    generated_at: str | None = None,
) -> dict:
    """Audit one (trace.json bytes, output file bytes) bundle.

    output_bytes=None means no output file was supplied. A trace that
    declares an output file then reports OUTPUT_MISSING (INCOMPLETE);
    a trace that declares none reports the premise gap (UNPROVABLE).
    """
    try:
        trace = parse_json_bytes(trace_bytes)
    except OracleError as exc:
        return _invalid_input_report(
            [exc], trace_bytes=trace_bytes, generated_at=generated_at
        )
    if not isinstance(trace, dict):
        return _invalid_input_report(
            [
                ValidationError(
                    "SCHEMA_VIOLATION",
                    "trace top level must be a JSON object",
                    field_path="",
                )
            ],
            trace_bytes=trace_bytes,
            generated_at=generated_at,
        )
    return audit_parsed(trace, output_bytes, trace_bytes=trace_bytes, generated_at=generated_at)
