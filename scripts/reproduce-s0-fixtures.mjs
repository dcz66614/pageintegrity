#!/usr/bin/env node
/**
 * pnpm fixtures:reproduce --seed 20261127 — P034-T003 acceptance:
 * prove the committed S0 fixtures are byte-identical to a fresh
 * regeneration from the fixed seed.
 *
 * Regenerates the fixed set and the 1,000 generated cases into a temp
 * directory (os.tmpdir, single run only) and compares both trees against
 * fixtures/s0/fixed and fixtures/s0/generator: same relative file list,
 * byte-identical contents (including both manifests).
 *
 * Exit code 0 iff both trees match exactly. Prints the first differences.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXED_DIR = join(ROOT, "fixtures", "s0", "fixed");
const GENERATED_DIR = join(ROOT, "fixtures", "s0", "generator");
const EXPECTED_SEED = 20261127;

function parseArgs() {
  const args = process.argv.slice(2);
  let seed = EXPECTED_SEED;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--seed") {
      seed = Number(args[i + 1]);
      i += 1;
    } else {
      console.error(`[fixtures:reproduce] unknown argument: ${args[i]}`);
      process.exit(2);
    }
  }
  if (!Number.isInteger(seed)) {
    console.error("[fixtures:reproduce] --seed must be an integer");
    process.exit(2);
  }
  return seed;
}

function runGenerator(args) {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: "inherit",
    shell: false,
  });
  if ((result.status ?? 1) !== 0) {
    console.error(
      `[fixtures:reproduce] generator failed: node ${args.join(" ")} (exit ${result.status ?? "?"})`,
    );
    process.exit(1);
  }
}

function listFilesRecursive(dir) {
  const out = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      try {
        if (readdirSync(full).length >= 0) {
          walk(full);
        }
      } catch {
        out.push(relative(dir, full));
      }
    }
  };
  walk(dir);
  return out.sort();
}

function compareTrees(label, expectedDir, actualDir) {
  const expected = listFilesRecursive(expectedDir);
  const actual = listFilesRecursive(actualDir);
  let differences = 0;
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  for (const file of expected) {
    if (!actualSet.has(file)) {
      console.error(`[${label}] missing in regeneration: ${file}`);
      differences += 1;
    }
  }
  for (const file of actual) {
    if (!expectedSet.has(file)) {
      console.error(`[${label}] extra in regeneration: ${file}`);
      differences += 1;
    }
  }
  for (const file of expected) {
    if (!actualSet.has(file)) {
      continue;
    }
    const a = readFileSync(join(expectedDir, file));
    const b = readFileSync(join(actualDir, file));
    if (!a.equals(b)) {
      console.error(`[${label}] bytes differ: ${file}`);
      differences += 1;
      if (differences > 10) {
        break;
      }
    }
  }
  console.log(
    `[fixtures:reproduce] ${label}: ${expected.length} files, ${differences} difference(s)`,
  );
  return differences;
}

const seed = parseArgs();
const tmp = mkdtempSync(join(tmpdir(), "s0-reproduce-"));
try {
  runGenerator([
    "scripts/generate_s0_cases.ts",
    "--fixed",
    "--out",
    join(tmp, "fixed"),
  ]);
  runGenerator([
    "scripts/generate_s0_cases.ts",
    "--generated",
    "--seed",
    String(seed),
    "--count",
    "1000",
    "--out",
    join(tmp, "generator"),
  ]);
  const diffs =
    compareTrees("fixed", FIXED_DIR, join(tmp, "fixed")) +
    compareTrees("generated", GENERATED_DIR, join(tmp, "generator"));
  if (diffs > 0) {
    console.error(
      `[fixtures:reproduce] FAILED — ${diffs} difference(s) from seed ${seed}`,
    );
    process.exit(1);
  }
  console.log(
    `[fixtures:reproduce] PASSED — committed fixtures reproduce byte-identically from seed ${seed}`,
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
