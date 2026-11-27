/**
 * PageIntegrity CLI entry point (P034-T010, PROJECT_BOOK §9.3).
 *
 * A THIN SHELL over the T008 core API (`auditBundle`,
 * `validateTraceBytes`, `verdictExitCode`): this module does argument
 * dispatch, file I/O and exit-code mapping only. It never re-implements
 * verdict semantics — the three-state decision comes from
 * src/core/report.ts, and the CLI only prints it and maps it to a
 * process exit code.
 *
 * Exit codes (PROJECT_BOOK §9.3): 0 COMPLETE, 1 INCOMPLETE,
 * 2 UNPROVABLE, 3 INVALID_INPUT, 4 INTERNAL_ERROR. Exit code 2 is
 * ALSO used for CLI usage errors (unknown command, missing option);
 * a usage error is not an audit verdict and is reported on stderr.
 * No code path ever swallows an error code: an INVALID_INPUT always
 * exits 3, an I/O failure always exits 4, never 0.
 *
 * `main(argv)` never throws: any unexpected exception is caught,
 * reported on stderr and mapped to exit 4 (INTERNAL_ERROR).
 * Only erasable TypeScript syntax is used (no enums, no parameter
 * properties) so Node's type stripping can load it.
 */
import Ajv2020Import from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import {
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { parseJsonStrict } from "../contract/parse.ts";
import {
  TRACE_CONTRACT_ID,
  TRACE_SCHEMA_ID,
} from "../contract/trace-v1.ts";
import { validateTraceBytes } from "../contract/validator.ts";
import {
  OutputFileError,
  readOutputFile,
} from "../core/output-reader.ts";
import { sha256Hex } from "../core/hash.ts";
import {
  INPUT_LIMIT_EXCEEDED_MAPPING,
  KNOWN_DIVERGENCES,
  REPORT_SCHEMA_ID,
  auditBundle,
  verdictExitCode,
  type AuditReport,
} from "../core/report.ts";
import { parseArgs, type CommandName } from "./args.ts";
import { COMMAND_HELP, TOP_HELP } from "./help.ts";
import {
  renderHumanSummary,
  renderReportHtml,
  serializeReportJson,
} from "./render.ts";

/**
 * A downstream pipe that closes early (e.g. `pageintegrity --help | head`)
 * raises EPIPE as an async 'error' event on stdout/stderr; without a
 * handler Node crashes with an unhandled-exception stack trace. Exit
 * with 141 (128 + SIGPIPE) instead: the Unix convention for a closed
 * pipe, distinct from every audit exit code, and it never claims the
 * audit succeeded. When --out was used the report is already on disk.
 */
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(141);
  throw error;
});
process.stderr.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(141);
  throw error;
});

/** ISO-8601 UTC timestamps only (TRACE_CONTRACT §8 decision 2). */
const ISO_UTC_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|\+00:00)$/;

/** Specific §0.6 over-limit codes (report.limitCodeMapping.specific). */
const LIMIT_CODES = new Set(
  Object.keys(INPUT_LIMIT_EXCEEDED_MAPPING.specific),
);

function stderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** Current UTC time in the Oracle's `YYYY-MM-DDTHH:MM:SSZ` shape. */
function nowUtc(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function isIsoUtc(value: string): boolean {
  return ISO_UTC_RE.test(value) && !Number.isNaN(Date.parse(value));
}

/** Read the tool version from package.json (single source of truth). */
function packageVersion(): string {
  const url = new URL("../../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(url, "utf8")) as {
    version?: unknown;
  };
  if (typeof pkg.version !== "string" || pkg.version.length === 0) {
    throw new Error("package.json has no version string");
  }
  return pkg.version;
}

/**
 * Read the trace's declared output.path without trusting it: a
 * malformed trace yields null here and `auditBundle` reports the
 * PARSE_ERROR; a non-string path is not a path. Returns null when no
 * output file is declared.
 */
function declaredOutputPath(traceBytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(traceBytes);
  } catch {
    return null;
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) return null;
  const value = parsed.value as { output?: { path?: unknown } | null };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const path = value.output?.path;
  return typeof path === "string" ? path : null;
}

/**
 * Append the literal §0.6 code to a limit finding's message (mirrors
 * report.ts `limitMessage`, which is module-private there).
 */
function limitMessage(code: string, message: string): string {
  return LIMIT_CODES.has(code)
    ? `${message} [${INPUT_LIMIT_EXCEEDED_MAPPING.literal}]`
    : message;
}

/**
 * Build an INVALID_INPUT report for an output file that cannot be
 * read safely (path escapes the bundle, or the file exceeds the §0.6
 * 128 MiB limit so it is never loaded into memory). This mirrors
 * report.ts `invalidInputReport` field for field — the CLI cannot call
 * `auditBundle` for these cases because there are no output bytes to
 * audit — and every CLI-emitted report is validated against the
 * report schema in tests, so drift is caught.
 */
function invalidInputReportForFileError(
  traceBytes: Uint8Array,
  error: OutputFileError,
  generatedAt: string,
): AuditReport {
  return {
    schema: REPORT_SCHEMA_ID,
    verdict: "INVALID_INPUT",
    runId: null,
    schemaVersion: TRACE_SCHEMA_ID,
    scopeSha256: null,
    snapshot: null,
    expectedTotal: null,
    counts: {
      pageCount: null,
      pageRecordCount: null,
      uniqueKeyCount: null,
      duplicateKeyCount: null,
      outputRecordCount: null,
      expectedTotal: null,
    },
    proofConditions: [],
    findings: [
      {
        code: error.code,
        severity: "BLOCKING",
        pageIndex: null,
        keyFingerprint: "",
        fieldPath: error.fieldPath,
        expected: "",
        actual: "",
        family: "",
        message: limitMessage(error.code, error.message),
      },
    ],
    artifactHashes: {
      traceSha256: sha256Hex(traceBytes),
    },
    assumptions: [],
    limitations: ["the trace failed validation; no verdict can be derived"],
    limitCodeMapping: INPUT_LIMIT_EXCEEDED_MAPPING,
    knownDivergences: KNOWN_DIVERGENCES,
    generatedAt,
  };
}

/**
 * Create a directory path one component at a time, WITHOUT recursion
 * (T012; T010 review O1). Node 24's recursive `mkdirSync` loops
 * forever on procfs: creating a child under /proc fails with ENOENT
 * and the recursive implementation retries the same component
 * indefinitely instead of returning the error (reproduced with stock
 * Node 24.22.1: `timeout 5 node -e 'mkdirSync("/proc/x/y",
 * {recursive:true})'` is killed by the timeout; a single plain
 * `mkdirSync("/proc/x")` throws ENOENT immediately, and on /sys it
 * throws EROFS). This version is bounded by the number of path
 * components: each component is stat'ed once and created once with a
 * plain `mkdirSync`; any failure returns false immediately. An
 * existing non-directory component also returns false.
 */
function ensureParentDir(dir: string): boolean {
  const absolute = resolve(dir);
  const parts = absolute.split(sep).filter((part) => part !== "");
  let current = absolute.startsWith(sep) ? sep : "";
  for (const part of parts) {
    current =
      current === ""
        ? part
        : current === sep
          ? `${sep}${part}`
          : `${current}${sep}${part}`;
    let existsAsDir: boolean | null = null;
    try {
      existsAsDir = statSync(current).isDirectory();
    } catch {
      // Missing path: existsAsDir stays null (created below).
    }
    if (existsAsDir === true) {
      continue;
    }
    if (existsAsDir === false) {
      return false;
    }
    try {
      mkdirSync(current);
    } catch {
      return false;
    }
  }
  return true;
}

/** Write text to a file, creating parent directories. False on error. */
function writeTextFile(path: string, text: string): boolean {
  try {
    if (!ensureParentDir(dirname(resolve(path)))) {
      stderr(`cannot write ${JSON.stringify(path)}: cannot create parent directory`);
      return false;
    }
    writeFileSync(path, text, "utf8");
    return true;
  } catch (error) {
    stderr(
      `cannot write ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/** Emit a report: to --out (JSON or HTML) or to stdout. */
function emitReport(
  report: AuditReport,
  format: string,
  outPath: string | undefined,
): number {
  const text =
    format === "html" ? renderReportHtml(report) : serializeReportJson(report);
  if (outPath !== undefined) {
    if (!writeTextFile(outPath, text)) return 4;
    process.stdout.write(renderHumanSummary(report, outPath));
    return verdictExitCode(report.verdict);
  }
  process.stdout.write(text);
  return verdictExitCode(report.verdict);
}

function runVersion(): number {
  let version: string;
  try {
    version = packageVersion();
  } catch (error) {
    stderr(
      `cannot read package.json: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 4;
  }
  process.stdout.write(
    `pageintegrity ${version}\n` +
      `trace contract: ${TRACE_SCHEMA_ID} (${TRACE_CONTRACT_ID})\n` +
      `report schema: ${REPORT_SCHEMA_ID}\n`,
  );
  return 0;
}

function runValidateTrace(options: Map<string, string>): number {
  const tracePath = options.get("trace") as string;
  let traceBytes: Buffer;
  try {
    traceBytes = readFileSync(tracePath);
  } catch (error) {
    stderr(
      `cannot read trace file ${JSON.stringify(tracePath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 4;
  }
  const result = validateTraceBytes(traceBytes);
  if (!result.valid) {
    process.stdout.write("valid: false\n");
    process.stdout.write(`errors (${result.errors.length}):\n`);
    for (const e of result.errors) {
      process.stdout.write(
        `  [${e.code}] ${e.fieldPath} — ${e.message}\n`,
      );
    }
    return 3;
  }
  const lines: string[] = ["valid: true"];
  const parsed = parseJsonStrict(
    new TextDecoder("utf-8").decode(traceBytes),
  );
  if (parsed.ok) {
    const value = parsed.value as { run?: { id?: unknown } };
    if (typeof value.run?.id === "string") {
      lines.push(`run: ${value.run.id}`);
    }
  }
  lines.push(
    `pages: ${result.counts.pageCount} records: ${result.counts.pageRecordCount}`,
  );
  let pass = 0;
  let fail = 0;
  let unknown = 0;
  for (const p of result.premises) {
    if (p.status === "PASS") pass += 1;
    else if (p.status === "FAIL") fail += 1;
    else unknown += 1;
  }
  lines.push(`premises: ${pass} PASS, ${fail} FAIL, ${unknown} UNKNOWN`);
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/**
 * Resolve the output-file bytes for `audit`.
 *
 * - `--output` wins when given: the file is read directly (an
 *   unreadable file is a CLI error, exit 4 — the Oracle's behaviour
 *   for its own --output argument).
 * - Otherwise the trace's declared output.path is resolved inside
 *   --bundle (or the trace file's own directory): a missing file is
 *   audit evidence (null bytes -> OUTPUT_MISSING -> INCOMPLETE);
 *   a path escape or an over-limit file is INVALID_INPUT and is
 *   returned as a file error for a synthesized report.
 * - No declared output path: null bytes (premise gap, Oracle I6).
 */
function resolveAuditOutputBytes(
  traceBytes: Uint8Array,
  tracePath: string,
  options: Map<string, string>,
): {
  bytes: Uint8Array | null;
  fileError: OutputFileError | null;
  cliError: string | null;
} {
  const explicit = options.get("output");
  if (explicit !== undefined) {
    try {
      return { bytes: readFileSync(explicit), fileError: null, cliError: null };
    } catch (error) {
      return {
        bytes: null,
        fileError: null,
        cliError: `cannot read output file ${JSON.stringify(explicit)}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const declared = declaredOutputPath(traceBytes);
  if (declared === null) {
    return { bytes: null, fileError: null, cliError: null };
  }
  const bundleDir = options.get("bundle") ?? dirname(resolve(tracePath));
  try {
    return {
      bytes: readOutputFile(bundleDir, declared),
      fileError: null,
      cliError: null,
    };
  } catch (error) {
    if (error instanceof OutputFileError) {
      if (error.code === "OUTPUT_MISSING") {
        // Declared but absent: audit evidence, not a CLI error.
        return { bytes: null, fileError: null, cliError: null };
      }
      return { bytes: null, fileError: error, cliError: null };
    }
    // e.g. the bundle directory itself does not exist (realpathSync).
    return {
      bytes: null,
      fileError: null,
      cliError: `cannot read bundle directory ${JSON.stringify(bundleDir)}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function runAudit(options: Map<string, string>): number {
  const tracePath = options.get("trace") as string;
  let traceBytes: Buffer;
  try {
    traceBytes = readFileSync(tracePath);
  } catch (error) {
    stderr(
      `cannot read trace file ${JSON.stringify(tracePath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 4;
  }
  const format = options.get("format") ?? "json";
  if (format !== "json" && format !== "html") {
    stderr(`--format must be "json" or "html" (got ${JSON.stringify(format)})`);
    return 2;
  }
  const generatedAtOption = options.get("generated-at");
  if (generatedAtOption !== undefined && !isIsoUtc(generatedAtOption)) {
    stderr(
      `--generated-at must be an ISO-8601 UTC timestamp (got ${JSON.stringify(generatedAtOption)})`,
    );
    return 2;
  }
  const generatedAt = generatedAtOption ?? nowUtc();
  const resolved = resolveAuditOutputBytes(traceBytes, tracePath, options);
  if (resolved.cliError !== null) {
    stderr(resolved.cliError);
    return 4;
  }
  const report =
    resolved.fileError !== null
      ? invalidInputReportForFileError(traceBytes, resolved.fileError, generatedAt)
      : auditBundle(traceBytes, resolved.bytes, { generatedAt });
  return emitReport(report, format, options.get("out"));
}

/**
 * Minimal structural type for the compiled Ajv validator we use.
 * Same pattern as src/contract/validator.ts: Ajv's bundled .d.ts
 * files import extensionless subpaths ("./compile") that do not
 * resolve under this tsconfig's `moduleResolution: NodeNext`, so the
 * validator is typed structurally here instead of importing Ajv's own
 * types; the runtime behaviour is unchanged (same Ajv version, same
 * options as the T008 report-schema script).
 */
interface CompiledReportValidator {
  (data: unknown): boolean;
  errors?:
    | Array<{
        instancePath: string;
        keyword: string;
        message?: string;
      }>
    | null;
}

type Ajv2020Constructor = new (opts?: {
  strict?: boolean;
  strictTuples?: boolean;
  allErrors?: boolean;
}) => { compile(schema: unknown): CompiledReportValidator };

const Ajv2020 = Ajv2020Import as unknown as Ajv2020Constructor;
const addFormats = addFormatsImport as unknown as (ajv: unknown) => void;

function reportSchemaValidator(): (
  report: unknown,
) => { ok: boolean; errors: string[] } {
  const schemaUrl = new URL(
    "../../specs/pageintegrity.report.v1.schema.json",
    import.meta.url,
  );
  const schema = JSON.parse(readFileSync(schemaUrl, "utf8")) as unknown;
  const ajv = new Ajv2020({
    strict: true,
    strictTuples: false,
    allErrors: true,
  });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  return (report: unknown) => {
    const ok = validate(report) as boolean;
    const errors = ok
      ? []
      : (validate.errors ?? []).map(
          (e) => `${e.instancePath} ${e.keyword}: ${e.message ?? ""}`,
        );
    return { ok, errors };
  };
}

function runReport(options: Map<string, string>): number {
  const inputPath = options.get("input") as string;
  let inputBytes: Buffer;
  try {
    inputBytes = readFileSync(inputPath);
  } catch (error) {
    stderr(
      `cannot read report file ${JSON.stringify(inputPath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 4;
  }
  const format = options.get("format") ?? "html";
  if (format !== "html" && format !== "json") {
    stderr(`--format must be "html" or "json" (got ${JSON.stringify(format)})`);
    return 2;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(inputBytes);
  } catch {
    stderr(`report file ${JSON.stringify(inputPath)} is not valid UTF-8`);
    return 3;
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    stderr(
      `report file ${JSON.stringify(inputPath)} is not valid JSON: ${parsed.error.code} ${parsed.error.message}`,
    );
    return 3;
  }
  let validate: ReturnType<typeof reportSchemaValidator>;
  try {
    validate = reportSchemaValidator();
  } catch (error) {
    stderr(
      `cannot load the report schema: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 4;
  }
  const check = validate(parsed.value);
  if (!check.ok) {
    stderr(
      `report file ${JSON.stringify(inputPath)} fails the pageintegrity.report/v1 schema:`,
    );
    for (const e of check.errors) stderr(`  ${e}`);
    return 3;
  }
  const report = parsed.value as AuditReport;
  const rendered =
    format === "html" ? renderReportHtml(report) : serializeReportJson(report);
  const outPath = options.get("out");
  if (outPath !== undefined) {
    if (!writeTextFile(outPath, rendered)) return 4;
    process.stdout.write(`report written to: ${outPath}\n`);
    return 0;
  }
  process.stdout.write(rendered);
  return 0;
}

/**
 * Dispatch one argv (already stripped of node + script). Returns the
 * process exit code; never throws.
 */
export function main(argv: readonly string[]): number {
  try {
    const parsed = parseArgs(argv);
    switch (parsed.kind) {
      case "help": {
        if (parsed.command !== null) {
          process.stdout.write(COMMAND_HELP[parsed.command]);
        } else {
          process.stdout.write(TOP_HELP);
        }
        return 0;
      }
      case "version":
        return runVersion();
      case "usage-error":
        stderr(`usage error: ${parsed.message}`);
        stderr(`Run \`pageintegrity --help\` for usage.`);
        return 2;
      case "command": {
        const command: CommandName = parsed.command;
        if (command === "validate-trace") return runValidateTrace(parsed.options);
        if (command === "audit") return runAudit(parsed.options);
        if (command === "report") return runReport(parsed.options);
        return runVersion();
      }
    }
  } catch (error) {
    // INTERNAL_ERROR: never emit a verdict (or a 0) after an unexpected
    // failure.
    stderr(
      `internal error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 4;
  }
}
