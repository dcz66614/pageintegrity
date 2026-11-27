"""Independent Python Oracle for P034 PageIntegrity (T004).

Stdlib-only reference implementation of PROJECT_BOOK sections 0.4, 0.5,
8 and 12: it audits a pageintegrity.trace/v1 bundle (trace + output
file) and derives the COMPLETE / INCOMPLETE / UNPROVABLE verdict with
proof conditions and findings, independently of the TypeScript
implementation. See oracle/ORACLE_CONTRACT.md for the rule-by-rule
anchoring to the frozen spec.
"""

from __future__ import annotations

from .audit import audit_bundle, audit_parsed, verdict_exit_code
from .digests import page_sha256, row_sha256, sha256_hex
from .jcs import canonicalize

__version__ = "1.0.0"
__all__ = [
    "audit_bundle",
    "audit_parsed",
    "verdict_exit_code",
    "canonicalize",
    "row_sha256",
    "page_sha256",
    "sha256_hex",
    "__version__",
]
