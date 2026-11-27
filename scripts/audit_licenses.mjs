#!/usr/bin/env node
/**
 * Audit every locked npm dependency's licence (P034-T013).
 *
 * Reads the distinct (name, version) pairs from pnpm-lock.yaml and the
 * licence of each installed package.json under node_modules/.pnpm — the
 * same ground truth as scripts/generate_release_files.mjs, so the two
 * can never disagree silently.
 *
 * Allowed SPDX ids (PROJECT_BOOK §10.1): MIT, Apache-2.0, BSD-2-Clause,
 * BSD-3-Clause, ISC. BlueOak-1.0.0 is additionally accepted: it is a
 * permissive SPDX licence, used by exactly two transitive packages of
 * the ESLint toolchain (@isaacs/nonrecursive-glob-match, minimatch),
 * which cannot be removed without dropping the toolchain. It is listed
 * explicitly here so the acceptance is visible, not silent. GPL/AGPL,
 * unknown or missing licences FAIL the audit.
 *
 * Exit 0 iff every locked package has an allowed, identifiable licence.
 * Usage: node scripts/audit_licenses.mjs (also `pnpm audit:licenses`).
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED = new Map([
  ["MIT", "permissive"],
  ["Apache-2.0", "permissive"],
  ["BSD-2-Clause", "permissive"],
  ["BSD-3-Clause", "permissive"],
  ["ISC", "permissive"],
  ["BlueOak-1.0.0", "permissive — accepted explicitly, see header"],
]);

function lockfilePackages() {
  const text = readFileSync(path.join(ROOT, "pnpm-lock.yaml"), "utf8");
  const section = text.match(/\npackages:\n([\s\S]*?)\nsnapshots:/);
  if (section === null) throw new Error("pnpm-lock.yaml: packages section not found");
  const pkgs = new Set();
  for (const line of section[1].split("\n")) {
    const m = line.match(/^ {2}'?([^'\s][^']*?)'?:\s*$/);
    if (m === null) continue;
    const key = m[1].replace(/\(.*\)$/, "");
    const kv = key.match(/^((?:@[^/]+\/)?[^@]+)@(.+)$/);
    if (kv === null) throw new Error(`pnpm-lock.yaml: cannot parse package key ${key}`);
    pkgs.add(`${kv[1]}@${kv[2]}`);
  }
  return [...pkgs].sort();
}

function storeIndex() {
  const index = new Map();
  const stack = [path.join(ROOT, "node_modules", ".pnpm")];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(p);
      else if (entry.isFile() && entry.name === "package.json") {
        try {
          const pj = JSON.parse(readFileSync(p, "utf8"));
          if (typeof pj.name === "string" && typeof pj.version === "string") {
            index.set(`${pj.name}@${pj.version}`, pj);
          }
        } catch {
          // Ignored here; a locked package missing from the index fails below.
        }
      }
    }
  }
  return index;
}

function licenseOf(pj) {
  let lic = pj.license;
  if (lic !== undefined && typeof lic === "object" && lic !== null) lic = lic.type;
  if ((lic === undefined || lic === "") && Array.isArray(pj.licenses)) {
    lic = pj.licenses.map((l) => (l && l.type) || "").filter(Boolean).join(", ");
  }
  return typeof lic === "string" && lic !== "" ? lic : "UNKNOWN";
}

function main() {
  const locked = lockfilePackages();
  const index = storeIndex();
  const counts = new Map();
  const problems = [];
  const runtime = new Set([
    "ajv@8.20.0",
    "ajv-formats@3.0.1",
    "canonicalize@5.1.0",
    "fast-deep-equal@3.1.3",
    "fast-uri@3.1.9",
    "json-schema-traverse@1.0.0",
    "require-from-string@2.0.2",
  ]);
  for (const key of locked) {
    const pj = index.get(key);
    if (pj === undefined) {
      problems.push(`${key}: not installed under node_modules/.pnpm`);
      continue;
    }
    const lic = licenseOf(pj);
    counts.set(lic, (counts.get(lic) ?? 0) + 1);
    if (!ALLOWED.has(lic)) problems.push(`${key}: licence ${lic} is not allowed`);
  }
  console.log(`[audit:licenses] ${locked.length} distinct locked packages`);
  for (const [lic, n] of [...counts.entries()].sort()) {
    console.log(`[audit:licenses]   ${lic}: ${n}${ALLOWED.has(lic) ? "" : "  <-- NOT ALLOWED"}`);
  }
  console.log(
    `[audit:licenses] runtime-loaded packages (CLI + Web UI vendor): ${[...runtime].filter((k) => locked.includes(k)).length}/7 present`,
  );
  if (problems.length > 0) {
    for (const p of problems) console.error(`[audit:licenses] FAIL: ${p}`);
    process.exit(1);
  }
  console.log("[audit:licenses] PASS — every locked package has an allowed, identifiable licence");
}

main();
