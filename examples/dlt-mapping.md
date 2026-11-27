# Mapping a dlt incremental load to a PageIntegrity trace

This is a **manual field-mapping guide, not an integration**. PageIntegrity
does not connect to dlt, has no dlt destination or verifier, and does not
read your pipelines. You record the incremental load yourself — with the
recorder example in `examples/recorder-python/`, or with pipeline code
that emits the same JSON — and audit the resulting bundle offline with
the local CLI.

## Why this mapping exists

Two dlt issues motivate it (PROJECT_BOOK §2.2–2.3):

- [dlt Issue #4557](https://github.com/dlt-hub/dlt/issues/4557) (Open as
  of 2026-11-27; reported on dlt 1.31.0 dev): with a single-column
  `primary_key`, the Arrow table and Pandas frame paths of an incremental
  load could delete new rows that shared a primary key with the previous
  batch's boundary row. In the issue's reproduction the dict path kept
  `(id=1, ts=12)` while the Arrow path lost that row; commenters reported
  the same class of problem on the Pandas path. The reported root cause
  was boundary dedup keyed on the row index rather than on the already
  loaded boundary rows.
- [dlt Issue #4523](https://github.com/dlt-hub/dlt/issues/4523) (closed
  2026-10-15 by [PR #4525](https://github.com/dlt-hub/dlt/pull/4525)):
  with a descending cursor, a new record sharing the cursor value of an
  already loaded row could be mistaken for an out-of-range signal, so the
  second page was never requested. In the reproduction the second page's
  new record `(id=2, ts=2)` was never loaded and the run reported no
  error.

Both cases share the same lesson: "the cursor advanced and nothing
errored" is not evidence that every record arrived. A trace records the
pages, the keys and the totals so the claim can be checked.

These are reports about specific dlt versions and data paths. They do not
mean every dlt resource, destination or version loses rows, and #4523
already has an associated fix. This guide is for auditing *your* load's
output, whatever tool produced it.

## Field mapping

| dlt concept | Trace field | Notes |
|---|---|---|
| Pipeline run | `run.id` | One stable id per run (the dlt load id / run id is a good value). |
| Resource / source name | `run.source.label` | Human-readable, non-sensitive label. |
| `run.source.kind` | `DLT` | Marks the source type; it does not trigger any connection. |
| Resource `primary_key` | `key.path` (e.g. `/id`), `key.type`, `key.uniqueWithinSnapshot`, `key.uniquenessBasis` | The trace key must be the record's stable unique key. Use the resource's primary key. Only claim `uniqueWithinSnapshot: true` with basis `SOURCE_CONSTRAINT` if the source actually constrains it; otherwise `false` (verdict at most UNPROVABLE). |
| Incremental cursor value used for a page (`updated_at`, `id`, …) | `pages[].requestCursor` / `pages[].returnCursor` | Record the cursor value the load actually used for that page, as a plain string (e.g. `ts:12` or the cursor's string form). First page `requestCursor` must be `null`. If the cursor is sensitive, record its SHA-256 with encoding `SHA256`. |
| Whether the source returned another page | `pages[].hasMore` | The source's own statement, not inferred from record counts. |
| One loaded row | `pages[].records[]` | `key` = the primary-key value; `rowSha256` = SHA-256 of the JCS form of the full row JSON. |
| Authoritative source count | `expectedTotal.value`, `expectedTotal.basis` `SOURCE_COUNT` | dlt does not usually know the source total. If the source exposes no authoritative count, use `value: null` and `basis: UNKNOWN`. The verdict is then at most UNPROVABLE — do not invent a total from the loaded rows. |
| The source snapshot the pages came from | `snapshot.kind`, `snapshot.id` | `SOURCE_SNAPSHOT` with the source's snapshot/export id when one exists. If the load has no stable snapshot (the source kept changing during the load), use kind `UNKNOWN` and id `null` — the verdict will be at most UNPROVABLE, which is the honest result. |
| Resource filters / cursor bounds | `scope.sha256` | SHA-256 of the JCS form of a scope descriptor (resource, filters, cursor bounds — never credentials). The same value goes into `snapshot.scopeSha256` and `expectedTotal.scopeSha256`. |
| The load's final output rows | `output` (`path`, `format` `JSONL`/`JSON_ARRAY`, `sha256`, `recordCount`) | The output file's raw bytes and parsed record count. |

## Boundary overlap: deduplicate before you record

dlt's incremental logic deliberately overlaps the cursor boundary between
batches and deduplicates on load. That overlap belongs to the pipeline,
not to the audit: **record each unique key once, in page order, in the
trace**. If you record the overlapping boundary row twice (once per page),
the audit will correctly report `DUPLICATE_KEY_CROSS_PAGE` and the
verdict will be INCOMPLETE — not because records were lost, but because
the trace describes the same key twice. The trace must describe the
record set the load claims to have delivered, after the pipeline's own
dedup.

## What the verdict means for your load

- `COMPLETE` — the load returned every record of the stated snapshot
  exactly once, in a closed chain, and the final output matches the
  pages. A #4557-style silent deletion would surface as
  `OUTPUT_MISSING_RECORD`; a #4523-style early stop would surface as a
  chain/count contradiction.
- `INCOMPLETE` — a concrete contradiction was found. Inspect the
  finding (which page, which key) before re-running.
- `UNPROVABLE` — no contradiction, but a premise is missing (usually
  no authoritative expected total, or no snapshot binding). The load may
  be fine, but PageIntegrity cannot prove it from this trace.
- `INVALID_INPUT` — the trace or output failed validation. Run
  `validate-trace` first; it names the offending field.

## What this guide is not

- Not a dlt destination, verifier, or pipeline change. PageIntegrity
  never logs into dlt and never runs your pipelines.
- Not a claim that dlt incremental loads are broken. #4523 has an
  associated fix and #4557 is a report about specific data paths; this
  guide is for auditing *your* load's output.
