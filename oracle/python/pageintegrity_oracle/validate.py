"""Structural and cross-field validation of pageintegrity.trace/v1.

This is a hand-written mirror of the frozen JSON Schema
(specs/pageintegrity.trace.v1.schema.json) plus the cross-field rules
TRACE_CONTRACT section 5 assigns to the validator (T002). It is derived
from the frozen schema and contract text, not from the TypeScript
validator; the stable error codes match VALIDATOR_NOTES D9 so the two
implementations agree on what a failure is called.

Layer order (VALIDATOR_NOTES D1): schema errors are reported before
cross-field errors; within a layer, checks run in the fixed document
order below, so the first error is deterministic.
"""

from __future__ import annotations

import re
from datetime import datetime

from .digests import page_sha256
from .errors import MAX_PAGES, ValidationError

__all__ = ["validate_trace_structure", "cross_field_checks", "is_integer_number"]

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_UTC_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|\+00:00)$"
)
_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")
_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
_INT_KEY_RE = re.compile(r"^(0|-?[1-9][0-9]*)$")
_OUTPUT_PATH_RE = re.compile(
    r"^(?!/)(?![A-Za-z]:)(?!\\\\)(?!.*(^|/)\.\.(/|$)).+$"
)
# PLAIN-cursor credential/URL scan (VALIDATOR_NOTES D2), in order.
_CURSOR_PATTERNS = [
    (re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://"), "scheme URL"),
    (re.compile(r"^//"), "protocol-relative URL"),
    (re.compile(r"/authorization", re.IGNORECASE), "Authorization header name"),
    (re.compile(r"/cookie", re.IGNORECASE), "Cookie header name"),
    (re.compile(r"/secret", re.IGNORECASE), "secret marker"),
    (re.compile(r"/password", re.IGNORECASE), "password marker"),
    (
        re.compile(r"(^|[?&;])(api[-_]?key|access[-_]?token|passwd)(=|:)", re.IGNORECASE),
        "credential query parameter",
    ),
    (re.compile(r"^bearer\s", re.IGNORECASE), "Bearer token prefix"),
]

_SCHEMA_CONST = "pageintegrity.trace/v1"
_MIN_LENGTH_1 = (
    "/run/id",
    "/run/source/label",
    "/run/source/producer",
    "/run/source/producerVersion",
    "/snapshot/id",
    "/expectedTotal/snapshotId",
    "/output/path",
)


def is_integer_number(value) -> bool:
    """True for a JSON integer (parsed numbers arrive as floats)."""
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and value.is_integer()


def _is_str(value) -> bool:
    return isinstance(value, str)


def _is_bool(value) -> bool:
    return isinstance(value, bool)


def _check_object(value, path: str, errors: list[ValidationError]) -> bool:
    if not isinstance(value, dict):
        errors.append(
            ValidationError("SCHEMA_VIOLATION", f"expected object at {path}", path)
        )
        return False
    return True


def _check_required(obj: dict, required: list[str], path: str, errors: list) -> None:
    for key in required:
        if key not in obj:
            errors.append(
                ValidationError(
                    "SCHEMA_VIOLATION",
                    f"missing required property {key!r}",
                    f"{path}/{key}",
                )
            )


def _check_no_additional(obj: dict, allowed: set[str], path: str, errors: list) -> None:
    for key in sorted(obj.keys()):
        if key not in allowed:
            errors.append(
                ValidationError(
                    "SCHEMA_VIOLATION",
                    f"additional property {key!r} is not allowed",
                    f"{path}/{key}",
                )
            )


def _check_str(value, path: str, errors: list, *, nullable: bool = False,
               min_length: int | None = None, pattern=None) -> None:
    if value is None and nullable:
        return
    if not _is_str(value):
        errors.append(
            ValidationError("SCHEMA_VIOLATION", "expected string", path)
        )
        return
    if min_length is not None and len(value) < min_length:
        errors.append(
            ValidationError(
                "SCHEMA_VIOLATION",
                f"string shorter than minLength {min_length}",
                path,
            )
        )
    if pattern is not None and not pattern.match(value):
        errors.append(
            ValidationError(
                "SCHEMA_VIOLATION",
                f"string does not match required pattern {pattern.pattern!r}",
                path,
            )
        )


def _check_enum(value, allowed, path: str, errors: list, *, nullable: bool = False) -> None:
    if value is None and nullable:
        return
    if value not in allowed:
        errors.append(
            ValidationError(
                "SCHEMA_VIOLATION",
                f"value {value!r} is not one of {sorted(a for a in allowed if a is not None)}",
                path,
            )
        )


def _check_int(value, path: str, errors: list, *, nullable: bool = False,
               minimum: int | None = None) -> None:
    if value is None and nullable:
        return
    if not is_integer_number(value):
        errors.append(
            ValidationError("SCHEMA_VIOLATION", "expected integer", path)
        )
        return
    if minimum is not None and value < minimum:
        errors.append(
            ValidationError(
                "SCHEMA_VIOLATION", f"integer below minimum {minimum}", path
            )
        )


def _parse_utc(text: str):
    """Parse an ISO-8601 UTC timestamp; None when unparseable."""
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed


def _check_utc(value, path: str, errors: list, *, nullable: bool = False) -> None:
    if value is None and nullable:
        return
    if not _is_str(value) or not _UTC_RE.match(value) or _parse_utc(value) is None:
        errors.append(
            ValidationError(
                "SCHEMA_VIOLATION",
                "expected an ISO-8601 UTC timestamp (Z or +00:00 suffix)",
                path,
            )
        )


def _check_json_pointer(value, path: str, errors: list) -> None:
    if value is None:
        return
    if not _is_str(value):
        errors.append(
            ValidationError("SCHEMA_VIOLATION", "expected string or null", path)
        )
        return
    if value == "":
        return
    if not value.startswith("/"):
        errors.append(
            ValidationError(
                "SCHEMA_VIOLATION", "JSON Pointer must be empty or start with '/'", path
            )
        )
        return
    i = 0
    while i < len(value):
        if value[i] == "~":
            if i + 1 >= len(value) or value[i + 1] not in "01":
                errors.append(
                    ValidationError(
                        "SCHEMA_VIOLATION",
                        "invalid '~' escape in JSON Pointer",
                        path,
                    )
                )
                return
            i += 2
        else:
            i += 1


def _check_cursor_ref(value, path: str, errors: list) -> None:
    if value is None:
        return
    if not _check_object(value, path, errors):
        return
    _check_required(value, ["encoding", "value"], path, errors)
    _check_no_additional(value, {"encoding", "value"}, path, errors)
    encoding = value.get("encoding")
    _check_enum(encoding, ["PLAIN", "SHA256"], f"{path}/encoding", errors)
    _check_str(value.get("value"), f"{path}/value", errors, min_length=1)
    if _is_str(value.get("value")):
        if encoding == "PLAIN" and _SCHEME_RE.match(value["value"]):
            errors.append(
                ValidationError(
                    "SCHEMA_VIOLATION",
                    "PLAIN cursor must not be a scheme:// URL",
                    f"{path}/value",
                )
            )
        if encoding == "SHA256" and not _SHA256_RE.match(value["value"]):
            errors.append(
                ValidationError(
                    "SCHEMA_VIOLATION",
                    "SHA256 cursor value must be a 64-digit lowercase hex digest",
                    f"{path}/value",
                )
            )


def validate_trace_structure(trace) -> list[ValidationError]:
    """Schema layer: mirror of the frozen JSON Schema. Returns all errors
    found, in fixed document order (empty list means schema-valid)."""
    errors: list[ValidationError] = []
    if not _check_object(trace, "", errors):
        return errors
    _check_required(
        trace,
        ["schema", "run", "capture", "scope", "snapshot", "key",
         "expectedTotal", "pages", "output"],
        "",
        errors,
    )
    _check_no_additional(
        trace,
        {"schema", "run", "capture", "scope", "snapshot", "key",
         "expectedTotal", "pages", "output"},
        "",
        errors,
    )
    if "schema" in trace and trace["schema"] != _SCHEMA_CONST:
        errors.append(
            ValidationError(
                "SCHEMA_VIOLATION",
                f"schema must be the literal {_SCHEMA_CONST!r}",
                "/schema",
            )
        )

    # run
    run = trace.get("run")
    if _check_object(run, "/run", errors):
        _check_required(run, ["id", "startedAt", "finishedAt", "source"], "/run", errors)
        _check_no_additional(run, {"id", "startedAt", "finishedAt", "source"}, "/run", errors)
        _check_str(run.get("id"), "/run/id", errors, min_length=1)
        _check_utc(run.get("startedAt"), "/run/startedAt", errors)
        _check_utc(run.get("finishedAt"), "/run/finishedAt", errors)
        source = run.get("source")
        if _check_object(source, "/run/source", errors):
            _check_required(
                source, ["kind", "label", "producer", "producerVersion"],
                "/run/source", errors,
            )
            _check_no_additional(
                source, {"kind", "label", "producer", "producerVersion"},
                "/run/source", errors,
            )
            _check_enum(source.get("kind"), ["N8N", "DLT", "GENERIC"], "/run/source/kind", errors)
            _check_str(source.get("label"), "/run/source/label", errors, min_length=1)
            _check_str(source.get("producer"), "/run/source/producer", errors, min_length=1)
            _check_str(source.get("producerVersion"), "/run/source/producerVersion", errors, min_length=1)

    # capture
    capture = trace.get("capture")
    if _check_object(capture, "/capture", errors):
        _check_required(capture, ["mode"], "/capture", errors)
        _check_no_additional(capture, {"mode"}, "/capture", errors)
        _check_enum(capture.get("mode"), ["INSTRUMENTED", "MANUAL"], "/capture/mode", errors)

    # scope (sha256 is optional; when present it must be a digest, never null)
    scope = trace.get("scope")
    if _check_object(scope, "/scope", errors):
        _check_no_additional(scope, {"sha256"}, "/scope", errors)
        if "sha256" in scope:
            _check_str(scope.get("sha256"), "/scope/sha256", errors, pattern=_SHA256_RE)

    # snapshot
    snapshot = trace.get("snapshot")
    if _check_object(snapshot, "/snapshot", errors):
        _check_required(snapshot, ["kind", "id", "capturedAt", "scopeSha256"], "/snapshot", errors)
        _check_no_additional(snapshot, {"kind", "id", "capturedAt", "scopeSha256"}, "/snapshot", errors)
        _check_enum(
            snapshot.get("kind"),
            ["SOURCE_SNAPSHOT", "IMMUTABLE_EXPORT", "UNKNOWN"],
            "/snapshot/kind", errors,
        )
        _check_str(snapshot.get("id"), "/snapshot/id", errors, nullable=True, min_length=1)
        _check_utc(snapshot.get("capturedAt"), "/snapshot/capturedAt", errors, nullable=True)
        _check_str(snapshot.get("scopeSha256"), "/snapshot/scopeSha256", errors, nullable=True, pattern=_SHA256_RE)

    # key
    key = trace.get("key")
    if _check_object(key, "/key", errors):
        _check_required(
            key, ["path", "type", "encoding", "uniqueWithinSnapshot", "uniquenessBasis"],
            "/key", errors,
        )
        _check_no_additional(
            key, {"path", "type", "encoding", "uniqueWithinSnapshot", "uniquenessBasis"},
            "/key", errors,
        )
        _check_json_pointer(key.get("path"), "/key/path", errors)
        _check_enum(key.get("type"), ["STRING", "INTEGER", "UUID", None], "/key/type", errors, nullable=True)
        _check_enum(key.get("encoding"), ["PLAIN", "SHA256", None], "/key/encoding", errors, nullable=True)
        if not _is_bool(key.get("uniqueWithinSnapshot")):
            errors.append(
                ValidationError(
                    "SCHEMA_VIOLATION", "expected boolean", "/key/uniqueWithinSnapshot"
                )
            )
        _check_enum(
            key.get("uniquenessBasis"),
            ["SOURCE_CONSTRAINT", "SOURCE_CONTRACT", "USER_ASSERTED", "UNKNOWN"],
            "/key/uniquenessBasis", errors,
        )

    # expectedTotal
    expected_total = trace.get("expectedTotal")
    if _check_object(expected_total, "/expectedTotal", errors):
        _check_required(
            expected_total, ["value", "basis", "snapshotId", "scopeSha256"],
            "/expectedTotal", errors,
        )
        _check_no_additional(
            expected_total, {"value", "basis", "snapshotId", "scopeSha256"},
            "/expectedTotal", errors,
        )
        _check_int(expected_total.get("value"), "/expectedTotal/value", errors, nullable=True, minimum=0)
        _check_enum(
            expected_total.get("basis"),
            ["SOURCE_COUNT", "USER_ASSERTED", "UNKNOWN"],
            "/expectedTotal/basis", errors,
        )
        _check_str(expected_total.get("snapshotId"), "/expectedTotal/snapshotId", errors, nullable=True, min_length=1)
        _check_str(expected_total.get("scopeSha256"), "/expectedTotal/scopeSha256", errors, nullable=True, pattern=_SHA256_RE)

    # pages
    pages = trace.get("pages")
    if isinstance(pages, list):
        if len(pages) < 1 or len(pages) > MAX_PAGES:
            errors.append(
                ValidationError(
                    "SCHEMA_VIOLATION",
                    f"pages must hold 1..{MAX_PAGES} pages",
                    "/pages",
                )
            )
        for index, page in enumerate(pages):
            page_path = f"/pages/{index}"
            if not _check_object(page, page_path, errors):
                continue
            _check_required(
                page,
                ["index", "requestCursor", "returnCursor", "hasMore",
                 "recordsCaptured", "records", "pageSha256"],
                page_path, errors,
            )
            _check_no_additional(
                page,
                {"index", "requestCursor", "returnCursor", "hasMore",
                 "recordsCaptured", "records", "pageSha256"},
                page_path, errors,
            )
            _check_int(page.get("index"), f"{page_path}/index", errors, minimum=0)
            if index == 0:
                if page.get("index") != 0:
                    errors.append(
                        ValidationError(
                            "SCHEMA_VIOLATION",
                            "first page index must be 0",
                            f"{page_path}/index",
                        )
                    )
                if page.get("requestCursor") is not None:
                    errors.append(
                        ValidationError(
                            "SCHEMA_VIOLATION",
                            "first page requestCursor must be null",
                            f"{page_path}/requestCursor",
                        )
                    )
            _check_cursor_ref(page.get("requestCursor"), f"{page_path}/requestCursor", errors)
            _check_cursor_ref(page.get("returnCursor"), f"{page_path}/returnCursor", errors)
            if not _is_bool(page.get("hasMore")):
                errors.append(
                    ValidationError("SCHEMA_VIOLATION", "expected boolean", f"{page_path}/hasMore")
                )
            if not _is_bool(page.get("recordsCaptured")):
                errors.append(
                    ValidationError(
                        "SCHEMA_VIOLATION", "expected boolean", f"{page_path}/recordsCaptured"
                    )
                )
            records = page.get("records")
            if isinstance(records, list):
                if len(records) > 100_000:
                    errors.append(
                        ValidationError(
                            "SCHEMA_VIOLATION",
                            "a single page must hold at most 100,000 records",
                            f"{page_path}/records",
                        )
                    )
                for r_index, record in enumerate(records):
                    record_path = f"{page_path}/records/{r_index}"
                    if not _check_object(record, record_path, errors):
                        continue
                    _check_required(record, ["key", "rowSha256"], record_path, errors)
                    _check_no_additional(record, {"key", "rowSha256"}, record_path, errors)
                    _check_str(record.get("key"), f"{record_path}/key", errors, min_length=1)
                    _check_str(record.get("rowSha256"), f"{record_path}/rowSha256", errors, pattern=_SHA256_RE)
            else:
                errors.append(
                    ValidationError(
                        "SCHEMA_VIOLATION", "expected array", f"{page_path}/records"
                    )
                )
            _check_str(page.get("pageSha256"), f"{page_path}/pageSha256", errors, nullable=True, pattern=_SHA256_RE)
    else:
        errors.append(
            ValidationError("SCHEMA_VIOLATION", "expected array", "/pages")
        )

    # output
    output = trace.get("output")
    if _check_object(output, "/output", errors):
        _check_required(output, ["path", "format", "sha256", "recordCount"], "/output", errors)
        _check_no_additional(output, {"path", "format", "sha256", "recordCount"}, "/output", errors)
        _check_str(output.get("path"), "/output/path", errors, nullable=True, min_length=1, pattern=_OUTPUT_PATH_RE)
        _check_enum(output.get("format"), ["JSONL", "JSON_ARRAY"], "/output/format", errors)
        _check_str(output.get("sha256"), "/output/sha256", errors, nullable=True, pattern=_SHA256_RE)
        _check_int(output.get("recordCount"), "/output/recordCount", errors, nullable=True, minimum=0)

    # Root allOf: record-key shape depends on key.type / key.encoding
    # (TRACE_CONTRACT section 8 decision 4). Only when both are non-null.
    if isinstance(key, dict) and isinstance(pages, list):
        encoding = key.get("encoding")
        key_type = key.get("type")
        key_pattern = None
        if encoding == "SHA256":
            key_pattern = _SHA256_RE
        elif encoding == "PLAIN" and key_type == "INTEGER":
            key_pattern = _INT_KEY_RE
        elif encoding == "PLAIN" and key_type == "UUID":
            key_pattern = _UUID_RE
        if key_pattern is not None:
            for p_index, page in enumerate(pages):
                if not isinstance(page, dict):
                    continue
                records = page.get("records")
                if not isinstance(records, list):
                    continue
                for r_index, record in enumerate(records):
                    if not isinstance(record, dict):
                        continue
                    record_key = record.get("key")
                    if _is_str(record_key) and not key_pattern.match(record_key):
                        errors.append(
                            ValidationError(
                                "SCHEMA_VIOLATION",
                                "record key does not match the canonical form for "
                                f"key.type={key_type} key.encoding={encoding}",
                                f"/pages/{p_index}/records/{r_index}/key",
                            )
                        )
    return errors


def cross_field_checks(trace) -> list[ValidationError]:
    """Cross-field layer (TRACE_CONTRACT section 5): rules the schema
    cannot express. Assumes the trace passed the schema layer."""
    errors: list[ValidationError] = []
    run = trace.get("run", {})
    started = _parse_utc(run.get("startedAt")) if _is_str(run.get("startedAt")) else None
    finished = _parse_utc(run.get("finishedAt")) if _is_str(run.get("finishedAt")) else None
    if started is not None and finished is not None and finished < started:
        errors.append(
            ValidationError(
                "FINISHED_BEFORE_STARTED",
                "run.finishedAt is earlier than run.startedAt",
                "/run/finishedAt",
            )
        )

    pages = trace.get("pages", [])
    total_records = sum(
        len(page.get("records", [])) for page in pages if isinstance(page, dict)
    )
    if total_records > 100_000:
        errors.append(
            ValidationError(
                "TOTAL_RECORDS_EXCEEDED",
                f"cross-page record total {total_records} exceeds 100,000",
                "/pages",
            )
        )

    for p_index, page in enumerate(pages):
        page_path = f"/pages/{p_index}"
        captured = page.get("recordsCaptured")
        digest = page.get("pageSha256")
        records = page.get("records", [])
        if captured is True and digest is None:
            errors.append(
                ValidationError(
                    "PAGE_SHA256_MISSING",
                    "a captured page must carry its pageSha256",
                    f"{page_path}/pageSha256",
                )
            )
        elif captured is False and digest is not None:
            errors.append(
                ValidationError(
                    "PAGE_SHA256_UNEXPECTED",
                    "an uncaptured page must not claim a pageSha256",
                    f"{page_path}/pageSha256",
                )
            )
        elif captured is True and digest is not None:
            pairs = [(r.get("key"), r.get("rowSha256")) for r in records]
            if page_sha256(pairs) != digest:
                errors.append(
                    ValidationError(
                        "PAGE_SHA256_MISMATCH",
                        "recorded pageSha256 does not match the recomputed digest",
                        f"{page_path}/pageSha256",
                    )
                )

    # PLAIN-cursor credential/URL scan (VALIDATOR_NOTES D2).
    for p_index, page in enumerate(pages):
        for slot in ("requestCursor", "returnCursor"):
            cursor = page.get(slot)
            if not isinstance(cursor, dict):
                continue
            if cursor.get("encoding") != "PLAIN":
                continue
            value = cursor.get("value")
            if not _is_str(value):
                continue
            for pattern, reason in _CURSOR_PATTERNS:
                if pattern.search(value):
                    errors.append(
                        ValidationError(
                            "CURSOR_CREDENTIAL",
                            f"PLAIN cursor contains {reason}: {value!r}",
                            f"/pages/{p_index}/{slot}/value",
                        )
                    )
                    break
    return errors
