"""Error and finding types for the PageIntegrity Oracle.

Error codes mirror the T002 validator's stable codes (VALIDATOR_NOTES D9)
so the Oracle and the TypeScript implementation agree on what an input
failure is called. Finding codes are the Oracle's own stable vocabulary,
anchored to PROJECT_BOOK sections in ORACLE_CONTRACT.md.
"""

from __future__ import annotations

from dataclasses import dataclass, field

__all__ = [
    "OracleError",
    "ParseError",
    "DuplicatePropertyError",
    "MaxDepthExceededError",
    "FieldTooLargeError",
    "ValidationError",
    "Finding",
    "ProofCondition",
]

# v1 capacity bounds (PROJECT_BOOK section 0.6; parse bounds fixed by
# VALIDATOR_NOTES D7 so the Oracle uses the same numbers as T002).
MAX_JSON_DEPTH = 100
MAX_STRING_BYTES = 1 * 1024 * 1024  # 1 MiB per single string value
MAX_TOTAL_RECORDS = 100_000
MAX_PAGES = 1_000
MAX_OUTPUT_BYTES = 128 * 1024 * 1024  # 128 MiB
MAX_CANONICAL_RECORD_BYTES = 1 * 1024 * 1024  # 1 MiB per record


class OracleError(Exception):
    """Base class. ``code`` is the stable machine-readable code."""

    code = "INTERNAL_ERROR"

    def __init__(self, message: str, field_path: str = "") -> None:
        super().__init__(message)
        self.message = message
        self.field_path = field_path


class ParseError(OracleError):
    """Malformed JSON, BOM, trailing content, bad escape, lone surrogate,
    non-finite number, invalid UTF-8 bytes (PROJECT_BOOK section 0.6)."""

    code = "PARSE_ERROR"


class DuplicatePropertyError(OracleError):
    """Duplicate JSON object property, with its JSON Pointer path
    (PROJECT_BOOK section 0.6)."""

    code = "DUPLICATE_PROPERTY"


class MaxDepthExceededError(OracleError):
    """Nesting deeper than MAX_JSON_DEPTH (VALIDATOR_NOTES D7)."""

    code = "MAX_DEPTH_EXCEEDED"


class FieldTooLargeError(OracleError):
    """A single string value larger than MAX_STRING_BYTES (D7)."""

    code = "FIELD_TOO_LARGE"


class ValidationError(OracleError):
    """A frozen-schema or cross-field rule failure. ``code`` is set by the
    caller to one of the stable validation codes."""

    def __init__(self, code: str, message: str, field_path: str = "") -> None:
        super().__init__(message, field_path)
        self.code = code


@dataclass(frozen=True)
class Finding:
    """One observed contradiction or input defect.

    ``family`` is the PROJECT_BOOK section 4.2 fault family (F01..F12)
    when the finding is an instance of one, else "".
    ``severity`` is always "BLOCKING" for verdict-relevant findings:
    any finding makes the verdict INCOMPLETE (PROJECT_BOOK section 8.4).
    """

    code: str
    severity: str = "BLOCKING"
    page_index: int | None = None
    key_fingerprint: str = ""
    field_path: str = ""
    expected: str = ""
    actual: str = ""
    family: str = ""
    message: str = ""

    def sort_key(self) -> tuple:
        return (
            -1 if self.page_index is None else self.page_index,
            self.code,
            self.field_path,
            self.key_fingerprint,
            self.message,
        )

    def to_dict(self) -> dict:
        return {
            "code": self.code,
            "severity": self.severity,
            "pageIndex": self.page_index,
            "keyFingerprint": self.key_fingerprint,
            "fieldPath": self.field_path,
            "expected": self.expected,
            "actual": self.actual,
            "family": self.family,
            "message": self.message,
        }


@dataclass
class ProofCondition:
    """One COMPLETE premise (PROJECT_BOOK section 0.5 / 9.1).

    status is PASS / FAIL / UNKNOWN. A FAIL means the premise is known
    missing or false; UNKNOWN means it could not be evaluated because
    the evidence it needs was not provided.
    """

    condition_id: str
    status: str  # PASS | FAIL | UNKNOWN
    evidence_refs: list[str] = field(default_factory=list)
    message: str = ""

    def to_dict(self) -> dict:
        return {
            "conditionId": self.condition_id,
            "status": self.status,
            "evidenceRefs": self.evidence_refs,
            "message": self.message,
        }
