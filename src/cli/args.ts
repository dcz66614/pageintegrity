/**
 * Command-line argument parser for the PageIntegrity CLI (P034-T010,
 * PROJECT_BOOK §9.3).
 *
 * Pure function, no I/O: `parseArgs(argv)` turns `process.argv.slice(2)`
 * into a command + option map, or a usage error. The parser is strict
 * on purpose — this tool's job is to prove things about inputs, so a
 * misspelled flag or a duplicated option must fail loudly (exit 2,
 * a CLI usage error, not an audit verdict) instead of being silently
 * reinterpreted.
 *
 * Grammar:
 *   pageintegrity [--help|-h] [--version|-V]
 *   pageintegrity <command> [options]
 *   pageintegrity <command> --help
 *
 * Commands: validate-trace, audit, report, version.
 * Options are `--name value` or `--name=value`; boolean flags are
 * `--name` alone. No positional arguments exist; any bare token is a
 * usage error. An option given twice is a usage error.
 * Only erasable TypeScript syntax is used (no enums, no parameter
 * properties) so Node's type stripping can load it.
 */

export type CommandName =
  | "validate-trace"
  | "audit"
  | "report"
  | "version";

export const COMMANDS: readonly CommandName[] = [
  "validate-trace",
  "audit",
  "report",
  "version",
] as const;

export interface OptionSpec {
  /** Long option name, without the leading `--`. */
  name: string;
  /** True when the option takes a value (`--out FILE`). */
  takesValue: boolean;
  /** True when the option must be present. */
  required: boolean;
}

/** Option table per command (PROJECT_BOOK §9.3). */
export const COMMAND_OPTIONS: Record<CommandName, readonly OptionSpec[]> = {
  "validate-trace": [
    { name: "trace", takesValue: true, required: true },
  ],
  audit: [
    { name: "trace", takesValue: true, required: true },
    { name: "bundle", takesValue: true, required: false },
    { name: "output", takesValue: true, required: false },
    { name: "out", takesValue: true, required: false },
    { name: "format", takesValue: true, required: false },
    { name: "generated-at", takesValue: true, required: false },
  ],
  report: [
    { name: "input", takesValue: true, required: true },
    { name: "format", takesValue: true, required: false },
    { name: "out", takesValue: true, required: false },
  ],
  version: [],
} as const;

export type ParsedArgs =
  | { kind: "help"; command: CommandName | null }
  | { kind: "version" }
  | { kind: "command"; command: CommandName; options: Map<string, string> }
  | { kind: "usage-error"; message: string };

function usageError(message: string): ParsedArgs {
  return { kind: "usage-error", message };
}

/**
 * Parse `argv` (already stripped of the node binary and script path).
 * Never throws; every failure is a `usage-error` result.
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 0) {
    return { kind: "help", command: null };
  }
  const first = argv[0];
  if (first === "--help" || first === "-h") {
    if (argv.length > 1) {
      return usageError(
        `--help takes no further arguments (got ${JSON.stringify(argv[1])})`,
      );
    }
    return { kind: "help", command: null };
  }
  if (first === "--version" || first === "-V") {
    if (argv.length > 1) {
      return usageError(
        `--version takes no further arguments (got ${JSON.stringify(argv[1])})`,
      );
    }
    return { kind: "version" };
  }
  if (first.startsWith("-")) {
    return usageError(`unknown flag ${JSON.stringify(first)}`);
  }
  if (!(COMMANDS as readonly string[]).includes(first)) {
    return usageError(
      `unknown command ${JSON.stringify(first)} (expected one of: ${COMMANDS.join(", ")})`,
    );
  }
  const command = first as CommandName;
  const specs = COMMAND_OPTIONS[command];
  const options = new Map<string, string>();
  let i = 1;
  while (i < argv.length) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      if (i !== argv.length - 1) {
        return usageError(
          `--help takes no further arguments (got ${JSON.stringify(argv[i + 1])})`,
        );
      }
      return { kind: "help", command };
    }
    if (!token.startsWith("--")) {
      return usageError(
        `unexpected positional argument ${JSON.stringify(token)} (this CLI takes options only)`,
      );
    }
    const body = token.slice(2);
    if (body.length === 0) {
      return usageError(`bare "--" is not an option`);
    }
    const eq = body.indexOf("=");
    const name = eq === -1 ? body : body.slice(0, eq);
    const inlineValue = eq === -1 ? null : body.slice(eq + 1);
    const spec = specs.find((s) => s.name === name);
    if (spec === undefined) {
      return usageError(
        `unknown option ${JSON.stringify(`--${name}`)} for command ${command}`,
      );
    }
    if (options.has(name)) {
      return usageError(`option --${name} given twice`);
    }
    if (spec.takesValue) {
      let value: string;
      if (inlineValue !== null) {
        value = inlineValue;
      } else {
        i += 1;
        if (i >= argv.length) {
          return usageError(`option --${name} requires a value`);
        }
        value = argv[i];
      }
      if (value.length === 0) {
        return usageError(`option --${name} requires a non-empty value`);
      }
      options.set(name, value);
    } else {
      if (inlineValue !== null) {
        return usageError(`option --${name} takes no value`);
      }
      options.set(name, "true");
    }
    i += 1;
  }
  for (const spec of specs) {
    if (spec.required && !options.has(spec.name)) {
      return usageError(
        `command ${command} requires option --${spec.name}`,
      );
    }
  }
  return { kind: "command", command, options };
}
