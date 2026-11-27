/**
 * Help text for the PageIntegrity CLI (P034-T010, PROJECT_BOOK §9.3).
 *
 * Pure string constants — no I/O. The top-level help lists the four
 * subcommands and the exit-code contract; each subcommand has its own
 * help page with its options, exit codes and one example.
 */
import type { CommandName } from "./args.ts";

export const TOP_HELP = `pageintegrity — API 取数完整性审计器 (P034)

USAGE
  pageintegrity <command> [options]
  pageintegrity --help | --version

COMMANDS
  validate-trace   Validate a pageintegrity.trace/v1 file (exit 0 valid, 3 invalid)
  audit            Audit one trace+output bundle and print a pageintegrity.report/v1
  report           Render a pageintegrity.report/v1 file as HTML or JSON
  version          Print the tool, trace-contract and report-schema versions

EXIT CODES (PROJECT_BOOK §9.3)
  0  COMPLETE       1  INCOMPLETE     2  UNPROVABLE
  3  INVALID_INPUT  4  INTERNAL_ERROR
  Exit code 2 is also used for CLI usage errors (unknown command or bad
  flags); a usage error is not an audit verdict and prints to stderr.
  Exit code 141 means the output pipe closed early (e.g. \`| head\`);
  it is not an audit code, and a report written with --out is unaffected.

Run \`pageintegrity <command> --help\` for one command's options.
`;

export const COMMAND_HELP: Record<CommandName, string> = {
  "validate-trace": `pageintegrity validate-trace — validate a trace file

USAGE
  pageintegrity validate-trace --trace ./trace.json

OPTIONS
  --trace <path>   Trace file to validate (required)

BEHAVIOUR
  Runs the T002 strict parser, the frozen trace schema and the
  cross-field rules (PROJECT_BOOK §0, §5). Prints whether the trace
  is valid, its run id, page/record counts and the COMPLETE-premise
  summary. Nothing is written to disk.

EXIT CODES
  0  the trace is valid
  3  INVALID_INPUT — the trace is malformed or fails the schema/rules
  4  INTERNAL_ERROR — the trace file cannot be read
  2  CLI usage error (missing --trace, unknown option)
`,
  audit: `pageintegrity audit — audit one trace+output bundle

USAGE
  pageintegrity audit --trace ./trace.json [--bundle ./audit-bundle/]
                      [--output ./output.jsonl] [--out ./report.json]
                      [--format json|html] [--generated-at <ISO-8601-UTC>]

OPTIONS
  --trace <path>        Trace file to audit (required)
  --bundle <dir>        Bundle directory holding the declared output file.
                        The trace's output.path is resolved inside this
                        directory (path traversal and symlink escape are
                        rejected, PROJECT_BOOK §0.6). Default: the trace
                        file's own directory.
  --output <path>       Read the output file from this path instead of
                        resolving output.path inside --bundle. An unreadable
                        file is an INTERNAL_ERROR (exit 4).
  --out <path>          Write the pageintegrity.report/v1 to this file
                        (parent directories are created). Without --out the
                        report JSON is printed to stdout.
  --format json|html    Report format for --out (default: json)
  --generated-at <ts>   generatedAt written into the report (ISO-8601 UTC,
                        e.g. 2026-11-27T00:00:00Z). Default: the current
                        UTC time. Always supplied, so emitted reports
                        satisfy PROJECT_BOOK §9.4 literally.

BEHAVIOUR
  Runs the T008 auditBundle pipeline (parse, schema, cross-field,
  page-chain, key-multiset, output audit, three-state verdict).
  With --out the full report is written there and a human summary
  (verdict, counts, proof conditions, findings) is printed to stdout.
  Without --out the report itself (JSON by default, HTML with
  --format html) is printed to stdout and no summary is added, so
  stdout stays machine-readable. The report always carries
  limitCodeMapping (PROJECT_BOOK §0.6 literal code INPUT_LIMIT_EXCEEDED
  plus the specific code) and knownDivergences. When a limit finding
  fires, the stdout summary prints the literal code and the specific
  code together.

  A declared output file that is absent from the bundle is audit
  evidence, not a CLI error: the audit reports OUTPUT_MISSING and the
  verdict is INCOMPLETE (exit 1). An output path that escapes the
  bundle, or an output file over the §0.6 128 MiB limit, is
  INVALID_INPUT (exit 3) with a report written to --out when given.

EXIT CODES (PROJECT_BOOK §9.3)
  0  COMPLETE       1  INCOMPLETE     2  UNPROVABLE
  3  INVALID_INPUT  4  INTERNAL_ERROR (unreadable trace, unwritable --out)
  2  CLI usage error (missing --trace, unknown option)
`,
  report: `pageintegrity report — render an audit report file

USAGE
  pageintegrity report --input ./audit-report.json [--format html|json]
                       [--out ./report.html]

OPTIONS
  --input <path>     pageintegrity.report/v1 JSON file to render (required)
  --format html|json Render format (default: html)
  --out <path>       Write the rendered report here (parent directories
                     are created). Without --out the rendering is printed
                     to stdout.

BEHAVIOUR
  Reads a pageintegrity.report/v1 file, rejects it when it is not valid
  JSON or fails the report schema (specs/pageintegrity.report.v1.schema.json),
  then renders it. The HTML rendering is self-contained (no external
  resources) and HTML-escapes every value from the report. The input
  report's generatedAt is preserved, never overwritten.

EXIT CODES
  0  the report was rendered
  3  INVALID_INPUT — the input is not valid JSON or fails the report schema
  4  INTERNAL_ERROR — the input cannot be read or --out cannot be written
  2  CLI usage error (missing --input, unknown option)
`,
  version: `pageintegrity version — print versions

USAGE
  pageintegrity version

BEHAVIOUR
  Prints the tool version (from package.json), the frozen trace
  contract id and the report schema id. No file is read or written
  apart from package.json.

EXIT CODES
  0  always (unless package.json cannot be read: exit 4)
`,
};
