# Mapping an n8n pagination loop to a PageIntegrity trace

This is a **manual field-mapping guide, not an integration**. PageIntegrity
does not connect to n8n, has no n8n node, and does not read your workflows.
You record the pagination loop yourself — with the recorder examples in
`examples/recorder-js/` and `examples/recorder-python/`, or with a Code
node that emits the same JSON — and audit the resulting bundle offline
with the local CLI.

## Why this mapping exists

The motivating case is [n8n Issue #33440](https://github.com/n8n-io/n8n/issues/33440)
(2026-07-02): a Data Table `Get row(s)` node with `Return All=true` over a
table of more than 1,000 rows returned 43,584 records that contained only
about 27,831 unique IDs — roughly 36% duplicates — while about 15,750 real
records were silently missing. The node reported success and the total
count looked correct. The reported root cause was pagination without a
stable `ORDER BY`: `LIMIT`/`OFFSET` over an unstable physical order can
return the same row twice and skip others. The maintainer described the
issue as a known issue with a fix in progress and pointed to
[PR #33358](https://github.com/n8n-io/n8n/pull/33358), merged 2026-07-02
and released in n8n 2.30.0, which appends the unique primary key `id` as
the final tie-breaker for deterministic ordering.

That case is a historical fault pattern ("total correct does not mean
records complete"). It does not prove that any current n8n version still
has the defect, and this guide does not claim otherwise. What it proves is
that a pagination loop needs an independent completeness check — which is
what a trace records.

Note on sources: the n8n official Data Table / HTTP Request documentation
was not reliably readable during this project (PROJECT_BOOK §2.4), so this
mapping is based on the issue record and on generic pagination concepts,
not on quoted node behaviour. Re-check the current node documentation
before relying on any node-specific detail below.

## Field mapping

| n8n concept | Trace field | Notes |
|---|---|---|
| Workflow execution | `run.id` | One stable id per execution (the n8n execution id is a good value). |
| Workflow / node name | `run.source.label` | Human-readable, non-sensitive label. |
| `run.source.kind` | `N8N` | Marks the source type; it does not trigger any connection. |
| Pagination parameter you sent (offset, page number, or the `pagination` cursor) | `pages[].requestCursor` | First page must be `null`. Plain `offset:N` strings are the usual form. |
| Next-page token / offset the response returned | `pages[].returnCursor` | Must equal the next page's `requestCursor` exactly. |
| Whether the node returned another page | `pages[].hasMore` | The source's own statement, not inferred from record counts. |
| One returned row | `pages[].records[]` | `key` = the row's stable unique key (below); `rowSha256` = SHA-256 of the JCS form of the full row JSON. |
| The table's unique primary key (e.g. the `id` column) | `key.path` (e.g. `/id`), `key.type` `STRING`, `key.uniqueWithinSnapshot` `true`, `key.uniquenessBasis` `SOURCE_CONSTRAINT` | Only claim uniqueness if the source actually constrains it. If the key is not guaranteed unique, set `uniqueWithinSnapshot` to `false` — the verdict will be at most UNPROVABLE, which is the honest result. |
| Authoritative row count from the source (e.g. a count query against the same table/snapshot) | `expectedTotal.value`, `expectedTotal.basis` `SOURCE_COUNT` | If the source exposes no authoritative count, use `value: null` and `basis: UNKNOWN`. The verdict is then at most UNPROVABLE — do not invent a total from the returned rows. |
| The table snapshot / export the pages came from | `snapshot.kind` `SOURCE_SNAPSHOT`, `snapshot.id` | Use the source's snapshot or export id when one exists; `null` otherwise. |
| Query filters / sort (table, filters, sort keys) | `scope.sha256` | SHA-256 of the JCS form of a scope descriptor (filters + sort, never credentials). The same value goes into `snapshot.scopeSha256` and `expectedTotal.scopeSha256`. |
| The workflow's final output items | `output` (`path`, `format` `JSONL`/`JSON_ARRAY`, `sha256`, `recordCount`) | The output file's raw bytes and parsed record count. |

## What the verdict means for your loop

- `COMPLETE` — the loop returned every record of the stated snapshot
  exactly once, in a closed chain, and the final output matches the
  pages. This is the result the #33440 loop would have failed: the
  duplicated IDs and the missing records would surface as
  `DUPLICATE_KEY_CROSS_PAGE` / `OUTPUT_MISSING_RECORD`.
- `INCOMPLETE` — a concrete contradiction was found. Do not re-run the
  loop and hope it goes away; inspect the finding (which page, which
  key) and fix the pagination (stable sort, deterministic cursor).
- `UNPROVABLE` — no contradiction, but a premise is missing (usually
  no authoritative expected total, or no snapshot binding). The loop may
  be fine, but PageIntegrity cannot prove it from this trace.
- `INVALID_INPUT` — the trace or output failed validation. Run
  `validate-trace` first; it names the offending field.

## What this guide is not

- Not an n8n node, credential, or API client. PageIntegrity never logs
  into n8n and never calls your workflows.
- Not a claim that n8n pagination is broken. The #33440 fix (PR #33358)
  is merged; this guide is for auditing *your* loop's output, whatever
  tool produced it.
