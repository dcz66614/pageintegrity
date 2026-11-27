# P034-T002 — Validator decisions (VALIDATOR_NOTES.md)

T002 decisions, recorded per PROJECT_BOOK §0.6 ("无法定量…须由实施者书面说明
理由"). Each decision is anchored to the frozen spec section it implements.
The frozen schema (`specs/pageintegrity.trace.v1.schema.json`) is never
modified by this module; the validator is an additive layer on top of it.

## D1 — Validation layers and order

`validateTraceText` / `validateTraceBytes` run, in order:
1. **Parse layer** (`parse.ts`): strict JSON — malformed JSON, duplicate
   object properties, nesting deeper than 100, a single string larger than
   1 MiB UTF-8, lone surrogates, non-finite numbers, BOM, trailing content
   (§0.6).
2. **Schema layer**: the frozen schema, Ajv 2020 strict mode + ajv-formats
   (same settings as the T001 acceptance script).
3. **Cross-field layer**: §5 rules the schema cannot express
   (`run.finishedAt >= run.startedAt`, cross-page total ≤ 100,000,
   `pageSha256` recomputation + null/captured consistency, PLAIN-cursor
   credential/URL scanning).
4. **Premise evaluation**: COMPLETE-premise conditions (§9.1) are computed
   only for schema-valid traces, and a FAIL is a missing premise (the
   three-state engine maps it to UNPROVABLE), never an input error.

The first failing layer determines the result code; a parse failure never
reaches the schema layer. This keeps results deterministic and fail-closed:
nothing that is not fully validated can be reported as valid.

## D2 — PLAIN-cursor credential/URL scanning (F5 carry-forward)

The schema rejects full URLs in PLAIN cursors (`not: { pattern: "^[a-zA-Z][a-zA-Z0-9+.-]*://" }` — any `scheme://` prefix) but NOT protocol-relative URLs (`//host/path`) — the T001 repair review's F5.
The validator therefore scans every PLAIN cursor value (SHA256 cursors are
opaque digests and are never scanned) for, in order:

| Pattern | Reason |
| --- | --- |
| `[A-Za-z][A-Za-z0-9+.-]*:\/\/` | any scheme URL (re-checked here so the credential class is self-contained in the validator) |
| `^\/\/` | protocol-relative URL (F5) |
| `/authorization/i` | Authorization header name |
| `/cookie/i` | Cookie header name |
| `/secret/i` | secret marker |
| `/password/i` | password marker |
| `(^|[?&;])(api[-_]?key|access[-_]?token|passwd)(=|:)/i` | credential query-string parameter |
| `/^bearer\s/i` | Bearer token prefix |

A match yields `CURSOR_CREDENTIAL` (INVALID_INPUT). The patterns are a
mechanical rule written down here so the next review can test them; they are
deliberately conservative (a PLAIN cursor is an opaque pagination token — a
legitimate one never needs a URL, a header name, or a credential parameter).
A bare word "token" with no `=`/`:` passes: opaque tokens are allowed.
Test: `//evil.com/x` is rejected; `offset:2` and `cursor-abc-123` pass.

## D3 — Missing `scope.sha256` is a premise gap, not an error (§8 decision 10)

When `scope.sha256` is absent, the three fingerprints (scope / snapshot /
computed) cannot be shown identical, so a COMPLETE verdict is unattainable
and the verdict caps at UNPROVABLE. The validator surfaces this as premise
condition `scope.sha256-present` with status FAIL and empty evidenceRefs.
It is NOT a validation error (the trace is still valid input) and NOT a
match (a missing fingerprint is never treated as equal to the others).
The three-state engine (T008) consumes this condition.

## D4 — Digest comparison is exact string equality, lowercase-only (§8.1)

All digests are lowercase-only 64-hex at the schema layer
(`^[0-9a-f]{64}$`). The validator and hash module compare digests by exact
string equality — no case normalization, no byte-value comparison. A digest
that differs only in case does not match, and an uppercase digest fails the
schema before it can reach a comparison. `pageSha256` recomputation
compares the recomputed string against the recorded string with `!==`.

## D5 — `pageSha256` recomputation encoding

`pageSha256` is the SHA-256 hex of the JCS canonical form of the ordered
list of `{key, rowSha256}` objects for that page — an array of two-field
objects, NOT an array of two-tuples. This encoding is fixed by the T001
fixture generator (verified independently in Python by the T001 reviewer)
and reproduced exactly here (`hash.ts: pageSha256`). The T001 fixtures
(valid-minimal) are the ground truth: page 0 pageSha256
`6a30cd1f420f0b5dbd8a471ce3462494f9eb666f08bb2f0a311b51e2305a09b0`, rows
`169e85851414ce46e23a31e13eb6f4dfcc22a6fa41dda55808159d11889319f5` (id-001)
and `dca9546f98ba2639ac250d09085fe06fbfe824f6252010f30511f1a48af3e9ee`
(id-002); page 1 pageSha256
`7201d2165be729f73d966fbacca208dfcaa8921ebbe28d455221c03c9d63ae04`, row
`51e2656a46106421787a3fa2a004f67281cdfaaa2f0aad7d4d100a01c5baa7c6` (id-003).

A `pageSha256` mismatch is an INVALID_INPUT validation error
(`PAGE_SHA256_MISMATCH`), not a verdict: the trace's own digest claim is
internally inconsistent, so the input cannot be trusted for any verdict.
`rowSha256` cannot be recomputed here — the trace carries only
(key,rowSha256) pairs, not the full records; recomputation from full
records belongs to the output audit (T007).

## D6 — `pageSha256` null/captured consistency (§0.2)

- `recordsCaptured: true` and `pageSha256: null` → `PAGE_SHA256_MISSING`
  (a captured page must carry its digest).
- `recordsCaptured: false` and `pageSha256` non-null →
  `PAGE_SHA256_UNEXPECTED` (an uncaptured page must not claim a digest;
  the T008 engine must not be handed a digest for records it cannot see).
- `recordsCaptured: true` and non-null → recompute and compare (D5).

## D7 — Parse limits (MAX_JSON_DEPTH = 100, MAX_STRING_BYTES = 1 MiB)

§0.6 requires rejecting over-deep nesting and over-limit fields but does not
fix the numbers. T002 fixes: nesting deeper than 100 containers is rejected
(`MAX_DEPTH_EXCEEDED`); a single string value larger than 1 MiB UTF-8 is
rejected (`FIELD_TOO_LARGE`). Rationale: 100 is far above any real trace
depth (the schema's deepest structure is ~6 levels) and far below any stack
risk; 1 MiB matches the §0.6 single-record limit scale, so a string that
alone exceeds the record limit is rejected at the parse layer. Both are
recorded here so T003's generator and T004's Oracle can use the same bounds.

## D8 — Lone surrogates are rejected; mixed surrogate pairs are not accepted

A JSON string containing a lone surrogate (raw or `\u`-escaped) cannot be
encoded to UTF-8, so it cannot be hashed by JCS; the parser rejects it
(`PARSE_ERROR`). Well-formed surrogate pairs are accepted in either form:
two raw code units, two `\u` escapes, or one raw + one escaped half.
(An escaped high surrogate followed by a raw low surrogate is accepted;
the reverse is also accepted — the parser normalises both to the astral
code point before canonicalization.)

## D9 — Error codes (stable, for the three-state engine and T008)

| Code | Layer | Meaning |
| --- | --- | --- |
| PARSE_ERROR | parse | malformed JSON, BOM, trailing content, bad escape, lone surrogate, non-finite number, invalid UTF-8 bytes |
| DUPLICATE_PROPERTY | parse | duplicate JSON object property (with JSON Pointer path) |
| MAX_DEPTH_EXCEEDED | parse | nesting deeper than 100 |
| FIELD_TOO_LARGE | parse | single string > 1 MiB UTF-8 |
| SCHEMA_VIOLATION | schema | frozen-schema failure (Ajv keyword + message + instancePath) |
| FINISHED_BEFORE_STARTED | cross-field | `run.finishedAt < run.startedAt` |
| TIMESTAMP_UNPARSEABLE | cross-field | run timestamp not parseable (defensive; the schema already enforces date-time format) |
| TOTAL_RECORDS_EXCEEDED | cross-field | cross-page record total > 100,000 |
| PAGE_SHA256_MISMATCH | cross-field | recorded pageSha256 ≠ recomputed JCS SHA-256 |
| PAGE_SHA256_MISSING | cross-field | captured page with null pageSha256 |
| PAGE_SHA256_UNEXPECTED | cross-field | uncaptured page with non-null pageSha256 |
| CURSOR_CREDENTIAL | cross-field | PLAIN cursor contains URL / credential material (D2) |
| OUTPUT_TOO_LARGE | size | output file > 128 MiB (§0.6) |
| RECORD_TOO_LARGE | size | single record's canonical form > 1 MiB (§0.6) |

`RECORD_TOO_LARGE` is reported by `checkCanonicalRecordSize` as
`withinLimit: false` (the function returns a check object, not a finding);
`OUTPUT_TOO_LARGE` is returned as a finding on `validateOutputSize`.

## D10 — What the validator does NOT own

- Page-index continuity, cursor-chain closure, hasMore/returnCursor
  consistency, cycles, duplicate pages (§0.4 rules 2–7) → T005.
- Duplicate keys across pages, expectedTotal binding, snapshot/scope
  binding (§0.5, §8.2) → T006.
- Output-file checks (BOM/blank lines, file SHA-256, recordCount,
  multiset comparison, rowSha256 recomputation from full records) → T007.
  `validateOutputSize` and `checkCanonicalRecordSize` are size-only
  helpers for T007; content checks are out of scope here.
- The three-state verdict → T008. This module reports validation errors
  and premise conditions only.
- Symlink escape / output content checks → T007 (the validator checks
  only the output path pattern via the schema).
