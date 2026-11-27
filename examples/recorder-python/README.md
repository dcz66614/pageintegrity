# PageIntegrity recorder — Python

A minimal, standard-library-only recorder (Python 3.12+, no third-party
packages) that wraps one existing paginated fetch loop as a
`pageintegrity.trace/v1` trace plus the final output file.

## Run the demo

```sh
python3 recorder.py --out ./out
node ../../bin/pageintegrity validate-trace --trace ./out/trace.json
node ../../bin/pageintegrity audit --trace ./out/trace.json --output ./out/output.jsonl
```

Expected result: `valid: true`, then verdict `COMPLETE` (exit 0, all 11
proof conditions PASS). The demo pages over five local records in three
pages (`offset:2`, `offset:4` cursors), so no network is involved.

## Adapt it to your API

Replace `fetch_page()` in `recorder.py` with your real call — `requests`,
SDK, database cursor, whatever your loop already uses. Keep the return
shape `(records, next_cursor, has_more)` and keep everything else
unchanged: the JCS hashing (`canonicalize_json`), the page/output
digests and the trace assembly must not change, or the audit will (by
design) stop returning COMPLETE.

Rules the recorder enforces, mirroring the validator:

- Cursors are recorded as plain `offset:N` strings. A cursor that looks
  like a URL (`scheme://…`) or contains a credential word (`secret`,
  `password`, `authorization`, `cookie`, `api-key`, `token`) is refused
  before anything is written. If your cursor is an opaque token, record
  its SHA-256 with encoding `SHA256` instead.
- The scope fingerprint (`scope.sha256`) is the SHA-256 of the JCS form
  of the query description (source + endpoint + parameters, never
  credentials). The same value is written into `scope.sha256`,
  `snapshot.scopeSha256` and `expectedTotal.scopeSha256`.
- `rowSha256` is the SHA-256 of the JCS form of the full record;
  `pageSha256` is the SHA-256 of the JCS form of the ordered
  `[{key, rowSha256}, …]` list. `canonicalize_json()` is a minimal,
  self-contained RFC 8785 implementation for plain JSON values: keys
  sorted by UTF-16 code unit, numbers in ECMAScript `Number::toString`
  form (`-0` -> `0`, `1e21` -> `1e+21`, `1e-7` -> `1e-7`). It was
  checked against the `canonicalize` npm package on strings (incl.
  Unicode/emoji), nested objects, arrays and number edge cases. It
  rejects non-JSON values (NaN/Infinity, non-string keys, sets, custom
  objects) instead of silently changing the hashed content.

## What a non-COMPLETE result means

- `INCOMPLETE` — the audit found a concrete contradiction (duplicate
  key, broken cursor chain, output mismatch, …). Your loop really did
  lose or duplicate records, or the recorder mis-hashed them.
- `UNPROVABLE` — no contradiction, but a proof premise is missing
  (no authoritative expected total, no snapshot binding, …). Fill the
  missing field if your source can provide it.
- `INVALID_INPUT` — the trace or output file failed validation. Run
  `validate-trace` first; it names the offending field.

Never edit the audit result. If the audit disagrees with what you
expected, the trace (or the source) is wrong.
