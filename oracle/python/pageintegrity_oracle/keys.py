"""Record-key extraction and normalization for the PageIntegrity Oracle.

PROJECT_BOOK section 0.2:
- key.path is a JSON Pointer (RFC 6901) into each record; the value at
  that path is the record's raw key.
- key.type: STRING / INTEGER / UUID (v1 has no float keys).
- key.encoding: PLAIN stores the normalized key as-is; SHA256 stores
  the SHA-256 hex of the normalized key string (verified against the
  clean-sha256-keys fixture: trace key == sha256(lowercase uuid string)).
- Normalization: integers are decimal strings with no leading zeros;
  UUIDs are lowercase standard hyphenated form; strings keep their
  original Unicode sequence (no case folding, no trim).

A trace record's key is already normalized (the schema enforces the
shape per encoding/type); an output record's key is normalized here
from the raw record value, so the two sides can be compared as
(key, rowSha256) pairs.
"""

from __future__ import annotations

import hashlib
import re

__all__ = [
    "resolve_pointer",
    "normalize_key_value",
    "normalize_output_key",
    "key_fingerprint",
    "is_uuid",
]

_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)


def is_uuid(text: str) -> bool:
    return bool(_UUID_RE.match(text))


def resolve_pointer(record, pointer: str):
    """Resolve a JSON Pointer (RFC 6901) into a record.

    Returns (found: bool, value). "" points at the whole document.
    Array indices are decimal; "-" (append) never resolves.
    """
    if pointer == "":
        return True, record
    if not pointer.startswith("/"):
        return False, None
    current = record
    for raw_token in pointer[1:].split("/"):
        token = raw_token.replace("~1", "/").replace("~0", "~")
        if isinstance(current, dict):
            if token not in current:
                return False, None
            current = current[token]
        elif isinstance(current, list):
            if not token.isdigit():
                return False, None
            index = int(token)
            if index >= len(current):
                return False, None
            current = current[index]
        else:
            return False, None
    return True, current


def normalize_key_value(raw, key_type: str | None) -> str | None:
    """Normalize a raw key value to its canonical string form.

    Returns None when the value cannot be a key of the declared type
    (wrong JSON type, non-integral number, malformed UUID).
    """
    if key_type == "STRING":
        return raw if isinstance(raw, str) else None
    if key_type == "INTEGER":
        # Numbers arrive as floats (parse.py); accept integral floats
        # and ints. Reject bools (bool is an int subclass in Python).
        if isinstance(raw, bool):
            return None
        if isinstance(raw, int):
            value = raw
        elif isinstance(raw, float):
            if raw != int(raw) or abs(raw) >= 2**53:
                return None
            value = int(raw)
        elif isinstance(raw, str):
            # A JSON string holding a decimal integer is not a v1
            # integer key; the trace schema requires the canonical
            # decimal string form for record keys, but an output
            # record's raw value must be a JSON number to be an
            # INTEGER key. Treat a string as unusable here.
            return None
        else:
            return None
        return str(value)
    if key_type == "UUID":
        if not isinstance(raw, str):
            return None
        lowered = raw.lower()
        return lowered if is_uuid(lowered) else None
    return None


def normalize_output_key(record, key_spec: dict) -> str | None:
    """Extract and normalize the key of one output record.

    Applies key.path, then key.type normalization, then key.encoding:
    PLAIN returns the normalized key; SHA256 returns the SHA-256 hex of
    the normalized key string. Returns None when the key cannot be
    extracted or normalized (the caller reports OUTPUT_RECORD_KEY_MISSING).
    """
    path = key_spec.get("path")
    key_type = key_spec.get("type")
    encoding = key_spec.get("encoding")
    if path is None or key_type is None or encoding is None:
        return None
    found, raw = resolve_pointer(record, path)
    if not found:
        return None
    normalized = normalize_key_value(raw, key_type)
    if normalized is None:
        return None
    if encoding == "PLAIN":
        return normalized
    if encoding == "SHA256":
        return hashlib.sha256(normalized.encode("utf-8")).hexdigest()
    return None


def key_fingerprint(normalized_key: str) -> str:
    """Privacy-preserving fingerprint of a normalized key for findings
    (PROJECT_BOOK section 9.4 / 11: reports must not carry raw keys
    by default)."""
    return hashlib.sha256(normalized_key.encode("utf-8")).hexdigest()
