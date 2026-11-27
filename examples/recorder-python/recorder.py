#!/usr/bin/env python3
"""Minimal PageIntegrity recorder — Python (P034-T013 example).

Records ONE existing paginated fetch loop as a ``pageintegrity.trace/v1``
trace plus the final output file, then you audit the bundle with::

    python3 recorder.py --out ./out
    node ../../bin/pageintegrity validate-trace --trace ./out/trace.json
    node ../../bin/pageintegrity audit --trace ./out/trace.json \\
        --output ./out/output.jsonl

The expected audit result for the bundled demo data is COMPLETE
(exit 0). If you adapt the recorder and the audit stops returning
COMPLETE, the recorder is wrong — never edit the audit result.

What this file does and does not do:
- It ONLY wraps a pagination loop you already have. The demo loop is
  ``fetch_page()`` below, which pages over a local list standing in for
  your API. To use it for real, replace ``fetch_page()`` with your own
  call (requests, SDK, database cursor, ...) and keep everything else
  unchanged: the hashing and trace assembly must not change.
- It makes NO network request itself. The demo data is local.
  Standard library only (``json``, ``hashlib``).
- It never records credentials. A cursor that looks like a URL
  (``scheme://...``) or contains a credential word is rejected before
  anything is written (the validator would reject it too — see
  TRACE_CONTRACT.md §8). Record the cursor's SHA-256 instead if you
  must keep an opaque token out of the trace (encoding SHA256).
- It uses only the Python standard library.

Hashing rules (frozen, TRACE_CONTRACT.md §4):
- rowSha256 = SHA-256 of the RFC 8785 JCS canonical form of the full
  record object. ``canonicalize_json()`` below is a minimal,
  self-contained JCS implementation for plain JSON values. Keys are
  sorted by UTF-16 code unit (not by Python code point — the two
  orders differ for characters outside the BMP); numbers use
  ECMAScript Number::toString semantics (``-0`` -> ``0``,
  ``1e21`` -> ``1e+21``), not Python ``repr``. Anything that is not a
  plain JSON value (float NaN/Infinity, non-string dict keys, sets,
  custom objects, ... ) is rejected instead of silently changing the
  hashed content.
- pageSha256 = SHA-256 of the JCS form of the page's ordered
  ``[{key, rowSha256}, ...]`` list (objects, NOT tuples).
- output.sha256 = SHA-256 of the output file's raw bytes.
- scope.sha256 = SHA-256 of the JCS form of the query-scope
  descriptor (source + endpoint + parameters, never credentials).
  The same value goes into ``scope.sha256``,
  ``snapshot.scopeSha256`` and ``expectedTotal.scopeSha256``: all three
  must be identical for a COMPLETE verdict, because they bind the
  scope, the snapshot and the expected total to the same query.

Limitation: record keys should be ASCII / BMP strings. Non-BMP keys
are sorted by UTF-16 code unit (correct per JCS), but non-BMP
characters inside string *values* are written as raw UTF-8 by this
recorder, which is what JCS requires; the audit itself is the check —
if it returns anything other than COMPLETE, inspect the record.
"""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

# ---------------------------------------------------------------------------
# Minimal RFC 8785 JCS canonicalization (plain JSON values only).
# ---------------------------------------------------------------------------

_ESCAPES = {
    '"': '\\"',
    "\\": "\\\\",
    "\b": "\\b",
    "\f": "\\f",
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
}


def _jcs_string(value: str) -> str:
    out = ['"']
    for ch in value:
        esc = _ESCAPES.get(ch)
        if esc is not None:
            out.append(esc)
        elif ord(ch) < 0x20:
            out.append("\\u%04x" % ord(ch))
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _jcs_number(value) -> str:
    if isinstance(value, bool):  # bool is a subclass of int — handled by caller
        raise TypeError("boolean passed as number")
    if isinstance(value, int):
        return str(value)
    # float: ECMAScript Number::toString, not Python repr.
    if value != value or value in (float("inf"), float("-inf")):
        raise TypeError("non-finite number has no JCS representation")
    if value == 0:
        return "0"  # -0.0 -> "0", as in ECMAScript
    if value == int(value) and abs(value) < 2**53:
        return str(int(value))
    a = abs(value)
    if 1e-6 <= a < 1e21:
        # Plain decimal form. repr() may use an exponent here (e.g. 1e+16),
        # so format fixed-point and strip a redundant ".0".
        text = format(value, "f")
        if "." in text:
            text = text.rstrip("0").rstrip(".")
        return text
    # Exponent form: mantissa + "e" + signed exponent, no leading zero
    # (ECMAScript: 1e-7, 1e+21 — Python repr gives 1e-07 / 1e+21).
    mantissa, _, exp = repr(value).partition("e")
    return "%se%+d" % (mantissa, int(exp))


def _utf16_key(key: str) -> bytes:
    return key.encode("utf-16-be")


def canonicalize_json(value) -> str:
    """Canonicalize a JSON value per RFC 8785. Raises TypeError otherwise."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        value.encode("utf-8")  # lone surrogates cannot encode: fail closed
        return _jcs_string(value)
    if isinstance(value, (int, float)):
        return _jcs_number(value)
    if isinstance(value, list):
        return "[" + ",".join(canonicalize_json(v) for v in value) + "]"
    if isinstance(value, dict):
        for k in value:
            if not isinstance(k, str):
                raise TypeError("object keys must be strings")
            k.encode("utf-8")
        items = sorted(value.items(), key=lambda kv: _utf16_key(kv[0]))
        return "{" + ",".join(
            _jcs_string(k) + ":" + canonicalize_json(v) for k, v in items
        ) + "}"
    raise TypeError("value of type %s has no JSON representation" % type(value).__name__)


def sha256_hex(data) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def row_sha256(record) -> str:
    return sha256_hex(canonicalize_json(record))


def page_sha256(pairs) -> str:
    return sha256_hex(
        canonicalize_json([{"key": p["key"], "rowSha256": p["rowSha256"]} for p in pairs])
    )


# ---------------------------------------------------------------------------
# Demo source: a local list standing in for your paginated API.
# Replace fetch_page() with your real call; keep the rest unchanged.
# ---------------------------------------------------------------------------

DEMO_RECORDS = [
    {"id": "id-001", "name": "alpha", "value": 10},
    {"id": "id-002", "name": "beta", "value": 20},
    {"id": "id-003", "name": "gamma", "value": 30},
    {"id": "id-004", "name": "delta", "value": 40},
    {"id": "id-005", "name": "epsilon", "value": 50},
]
PAGE_SIZE = 2


def fetch_page(cursor):
    """Fetch one page. ``cursor`` is None for the first page, otherwise the
    opaque string the previous page returned. Returns
    ``(records, next_cursor, has_more)``. This demo slices a local list;
    a real implementation calls your API here and returns the same shape.
    """
    offset = 0 if cursor is None else int(cursor[len("offset:"):])
    if offset < 0 or offset > len(DEMO_RECORDS):
        raise ValueError("demo source: invalid cursor %r" % (cursor,))
    page = DEMO_RECORDS[offset:offset + PAGE_SIZE]
    nxt = offset + PAGE_SIZE
    return page, (("offset:%d" % nxt) if nxt < len(DEMO_RECORDS) else None), nxt < len(DEMO_RECORDS)


# ---------------------------------------------------------------------------
# Cursor hygiene: never write credentials into a trace.
# ---------------------------------------------------------------------------

_CREDENTIAL_WORDS = [
    re.compile(p, re.I)
    for p in (r"secret", r"password", r"authorization", r"cookie", r"api[-_]?key", r"token")
]


def check_cursor(value, where):
    if value is None:
        return
    if not isinstance(value, str) or value == "":
        raise ValueError("recorder: %s cursor must be a non-empty string or null" % where)
    if re.match(r"[A-Za-z][A-Za-z0-9+.-]*://", value):
        raise ValueError(
            "recorder: %s cursor looks like a URL — record its SHA-256 instead "
            "(TRACE_CONTRACT.md §8)" % where
        )
    for rx in _CREDENTIAL_WORDS:
        if rx.search(value):
            raise ValueError(
                "recorder: %s cursor contains a credential word (%s) — refusing to record it"
                % (where, rx.pattern)
            )


# ---------------------------------------------------------------------------
# Recording.
# ---------------------------------------------------------------------------

SCOPE_DESCRIPTOR = {
    "endpoint": "/v1/items",
    "params": {"sort": "id", "status": "active"},
    "source": "demo-paginated-api",
}
KEY_PATH = "/id"
RUN_ID = "demo-recorder-py-001"


def record():
    from datetime import datetime, timezone

    started_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    scope_sha256 = sha256_hex(canonicalize_json(SCOPE_DESCRIPTOR))
    snapshot_id = "snapshot-%s-demo" % started_at[:10]
    pages = []
    output_records = []
    cursor = None
    index = 0
    while True:
        records, next_cursor, has_more = fetch_page(cursor)
        check_cursor(cursor, "request")
        check_cursor(next_cursor, "return")
        pairs = []
        for record in records:
            key = str(record["id"])
            output_records.append(record)
            pairs.append({"key": key, "rowSha256": row_sha256(record)})
        pages.append(
            {
                "index": index,
                "requestCursor": None if cursor is None else {"encoding": "PLAIN", "value": cursor},
                "returnCursor": None if next_cursor is None else {"encoding": "PLAIN", "value": next_cursor},
                "hasMore": has_more,
                "recordsCaptured": True,
                "records": pairs,
                "pageSha256": page_sha256(pairs),
            }
        )
        if not has_more:
            break
        if next_cursor is None:
            raise ValueError("recorder: source said hasMore=true but returned no cursor")
        cursor = next_cursor
        index += 1
        if index >= 1000:
            raise ValueError("recorder: page limit reached — source never closed the chain")

    from datetime import datetime, timezone

    finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    # Final output file: JSONL, one canonical record per line, no trailing newline.
    output_text = "\n".join(canonicalize_json(r) for r in output_records)
    output_bytes = output_text.encode("utf-8")

    trace = {
        "schema": "pageintegrity.trace/v1",
        "run": {
            "id": RUN_ID,
            "startedAt": started_at,
            "finishedAt": finished_at,
            "source": {
                "kind": "GENERIC",
                "label": "demo-paginated-api",
                "producer": "pageintegrity-recorder-py",
                "producerVersion": "1.0.0",
            },
        },
        "capture": {"mode": "INSTRUMENTED"},
        "scope": {"sha256": scope_sha256},
        "snapshot": {
            "kind": "SOURCE_SNAPSHOT",
            "id": snapshot_id,
            "capturedAt": started_at,
            "scopeSha256": scope_sha256,
        },
        "key": {
            "path": KEY_PATH,
            "type": "STRING",
            "encoding": "PLAIN",
            "uniqueWithinSnapshot": True,
            "uniquenessBasis": "SOURCE_CONSTRAINT",
        },
        "expectedTotal": {
            "value": len(output_records),
            "basis": "SOURCE_COUNT",
            "snapshotId": snapshot_id,
            "scopeSha256": scope_sha256,
        },
        "pages": pages,
        "output": {
            "path": "output.jsonl",
            "format": "JSONL",
            "sha256": sha256_hex(output_bytes),
            "recordCount": len(output_records),
        },
    }
    return trace, output_bytes


def main(argv=None):
    parser = argparse.ArgumentParser(description="Minimal PageIntegrity recorder (Python).")
    parser.add_argument("--out", default=None, help="output directory (default: ./out next to this file)")
    args = parser.parse_args(argv)
    out_dir = Path(args.out) if args.out else Path(__file__).resolve().parent / "out"
    trace, output_bytes = record()
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "trace.json").write_text(json.dumps(trace, indent=2) + "\n", encoding="utf-8")
    (out_dir / "output.jsonl").write_bytes(output_bytes)
    print("[recorder-py] wrote %s (%d pages, %d records)"
          % (out_dir / "trace.json", len(trace["pages"]), trace["expectedTotal"]["value"]))
    print("[recorder-py] wrote %s" % (out_dir / "output.jsonl"))
    print("[recorder-py] audit with: node ../../bin/pageintegrity audit "
          "--trace <dir>/trace.json --output <dir>/output.jsonl")
    return 0


if __name__ == "__main__":
    sys.exit(main())
