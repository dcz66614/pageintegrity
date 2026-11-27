"""Final-output-file audit for the PageIntegrity Oracle.

PROJECT_BOOK section 8.3 / 0.6:
- Parse JSONL (one JSON object per line; no BOM, no blank lines, no
  non-object records) or JSON_ARRAY (top-level array of objects).
- Recompute each record's rowSha256 from the full record via JCS.
- Extract each record's key via key.path and normalize it (keys.py),
  so output records compare with trace records as (key, rowSha256).
- Compare the output multiset M_output with the page multiset M_pages:
  order changes are not failures; a missing row (F10), an extra row
  (F11) or the same key with changed content (F12) are.
- The file's raw SHA-256 must equal output.sha256 and the parsed
  record count must equal output.recordCount.

Distinctions the Oracle draws, per section 0.5:
- output.path null (the trace declares no output file) is a premise
  gap -> UNPROVABLE, not a finding.
- output.path present but no output bytes supplied to the audit is a
  missing audited artifact -> INCOMPLETE (OUTPUT_MISSING).
- A malformed output file (BOM, blank line, non-object record) cannot
  be audited at all -> INVALID_INPUT (OUTPUT_PARSE_ERROR), fail-closed.
- A missing key inside an output record, or a key that cannot be
  normalized, is an observable inconsistency -> INCOMPLETE.

The multiset comparison is suspended (not passed) when the page side
is incomplete — any uncaptured page, or no usable stable key — because
the output may legitimately hold records the pages never captured.
"""

from __future__ import annotations

from collections import Counter

from .digests import row_sha256, sha256_bytes
from .errors import (
    MAX_CANONICAL_RECORD_BYTES,
    MAX_OUTPUT_BYTES,
    Finding,
    ValidationError,
)
from .jcs import canonicalize
from .keys import key_fingerprint, normalize_output_key
from .parse import parse_json_bytes, parse_json_text

__all__ = ["audit_output", "OutputResult"]


class OutputResult:
    """Parsed-output facts for the verdict layer and the report."""

    def __init__(self) -> None:
        self.provided = False  # trace declares an output file
        self.bytes_present = False  # output bytes were supplied
        self.record_count: int | None = None
        self.file_sha256: str | None = None
        self.multiset_compared = False
        self.records: list = []


def _check_record_size(record) -> None:
    if len(canonicalize(record).encode("utf-8")) > MAX_CANONICAL_RECORD_BYTES:
        raise ValidationError(
            "RECORD_TOO_LARGE",
            "a single canonical record exceeds 1 MiB",
            field_path="/output",
        )


def _parse_jsonl(data: bytes) -> list:
    if data.startswith(b"\xef\xbb\xbf"):
        raise ValidationError(
            "OUTPUT_PARSE_ERROR", "JSONL output must not start with a BOM", "/output"
        )
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValidationError(
            "OUTPUT_PARSE_ERROR", f"output is not valid UTF-8: {exc}", "/output"
        ) from None
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()  # the trailing newline terminates the last record
    records: list = []
    for line_no, line in enumerate(lines, start=1):
        if line.strip() == "":
            raise ValidationError(
                "OUTPUT_PARSE_ERROR",
                f"JSONL blank record line {line_no}",
                "/output",
            )
        try:
            record = parse_json_text(line)
        except Exception as exc:  # parse errors are input failures
            code = getattr(exc, "code", "OUTPUT_PARSE_ERROR")
            raise ValidationError(
                "OUTPUT_PARSE_ERROR",
                f"JSONL line {line_no} is not a JSON object record: {exc}",
                "/output",
            ) from None
        if not isinstance(record, dict):
            raise ValidationError(
                "OUTPUT_PARSE_ERROR",
                f"JSONL line {line_no} is not a JSON object",
                "/output",
            )
        _check_record_size(record)
        records.append(record)
    return records


def _parse_json_array(data: bytes) -> list:
    try:
        value = parse_json_bytes(data)
    except Exception as exc:
        code = getattr(exc, "code", "OUTPUT_PARSE_ERROR")
        raise ValidationError(
            "OUTPUT_PARSE_ERROR", f"JSON_ARRAY output is not valid JSON: {exc}", "/output"
        ) from None
    if not isinstance(value, list):
        raise ValidationError(
            "OUTPUT_PARSE_ERROR",
            "JSON_ARRAY output top level must be an array",
            "/output",
        )
    for member in value:
        if not isinstance(member, dict):
            raise ValidationError(
                "OUTPUT_PARSE_ERROR",
                "JSON_ARRAY output members must be JSON objects",
                "/output",
            )
        _check_record_size(member)
    return value


def audit_output(
    trace: dict,
    output_bytes: bytes | None,
    *,
    key_usable: bool,
    all_captured: bool,
) -> tuple[list[Finding], OutputResult]:
    findings: list[Finding] = []
    result = OutputResult()
    output = trace.get("output", {})
    if output.get("path") is None:
        return findings, result  # no output file declared: premise gap
    result.provided = True
    if output_bytes is None:
        findings.append(
            Finding(
                code="OUTPUT_MISSING",
                field_path="/output/path",
                expected=f"output file {output.get('path')!r} supplied for audit",
                actual="no output bytes supplied",
                family="",
                message="the trace declares an output file but none was supplied",
            )
        )
        return findings, result
    result.bytes_present = True
    if len(output_bytes) > MAX_OUTPUT_BYTES:
        raise ValidationError(
            "OUTPUT_TOO_LARGE",
            f"output file exceeds the 128 MiB v1 limit ({len(output_bytes)} bytes)",
            "/output",
        )
    result.file_sha256 = sha256_bytes(output_bytes)
    fmt = output.get("format")
    if fmt == "JSONL":
        records = _parse_jsonl(output_bytes)
    elif fmt == "JSON_ARRAY":
        records = _parse_json_array(output_bytes)
    else:  # schema layer guarantees JSONL | JSON_ARRAY
        raise ValidationError(
            "OUTPUT_PARSE_ERROR", f"unsupported output format {fmt!r}", "/output/format"
        )
    result.records = records
    result.record_count = len(records)

    claimed_sha = output.get("sha256")
    if claimed_sha is not None and claimed_sha != result.file_sha256:
        findings.append(
            Finding(
                code="OUTPUT_SHA256_MISMATCH",
                field_path="/output/sha256",
                expected=claimed_sha,
                actual=result.file_sha256,
                family="",
                message="output file bytes do not match the claimed SHA-256",
            )
        )
    claimed_count = output.get("recordCount")
    if claimed_count is not None and int(claimed_count) != len(records):
        findings.append(
            Finding(
                code="OUTPUT_RECORD_COUNT_MISMATCH",
                field_path="/output/recordCount",
                expected=str(claimed_count),
                actual=str(len(records)),
                family="",
                message=(
                    f"output file holds {len(records)} records, "
                    f"trace claims {claimed_count}"
                ),
            )
        )

    if not key_usable or not all_captured:
        # The page side is incomplete: the output may legitimately hold
        # records the pages never captured. Suspend the comparison.
        return findings, result

    key_spec = trace.get("key", {})
    pages = trace.get("pages", [])
    m_pages: Counter[tuple] = Counter()
    for page in pages:
        if page.get("recordsCaptured") is not True:
            continue
        for record in page.get("records", []):
            m_pages[(record.get("key"), record.get("rowSha256"))] += 1

    m_output: Counter[tuple] = Counter()
    for record in records:
        normalized = normalize_output_key(record, key_spec)
        if normalized is None:
            findings.append(
                Finding(
                    code="OUTPUT_RECORD_KEY_MISSING",
                    field_path="/output",
                    expected=f"every output record to carry key at {key_spec.get('path')!r}",
                    actual="record without a usable key",
                    family="",
                    message="an output record has no usable key at key.path",
                )
            )
            continue
        m_output[(normalized, row_sha256(record))] += 1
    result.multiset_compared = True

    # Per-key comparison: missing instance (F10), extra instance (F11),
    # or same key with changed content (F12). A side whose digest
    # multiset is a subset of the other's means missing/extra instances
    # of known rows; digests on both sides that match neither mean the
    # row content changed.
    page_keys = {key for key, _ in m_pages}
    output_keys = {key for key, _ in m_output}
    for key in sorted(page_keys | output_keys):
        page_digests: Counter[str] = Counter()
        for (k, d), count in m_pages.items():
            if k == key:
                page_digests[d] += count
        output_digests: Counter[str] = Counter()
        for (k, d), count in m_output.items():
            if k == key:
                output_digests[d] += count
        if page_digests == output_digests:
            continue
        page_only = page_digests - output_digests
        output_only = output_digests - page_digests
        if not output_only:
            # Every output digest is accounted for on the page side;
            # the page side holds extra instances -> missing rows.
            for digest, count in sorted(page_only.items()):
                findings.append(
                    Finding(
                        code="OUTPUT_MISSING_RECORD",
                        key_fingerprint=key_fingerprint(key),
                        field_path="/output",
                        expected=f"{count} output row(s) with key digest {digest[:12]}...",
                        actual="0",
                        family="F10",
                        message=(
                            f"output is missing {count} row(s) present in "
                            "the page records"
                        ),
                    )
                )
        elif not page_only:
            for digest, count in sorted(output_only.items()):
                findings.append(
                    Finding(
                        code="OUTPUT_EXTRA_RECORD",
                        key_fingerprint=key_fingerprint(key),
                        field_path="/output",
                        expected="0 output rows beyond the page records",
                        actual=f"{count} row(s)",
                        family="F11",
                        message=(
                            f"output holds {count} extra row(s) absent from "
                            "the page records"
                        ),
                    )
                )
        else:
            findings.append(
                Finding(
                    code="OUTPUT_ROW_CHANGED",
                    key_fingerprint=key_fingerprint(key),
                    field_path="/output",
                    expected=f"row digests {sorted(page_digests.elements())}",
                    actual=f"row digests {sorted(output_digests.elements())}",
                    family="F12",
                    message=(
                        "output row content changed for a key present in "
                        "the page records"
                    ),
                )
            )
    if m_output != m_pages:
        findings.append(
            Finding(
                code="PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
                field_path="/output",
                expected=f"output multiset == page multiset ({sum(m_pages.values())} rows)",
                actual=f"output multiset has {sum(m_output.values())} rows",
                family="",
                message="output (key,rowSha256) multiset differs from the page multiset",
            )
        )
    return findings, result
