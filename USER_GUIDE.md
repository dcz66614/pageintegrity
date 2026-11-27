# PageIntegrity user guide

Version 0.1.0 — trace contract `pageintegrity.trace/v1`
(`PI-TRACE-V1-FROZEN-2026-11-27`), spec v1.0.0.

## 1. Install

- **Node.js 24+** (the repo pins 24.22.1 in `.node-version`; Node 26 LTS
  is the spec target and Node 24 is the verified compatibility target).
- **pnpm 10** (`packageManager: pnpm@10.34.9`).

```sh
git clone <this repository>
cd p034-pageintegrity
pnpm install   # fetches dependencies once; everything after this is offline
pnpm build     # compile the CLI into dist/
```

No step after installation touches the network: the CLI, the Web UI, the
tests and the Oracle all run locally. The integration suite verifies the
audit flow makes zero non-loopback requests.

## 2. Record a trace

A trace describes **one** paginated fetch: which pages were requested,
which cursors linked them, which records arrived on each page, and what
the final output file contains. You record it with the examples — do not
write traces by hand if you can avoid it, because every digest must be
computed from the records themselves.

### 2.1 Using the recorders

```sh
# JavaScript (Node built-ins only)
node examples/recorder-js/recorder.mjs --out ./my-bundle

# Python (stdlib only)
python3 examples/recorder-python/recorder.py --out ./my-bundle
```

Each writes `./my-bundle/trace.json` and `./my-bundle/output.jsonl`.
To adapt one to your API, replace its `fetchPage()` / `fetch_page()`
with your real call and keep the rest unchanged — the hashing code is
the part that must not change. See the README inside each example
directory for the rules the recorder enforces (cursor hygiene, scope
fingerprint, digest computation).

### 2.2 What a trace contains (summary)

The frozen field list is `specs/TRACE_CONTRACT.md` (36 leaf fields).
The fields you must be able to supply from your source are:

| Field | What it is | If you cannot supply it |
|---|---|---|
| `run.id`, `run.startedAt`, `run.finishedAt` | This fetch run's id and timestamps | Always available — you run the fetch. |
| `run.source` | `kind` (`N8N`, `DLT`, `GENERIC`), label, producer program + version | Always available. |
| `capture.mode` | `INSTRUMENTED` (recorded by code in the loop) or `MANUAL` | Use `MANUAL` for hand-assembled traces. Only `INSTRUMENTED` can reach COMPLETE. |
| `scope.sha256` | SHA-256 of the query-scope description (filters, sort, parameters — never credentials) | Omit it, but the verdict is then at most UNPROVABLE: the scope cannot be bound. |
| `snapshot` | `kind` (`SOURCE_SNAPSHOT`, `IMMUTABLE_EXPORT`, `UNKNOWN`), `id`, `capturedAt`, `scopeSha256` | Use `UNKNOWN` / `null` when the source gives no snapshot. Verdict at most UNPROVABLE. |
| `key` | `path` (e.g. `/id`), `type` (`STRING`/`INTEGER`/`UUID`), `encoding` (`PLAIN`/`SHA256`), `uniqueWithinSnapshot`, `uniquenessBasis` | If the key is not guaranteed unique, set `uniqueWithinSnapshot: false`. Verdict at most UNPROVABLE. Use `SHA256` encoding for sensitive keys. |
| `expectedTotal` | `value` (authoritative count), `basis` (`SOURCE_COUNT`/`USER_ASSERTED`/`UNKNOWN`), `snapshotId`, `scopeSha256` | Use `value: null` when the source exposes no count. Verdict at most UNPROVABLE. Never invent a total from the returned rows. |
| `pages[]` | Per page: `index`, `requestCursor`, `returnCursor`, `hasMore`, `recordsCaptured`, `records` (`key` + `rowSha256`), `pageSha256` | `recordsCaptured: false` pages exclude their records from the audit; `pageSha256` must then be `null`. |
| `output` | `path` (relative, inside the bundle), `format` (`JSONL`/`JSON_ARRAY`), `sha256` (of the raw output bytes), `recordCount` | Always computable from the output file you write. |

Digests: `rowSha256` is the SHA-256 of the RFC 8785 JCS canonical form
of the full record; `pageSha256` is the SHA-256 of the JCS form of the
page's ordered `[{key, rowSha256}, …]` list. The recorders compute both;
the validator recomputes them and any mismatch is a finding.

### 2.3 Credentials never go in a trace

The contract forbids Authorization headers, cookies, API keys and raw
credential-bearing URLs. Cursors are rejected if they look like a URL
(`scheme://…`) or contain a credential word (`secret`, `password`,
`authorization`, `cookie`, `api-key`, `token`). Record an opaque token's
SHA-256 with encoding `SHA256` instead of the token itself. Sensitive
record keys should likewise use `SHA256` encoding.

## 3. CLI reference

The CLI is `bin/pageintegrity` (run `node bin/pageintegrity …` or
`pnpm pageintegrity …`). Run `pageintegrity <command> --help` for the
exact text.

### `validate-trace`

```sh
pageintegrity validate-trace --trace ./trace.json
```

Validates the trace file (strict parse, frozen schema, cross-field
rules). Prints whether it is valid, the run id, page/record counts and
the COMPLETE-premise summary. Writes nothing to disk. Exit 0 valid,
3 INVALID_INPUT, 4 unreadable file.

### `audit`

```sh
pageintegrity audit --trace ./trace.json [--output ./output.jsonl]
                    [--bundle ./bundle-dir] [--out ./report.json]
                    [--format json|html] [--generated-at 2026-11-27T00:00:00Z]
```

- `--trace` (required): the trace file.
- `--bundle` (default: the trace file's directory): the directory the
  trace's `output.path` is resolved inside. Path traversal and symlink
  escape are rejected.
- `--output`: read the output file from this path instead of resolving
  `output.path` inside `--bundle`.
- `--out`: write the `pageintegrity.report/v1` there (parent directories
  are created). Without `--out`, the report JSON is printed to stdout
  and nothing else is — stdout stays machine-readable.
- `--format json|html`: report format for `--out` (default `json`).
  With `--out`, a human summary is also printed to stdout.
- `--generated-at`: the `generatedAt` written into the report (ISO-8601
  UTC). Defaults to the current UTC time and is always present, so
  emitted reports satisfy PROJECT_BOOK §9.4.

A declared output file that is **absent** from the bundle is audit
evidence, not a CLI error: the audit reports `OUTPUT_MISSING` and the
verdict is INCOMPLETE (exit 1). An output path that escapes the bundle,
or an output file over the 128 MiB limit, is INVALID_INPUT (exit 3)
with a report written to `--out` when given.

### `report`

```sh
pageintegrity report --input ./report.json [--format html|json] [--out ./report.html]
```

Renders a `pageintegrity.report/v1` file (default: HTML). The input must
be valid JSON matching the report schema; the HTML rendering is
self-contained (no external resources) and escapes every value from the
report. The input report's `generatedAt` is preserved, never overwritten.

### `version`

```sh
pageintegrity version
```

Prints the tool version, the frozen trace contract id and the report
schema id. Exit 0.

### Exit codes (PROJECT_BOOK §9.3)

| Code | Meaning |
|---|---|
| 0 | COMPLETE |
| 1 | INCOMPLETE |
| 2 | UNPROVABLE — **also** used for CLI usage errors (unknown command, bad flags), which print to stderr and are not verdicts. A usage error prints no report; an UNPROVABLE verdict prints a report. |
| 3 | INVALID_INPUT |
| 4 | INTERNAL_ERROR (unreadable trace, unwritable `--out`) |
| 141 | The output pipe closed early (e.g. `\| head`); not an audit code, and a report written with `--out` is unaffected. |

## 4. Web UI

```sh
pnpm build:web
node scripts/serve-web.mjs [port]   # serves dist-web/ on 127.0.0.1 only
```

Open `http://127.0.0.1:<port>` (default port: 0 = an OS-assigned port,
printed on startup). The UI is a local tool: it binds loopback only,
loads no remote resources, and runs the real frozen `auditBundle` in a
Web Worker — the same engine as the CLI, not a re-implementation.

- Pick a trace file and an output file (or paste JSON), click **Audit**.
- The three states are visually distinct: green COMPLETE, red
  INCOMPLETE, amber UNPROVABLE. UNPROVABLE never looks like a pass:
  its panel says the completeness "cannot be proven" and lists the
  missing premises.
- **Redaction is on by default**: sensitive keys/cursors are shown as
  SHA-256 fingerprints. You can toggle it off locally to inspect values.
- **Clear** releases all in-memory input and the displayed report.
  Nothing is persisted — no localStorage, IndexedDB or cloud storage.
- **Cancel** stops a running audit; a late result from a cancelled or
  superseded run never overwrites the current input.
- Over-limit input shows the `INPUT_LIMIT_EXCEEDED` banner (with the
  specific code, e.g. `RECORD_TOO_LARGE`) and an error panel that says
  "this is not an audit conclusion" — there is no verdict banner.

## 5. Reading a report

A report (`pageintegrity.report/v1`) has:

- `verdict`: `COMPLETE` | `INCOMPLETE` | `UNPROVABLE` | `INVALID_INPUT`.
- `counts`: pages, page records, unique keys, duplicate keys, output
  records, expected total.
- `proofConditions`: the 11 conditions, each PASS / FAIL / UNKNOWN
  (see table below). COMPLETE requires all 11 PASS.
- `findings`: every contradiction found, with `code`, `severity`,
  `pageIndex`, `fieldPath` and a message. Empty for COMPLETE.
- `assumptions`: what the verdict depends on (the snapshot, total and
  key declarations). Read these before trusting a COMPLETE.
- `limitations`: anything the audit could not check.
- `limitCodeMapping`: the §0.6 literal code `INPUT_LIMIT_EXCEEDED`
  and the specific code (`OUTPUT_TOO_LARGE`, `RECORD_TOO_LARGE`,
  `TOTAL_RECORDS_EXCEEDED`).
- `knownDivergences`: known TS/Oracle divergences (currently one:
  non-ASCII-digit key paths — see `SECURITY.md`).
- `generatedAt`: when the report was produced.

### The 11 proof conditions

| Condition | What it proves |
|---|---|
| `TRACE_STRUCTURE_VALID` | The trace passed strict parsing, the frozen schema and cross-field checks. |
| `CAPTURE_INSTRUMENTED` | `capture.mode` is `INSTRUMENTED`. |
| `SCOPE_BOUND` | `scope.sha256`, `snapshot.scopeSha256` and `expectedTotal.scopeSha256` are present and identical. |
| `SNAPSHOT_BOUND` | The snapshot is `SOURCE_SNAPSHOT` / `IMMUTABLE_EXPORT` with a non-null id. |
| `EXPECTED_TOTAL_BOUND_TO_SNAPSHOT` | The expected total is a `SOURCE_COUNT` value bound to the same snapshot id and scope fingerprint. |
| `STABLE_UNIQUE_KEY` | A stable unique key exists, declared unique on a `SOURCE_CONSTRAINT` / `SOURCE_CONTRACT` basis. |
| `RECORDS_FULLY_CAPTURED` | Every page has `recordsCaptured: true`. |
| `PAGE_CHAIN_CLOSED` | Page indices continuous, cursor chain linked and closed, no cycles, no duplicate pages, no early termination. |
| `COUNTS_MATCH_EXPECTED_TOTAL` | Page record count and unique key count both equal the expected total. |
| `OUTPUT_EQUALS_PAGE_MULTISET` | The output (key, rowSha256) multiset equals the page multiset. |
| `OUTPUT_FILE_VERIFIED` | The output file exists, its SHA-256 matches the claim, and its record count matches the claim. |

### What UNPROVABLE means

UNPROVABLE is **not** a pass and **not** a failure of your data. It
means: no contradiction was found, but at least one proof premise is
missing, so completeness cannot be proven from this trace. The report
lists exactly which conditions are FAIL or UNKNOWN. The usual causes
are: no authoritative expected total (`expectedTotal.value: null`), no
snapshot binding, no scope fingerprint, a non-unique key, or uncaptured
pages. Fill the missing field from the source if you can; if the source
cannot provide it, UNPROVABLE is the correct, honest result — do not
work around it by inventing a total or a snapshot id.

### Finding codes (most common)

Duplicate keys (`DUPLICATE_KEY_SAME_PAGE`, `DUPLICATE_KEY_CROSS_PAGE`,
`DUPLICATE_SUBSTITUTES_MISSING`), cursor chain (`CURSOR_CYCLE`,
`CURSOR_MISMATCH`, `PAGE_INDEX_GAP`, `EARLY_TERMINATION`,
`HASMORE_WITHOUT_CURSOR`, `DUPLICATE_PAGE`, `CHAIN_NOT_CLOSED`),
counts (`COUNT_MISMATCH`, `SCOPE_MISMATCH`, `SNAPSHOT_MISMATCH`),
output (`OUTPUT_MISSING`, `OUTPUT_SHA256_MISMATCH`,
`OUTPUT_RECORD_COUNT_MISMATCH`, `OUTPUT_RECORD_KEY_MISSING`,
`OUTPUT_MISSING_RECORD`, `OUTPUT_EXTRA_RECORD`, `OUTPUT_ROW_CHANGED`,
`PAGE_OUTPUT_MULTIPLICITY_MISMATCH`). The full fault-family table is
PROJECT_BOOK §12 and `S0_GATE_SPEC.json`.

## 6. Limits

PROJECT_BOOK §0.6: 100,000 records, 1,000 pages, output file ≤ 128 MiB,
one canonical record ≤ 1 MiB. Over a limit the tool returns
`INPUT_LIMIT_EXCEEDED` (with the specific code) and never a truncated
COMPLETE. A 50,000-record bundle audits in ~1.3 s (library) / ~2.1 s
(CLI) at P95 on the reference VM; the independent Oracle takes
~222–236 s on the same bundle (pure-Python reference timing, not gated).

## 7. Troubleshooting

- **"trace failed validation" in a report's limitations** — if the
  finding is an output-file error (`OUTPUT_TOO_LARGE` etc.), the trace
  itself may be fine: that sentence is a known wart (see
  `docs/adr/ADR-002-cli-report-helper.md`). Read the finding code,
  not the limitations sentence, for what actually failed.
- **Exit 2 with no report** — a CLI usage error (bad flag, missing
  `--trace`), not an UNPROVABLE verdict. Run with `--help`.
- **INVALID_INPUT on a hand-written trace** — run `validate-trace`
  first; it names the field. Common causes: `scope.sha256` present but
  not 64 lowercase hex (or `null`, which is not allowed — omit the
  field instead), a `PLAIN` cursor containing `://`, duplicate JSON
  object properties, or a string over the 1 MiB limit.
- **Audit says INCOMPLETE on a dlt load with boundary overlap** — see
  `examples/dlt-mapping.md`: deduplicate the pipeline's overlapping
  boundary rows before recording.
- **Web UI worker never becomes ready** — run `pnpm build:web` first;
  a plain `pnpm build` only builds the CLI output (`dist/`), and the
  web bundle lives separately in `dist-web/`.
- **The CLI used to hang writing `--out` under `/proc`** — fixed in
  T012 (bounded directory creation); it now exits 4 immediately.
