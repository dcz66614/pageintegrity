# PageIntegrity（页链证）

**Audit whether a paginated API fetch actually returned every record —
locally, offline, with proof.**

A paginated loop can report success and a correct-looking total while
silently duplicating some records and dropping others (see the motivating
cases in `PROJECT_BOOK.md` §2: n8n #33440, dlt #4557, dlt #4523).
PageIntegrity checks the loop's own evidence — page chain, record keys,
and the final output file — and returns one of three verdicts:

- **COMPLETE** — every record of the stated snapshot arrived exactly
  once, in a closed page chain, and the final output matches the pages.
  A COMPLETE verdict is conditional: it holds under the stated snapshot,
  expected total and unique-key declarations (see "What COMPLETE means").
- **INCOMPLETE** — a concrete contradiction was found (duplicate key,
  broken cursor chain, output mismatch, …). Something really is wrong.
- **UNPROVABLE** — no contradiction, but a proof premise is missing
  (no authoritative expected total, no snapshot binding, …). The loop
  may be fine, but this trace cannot prove it.

A fourth outcome, **INVALID_INPUT**, means the trace or output file
itself failed validation — that is not a verdict on the data.

PageIntegrity never claims a COMPLETE verdict from the absence of
contradictions. That fail-closed rule is the whole point.

## Quick demo (2 minutes)

Requires Node.js 24+ (see `.node-version`: 24.22.1) and pnpm 10.

```sh
pnpm install          # once; after this, everything runs offline
pnpm build            # compile the CLI

# Record a demo pagination loop (5 records, 3 pages, local data only):
node examples/recorder-js/recorder.mjs --out /tmp/pi-demo
# (or: python3 examples/recorder-python/recorder.py --out /tmp/pi-demo)

node bin/pageintegrity validate-trace --trace /tmp/pi-demo/trace.json
node bin/pageintegrity audit --trace /tmp/pi-demo/trace.json \
  --output /tmp/pi-demo/output.jsonl
```

Expected: `valid: true`, then verdict `COMPLETE` (exit 0, all 11 proof
conditions PASS).

Or try the Web UI instead:

```sh
pnpm build:web
node scripts/serve-web.mjs 8080
# open http://127.0.0.1:8080 — pick a trace file and an output file, click Audit
```

## What COMPLETE means (read this before trusting one)

A COMPLETE verdict proves coverage **under the contract's assumptions**,
which the report lists under `assumptions`:

1. The source snapshot, the authoritative expected total and the stable
   unique key are as declared in the trace. PageIntegrity audits the
   trace; it cannot verify that the source told the truth, nor that the
   trace author did not forge the input. A trace is evidence about a
   fetch, not a signature on it.
2. The scope fingerprint (`scope.sha256`, `snapshot.scopeSha256`,
   `expectedTotal.scopeSha256`) is identical in all three places, which
   binds the scope, the snapshot and the expected total to the same
   query.
3. The verdict is about the records in the trace, not about the source
   data's own correctness.

If any of those declarations is false, the verdict is only as good as
the lie. Record traces with the recorder examples (which compute every
digest from the records themselves) rather than by hand.

## How it works

1. **Record.** Wrap your existing pagination loop with one of the
   recorder examples (`examples/recorder-js/`, `examples/recorder-python/`).
   The recorder captures, per page: the request cursor, the return
   cursor, `hasMore`, and every record's key + `rowSha256` (SHA-256 of
   the record's RFC 8785 JCS canonical form). It writes `trace.json`
   plus the final output file (`output.jsonl`).
2. **Audit.** The CLI (`bin/pageintegrity audit`) or the Web UI runs
   the same frozen `auditBundle` pipeline: strict parse, frozen-schema
   validation, page-chain analysis, key-multiset analysis, output
   reconciliation, then the three-state verdict. The independent Python
   Oracle (`oracle/python/`) implements the same rules separately; the
   S0 gate requires both engines to agree on all 1,036 rows.
3. **Read the report.** `pageintegrity.report/v1` JSON (or self-contained
   HTML via `pageintegrity report`). It lists the verdict, the 11 proof
   conditions with PASS/FAIL/UNKNOWN, every finding with its field path,
   and the assumptions and limitations the verdict depends on.

## CLI

```sh
pageintegrity validate-trace --trace ./trace.json
pageintegrity audit --trace ./trace.json [--output ./output.jsonl]
                    [--out ./report.json] [--format json|html]
pageintegrity report --input ./report.json [--format html|json] [--out ./report.html]
pageintegrity version
```

Exit codes (§9.3): 0 COMPLETE, 1 INCOMPLETE, 2 UNPROVABLE,
3 INVALID_INPUT, 4 INTERNAL_ERROR. (Exit 2 is also used for CLI usage
errors, which print to stderr and are not verdicts.) Full reference:
`USER_GUIDE.md`.

## Limits (PROJECT_BOOK §0.6)

100,000 records, 1,000 pages, output file ≤ 128 MiB, one canonical
record ≤ 1 MiB. Over a limit the tool returns `INPUT_LIMIT_EXCEEDED`
(mapped to `OUTPUT_TOO_LARGE` / `RECORD_TOO_LARGE` /
`TOTAL_RECORDS_EXCEEDED`) and never a truncated COMPLETE.

## Privacy and security

- Fully local: no network requests, no telemetry, no crash uploads, no
  remote fonts. The audit flow makes zero non-loopback requests
  (verified by the integration suite).
- Traces must not contain credentials: no Authorization headers, cookies,
  API keys, or raw credential-bearing URLs. Cursors are rejected if they
  look like URLs or contain credential words; use SHA-256 fingerprints
  for sensitive keys and cursors instead.
- The UI redacts sensitive values by default, never persists input
  (no localStorage / IndexedDB / cloud), and has a Clear button that
  releases all in-memory input.
- See `SECURITY.md` for the threat model and known limitations.

## Repository layout

| Path | What it is |
|---|---|
| `specs/` | Frozen contracts: `pageintegrity.trace/v1` + `pageintegrity.report/v1` schemas, `TRACE_CONTRACT.md`, `CONTRACT_SHA256.txt` |
| `src/core/` | The audit engine (parse, hash, page chain, key multiset, output audit, verdict, report) |
| `src/cli/` | The CLI (`bin/pageintegrity`) |
| `src/web/`, `src/worker/` | The local Web UI + Web Worker (vanilla TypeScript; see `docs/adr/ADR-001-react-vite-deviation.md`) |
| `oracle/python/` | Independent Python Oracle (stdlib only) |
| `fixtures/s0/` | 29 fixed cases + 1,000 fixed-seed generated cases for the S0 gate |
| `examples/` | JS/Python recorders and the n8n / dlt field-mapping guides |
| `evidence/` | S0 gate evidence and integration evidence (gitignored raw data) |
| `release/` | SBOM, source manifest, SHA-256 sums for this release |
| `docs/adr/` | Architecture decision records |
| `PROJECT_BOOK.md`, `IMPLEMENTATION_PLAN.md` | The frozen specification (v1.0.0) and build plan |

## Reproduce everything

`HOW_TO_REPRODUCE.md` gives the exact commands to rebuild, re-run the
full test suite and the S0 gate, regenerate the release files, and
re-verify this release from a clean checkout. The release bundle is
verified with `pnpm verify:release`; licences with
`pnpm audit:licenses`.

## Licence

MIT — see `LICENSE`. Third-party notices: `NOTICE`. Dependency list and
licences: `release/SBOM.spdx.json` (106 packages, all permissive).

## Status

Version 0.1.0, trace contract `PI-TRACE-V1-FROZEN-2026-11-27`, spec
v1.0.0. S0 gate: PASS (1,036 rows, TS/Oracle parity 100%, recall
800/800, false positives 0/200). Known limitations are recorded in
`SECURITY.md` and in `docs/adr/`.
