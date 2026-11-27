# ADR-002 — CLI duplicates `report.ts` `invalidInputReport` instead of sharing it

- **Status:** Accepted (leave as documented; revisit in a future core task)
- **Date:** 2026-11-27 (P034-T013; decision owned by T013 per the T010
  review O3 and the T011/T012 carried-items lists)
- **Context:** When the CLI cannot read the output file at all (path
  escapes the bundle, file missing, or file over the §0.6 128 MiB limit),
  there are no output bytes to audit, so `auditBundle` cannot be called.
  The CLI therefore builds the `INVALID_INPUT` report itself in
  `src/cli/main.ts:152` (`invalidInputReportForFileError`), mirroring
  `src/core/report.ts:213` (`invalidInputReport`) field for field — as
  the comment at `src/cli/main.ts:147` states.
- **Decision:** Leave the duplication in place, documented here. Do NOT
  export/share the core helper in T013.
- **Why:**
  1. Sharing the helper would mean exporting `report.ts`'s
     module-private `invalidInputReport` (a production-core change).
     T013's scope rule (IMPLEMENTATION_PLAN §6.3) is docs / licences /
     packaging config only; a core refactor does not belong here, and
     T014 is a read-only review that must not edit business source.
  2. Drift is already guarded: every CLI-emitted report is validated
     against the report schema in the CLI test suite
     (`tests/cli/cli.test.ts`), so a divergence that breaks the schema
     fails the suite. The two functions are also both covered by the
     same acceptance runs (`pnpm test`, `pnpm test:cli`).
  3. The duplication is small (one report-shaped object literal) and
     explicitly marked as a mirror in the source comment.
- **Known wart (recorded, not fixed here):** both copies carry the same
  `limitations` string —
  `"the trace failed validation; no verdict can be derived"`
  (`src/cli/main.ts:191`, `src/core/report.ts:234`). In `report.ts` the
  string is correct: that path is reached when the trace itself failed
  validation. In the CLI copy it is misleading: the function is reached
  for output-file errors (`OUTPUT_PATH_TRAVERSAL`, `OUTPUT_MISSING`,
  `OUTPUT_TOO_LARGE`), where the trace may have validated fine — most
  clearly for `OUTPUT_TOO_LARGE`, where the trace is valid and only the
  output file exceeds 128 MiB. A reader of such a report could wrongly
  conclude the trace was at fault. The finding code and message on the
  report name the real problem, so the verdict is unaffected; only the
  limitations sentence misleads.
- **Future fix (when a core task opens):** export a shared helper from
  `src/core/report.ts` (e.g. `invalidInputReportForFileError`) that takes
  the file error and produces the report, with a limitations string that
  describes the file error instead of claiming the trace failed
  validation; delete the CLI copy; keep the schema-validation tests.
  Do not do this as a drive-by in a docs/packaging task.
