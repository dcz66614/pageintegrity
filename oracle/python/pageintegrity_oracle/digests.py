"""Digest helpers for the PageIntegrity Oracle.

PROJECT_BOOK section 0.2 / TRACE_CONTRACT section 4:
- rowSha256: SHA-256 hex of the JCS canonical form of the full record.
- pageSha256: SHA-256 hex of the JCS canonical form of the ordered list
  of {"key", "rowSha256"} objects for that page — an array of two-field
  objects, NOT an array of two-tuples (TRACE_CONTRACT section 8.1,
  VALIDATOR_NOTES D5).
- All digests are compared by exact string equality, lowercase-only
  (TRACE_CONTRACT section 8 decision 1).
"""

from __future__ import annotations

import hashlib

from .jcs import canonicalize

__all__ = ["sha256_hex", "sha256_bytes", "row_sha256", "page_sha256"]

SHA256_HEX_RE = r"^[0-9a-f]{64}$"


def sha256_hex(text: str) -> str:
    """SHA-256 hex digest of a UTF-8 string."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_bytes(data: bytes) -> str:
    """SHA-256 hex digest of raw bytes."""
    return hashlib.sha256(data).hexdigest()


def row_sha256(record) -> str:
    """SHA-256 of the JCS canonical form of one full JSON record."""
    return sha256_hex(canonicalize(record))


def page_sha256(pairs) -> str:
    """SHA-256 of the JCS canonical form of ordered (key, rowSha256) pairs.

    pairs: ordered iterable of (key, rowSha256). Encoding is a JSON array
    of {"key": ..., "rowSha256": ...} objects, in page order.
    """
    return sha256_hex(
        canonicalize([{"key": key, "rowSha256": digest} for key, digest in pairs])
    )
