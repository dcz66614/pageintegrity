# Security policy

PageIntegrity is a **local, offline** tool. There is no hosted service,
no account, no telemetry, and no bug-bounty program. Report issues in
the project repository's issue tracker, without including real
credentials, real user data, or a real trace from a production system.

## Threat model

**What PageIntegrity protects:** whether a paginated fetch returned
every record it claims to have returned, given the trace. The audit is
deterministic and fail-closed: missing proof premises yield UNPROVABLE,
never a silent COMPLETE.

**What it does not protect:** the truth of the declarations inside the
trace. A forged trace that is internally consistent can produce a
COMPLETE verdict — the verdict is conditional on the snapshot, expected
total and unique-key declarations (PROJECT_BOOK §0.5, §13). Treat a
trace as evidence about a fetch, not as a signature on it. Do not use a
COMPLETE verdict as proof that the source data itself is correct, and
do not use PageIntegrity for financial, medical or business decisions
(§11: it describes fetch completeness only).

## Privacy (§11)

- **No network at runtime.** No external HTTP, telemetry, crash
  uploads, remote fonts, online analytics or external models. The audit
  flow makes zero non-loopback requests (verified by the integration
  suite, `tests/integration/network-zero.test.ts`).
- **No credentials.** Traces must not contain Authorization headers,
  cookies, API keys or raw credential-bearing URLs. The validator
  rejects `PLAIN` cursors that look like URLs or contain credential
  words; sensitive keys and cursors should be recorded as SHA-256
  fingerprints (`SHA256` encoding).
- **Redaction by default.** The Web UI shows sensitive values as
  fingerprints unless the user explicitly toggles redaction off locally.
  Reports can be exported with redaction on.
- **No persistence.** The UI never writes input to disk, localStorage,
  IndexedDB or any cloud store. **Clear** releases all in-memory input
  and the displayed report.
- **Synthetic test data only.** All fixtures and generated cases are
  program-generated. No real user data, public personal dataset or human
  participant is used anywhere in the repository.

## Input handling

- **Strict parsing:** duplicate JSON object properties, lone surrogates,
  BOM, over-deep nesting (>100) and over-long strings (>1 MiB) are
  rejected at the parse layer.
- **Capacity limits (§0.6):** 100,000 records, 1,000 pages, output file
  ≤ 128 MiB, one canonical record ≤ 1 MiB. Over a limit the tool returns
  `INPUT_LIMIT_EXCEEDED` (mapped to a specific code) and never a
  truncated COMPLETE.
- **Path safety:** the output path must stay inside the bundle
  directory; traversal (`..`), absolute paths and symlink escapes are
  rejected, and the output file is resolved through `realpath`.
- **Unicode:** non-ASCII key paths are handled fail-closed by the
  TypeScript engine (RFC 6901 ASCII-only array indices); see the known
  divergence below.
- **Cancellation:** a cancelled Web UI audit never lets a late result
  overwrite newer input (worker terminate + run id).

## Secrets in the repository

`pnpm verify:release` runs a secret scan over every tracked file and
fails on high-confidence secret formats (PEM private-key headers, AWS
`AKIA…` ids, GitHub `ghp_`/`gho_` tokens, `sk-live-`/`sk-proj-` keys,
Slack `xox…` tokens). No such value is present in this release. Test
fixtures that mention the word "password" are validator test strings,
not secrets — the scan deliberately does not match on words alone.

## Known limitations (open, recorded — not hidden)

- **Oracle non-ASCII key-path divergence (T007 review O1, OPEN).**
  A `key.path` with a non-ASCII-digit array index (e.g. Arabic-Indic
  "١") is resolved by the Python Oracle (`str.isdigit()` + `int()`) and
  can yield COMPLETE, while the TypeScript engine treats the key as
  unresolvable (fail-closed) and reports INCOMPLETE. A superscript "²"
  index makes the Oracle CLI exit with an internal error. No frozen
  fixture or generated case uses a non-ASCII key path, so S0 parity is
  unaffected; parity is NOT claimed for such paths. Recorded in
  `S0_GATE_SPEC.json` (`knownDivergences`) and in every report
  (`knownDivergences`). Oracle hardening is required before real-world
  use on untrusted key paths.
- **Misleading limitations sentence in CLI file-error reports (T010
  review O3).** When the CLI cannot read the output file, its report
  says "the trace failed validation", which is wrong for those cases
  (most clearly for `OUTPUT_TOO_LARGE`). The finding code and message
  name the real problem; only the limitations sentence misleads. See
  `docs/adr/ADR-002-cli-report-helper.md` — deliberately left unfixed
  in T013 because sharing the helper is a production-core change.
- **Over-limit E2E case is load-sensitive (T012 review F2).** The live
  `INPUT_LIMIT_EXCEEDED` banner test can time out under heavy parallel
  load; that is a test-timeout issue, not a product issue.
- **Memory.** The 100-run perf loop grows the TS heap by ~220 MB in one
  process (RSS ~722 MB after). No memory cap is in the criterion;
  per-audit peak is lower.
- **Exit code 2 is dual-use.** CLI usage errors and UNPROVABLE verdicts
  share exit code 2; a usage error prints to stderr with no report, an
  UNPROVABLE verdict prints a report. See `USER_GUIDE.md` §3.

## Dependencies

All 106 locked npm packages have permissive, SPDX-identifiable licences
(77 MIT, 14 Apache-2.0, 6 BSD-2-Clause, 2 BSD-3-Clause, 5 ISC,
2 BlueOak-1.0.0 — the BlueOak packages are transitive ESLint-toolchain
deps, accepted explicitly; see `NOTICE` and
`scripts/audit_licenses.mjs`). No GPL/AGPL or unknown-licence
dependency is included. `pnpm audit:licenses` fails if that changes.
The full list is `release/SBOM.spdx.json`. The Python Oracle uses only
the standard library.
