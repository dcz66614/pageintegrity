#!/usr/bin/env node
/**
 * Verify the T013 release bundle (P034-T013, IMPLEMENTATION_PLAN §5).
 *
 * Checks, all against the files on disk (no network):
 *  1. Required release documents exist: README.md, USER_GUIDE.md,
 *     HOW_TO_REPRODUCE.md, SECURITY.md, LICENSE, release/SBOM.spdx.json,
 *     release/SOURCE_MANIFEST.csv, release/SHA256SUMS.txt.
 *  2. LICENSE is the MIT licence text.
 *  3. SBOM parses as SPDX 2.3; its dependency package count equals the
 *     distinct locked-package count in pnpm-lock.yaml; no package has
 *     a NOASSERTION/UNKNOWN licence.
 *  4. SOURCE_MANIFEST.csv lists exactly the git-tracked files except
 *     itself and SHA256SUMS.txt, and every listed file exists on disk
 *     with the recorded size and SHA-256.
 *  5. SHA256SUMS.txt covers exactly the manifest's file set and every
 *     entry recomputes correctly (the `sha256sum -c` equivalent).
 *  6. The frozen trace schema hash in specs/CONTRACT_SHA256.txt matches
 *     the schema file on disk (the release bundle must describe the
 *     frozen contract version, not a stale copy).
 *  7. Secret scan: no high-confidence secret format in any tracked
 *     text file — PEM private-key headers, AWS access-key ids
 *     (AKIA…), GitHub tokens (ghp_/gho_…), Stripe-style live keys
 *     (sk-live-/sk-proj-…), Slack tokens (xox[baprs]-…). (The scan is
 *     deliberately narrow: words like "password" appear legitimately in
 *     validator tests and are not secrets.)
 *
 * Exit 0 iff every check passes. Usage: node scripts/verify_release.mjs
 * (also `pnpm verify:release`). Regenerate the release files first with
 * `pnpm release:generate` after any tree change.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
function check(ok, message) {
  console.log(`[verify:release] ${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
}
function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
function lockfilePackageCount() {
  const text = readFileSync(path.join(ROOT, "pnpm-lock.yaml"), "utf8");
  const section = text.match(/\npackages:\n([\s\S]*?)\nsnapshots:/);
  if (section === null) throw new Error("pnpm-lock.yaml: packages section not found");
  const pkgs = new Set();
  for (const line of section[1].split("\n")) {
    const m = line.match(/^ {2}'?([^'\s][^']*?)'?:\s*$/);
    if (m === null) continue;
    pkgs.add(m[1].replace(/\(.*\)$/, ""));
  }
  return pkgs.size;
}
function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

function main() {
  // 1. Required documents.
  const required = [
    "README.md",
    "USER_GUIDE.md",
    "HOW_TO_REPRODUCE.md",
    "SECURITY.md",
    "LICENSE",
    "release/SBOM.spdx.json",
    "release/SOURCE_MANIFEST.csv",
    "release/SHA256SUMS.txt",
  ];
  for (const f of required) check(existsSync(path.join(ROOT, f)), `required file present: ${f}`);

  // 2. MIT licence text.
  let licenseOk;
  try {
    const lic = readFileSync(path.join(ROOT, "LICENSE"), "utf8");
    licenseOk =
      lic.includes("MIT License") &&
      lic.includes("Permission is hereby granted, free of charge") &&
      lic.includes("The above copyright notice and this permission notice shall be included");
  } catch {
    licenseOk = false;
  }
  check(licenseOk, "LICENSE is the MIT licence text");

  // 3. SBOM consistency with the lockfile.
  let sbomOk = false;
  let sbomCount = 0;
  try {
    const sbom = JSON.parse(readFileSync(path.join(ROOT, "release", "SBOM.spdx.json"), "utf8"));
    const pkgs = Array.isArray(sbom.packages) ? sbom.packages : [];
    const deps = pkgs.filter((p) => p.name !== "pageintegrity");
    sbomCount = deps.length;
    const bad = deps.filter((p) => !p.licenseConcluded || p.licenseConcluded === "NOASSERTION" || p.licenseConcluded === "UNKNOWN");
    sbomOk =
      sbom.spdxVersion === "SPDX-2.3" &&
      deps.length === lockfilePackageCount() &&
      bad.length === 0 &&
      pkgs.some((p) => p.name === "pageintegrity" && p.licenseConcluded === "MIT");
    if (bad.length > 0) failures.push(`SBOM packages without a licence: ${bad.map((p) => p.name).join(", ")}`);
  } catch (e) {
    failures.push(`SBOM unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }
  check(sbomOk, `SBOM is SPDX 2.3 with ${sbomCount} dependency packages matching pnpm-lock.yaml`);

  // 4. Manifest vs the tracked tree.
  const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .sort();
  const expectedManifest = tracked.filter(
    (f) => f !== "release/SOURCE_MANIFEST.csv" && f !== "release/SHA256SUMS.txt",
  );
  let manifestRows = [];
  let manifestOk = false;
  try {
    const lines = readFileSync(path.join(ROOT, "release", "SOURCE_MANIFEST.csv"), "utf8").trimEnd().split("\n");
    const header = parseCsvLine(lines[0]);
    manifestRows = lines.slice(1).map((l) => {
      const [p, size, sha] = parseCsvLine(l);
      return { path: p, size, sha };
    });
    const listed = manifestRows.map((r) => r.path).sort();
    const sameSet = JSON.stringify(listed) === JSON.stringify(expectedManifest);
    let allMatch = sameSet;
    for (const r of manifestRows) {
      const full = path.join(ROOT, r.path);
      if (!existsSync(full)) {
        allMatch = false;
        break;
      }
      const bytes = readFileSync(full);
      if (String(bytes.length) !== r.size || sha256Hex(bytes) !== r.sha) {
        allMatch = false;
        break;
      }
    }
    manifestOk = header.join(",") === "path,size_bytes,sha256" && allMatch;
  } catch (e) {
    failures.push(`manifest unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }
  check(manifestOk, `SOURCE_MANIFEST.csv covers exactly the ${expectedManifest.length} tracked files with matching size+SHA-256`);

  // 5. SHA256SUMS.txt: same set as the manifest, every entry recomputes.
  let sumsOk = false;
  try {
    const lines = readFileSync(path.join(ROOT, "release", "SHA256SUMS.txt"), "utf8").trimEnd().split("\n");
    const entries = lines.map((l) => {
      const m = l.match(/^([0-9a-f]{64}) {2}(.+)$/);
      return m === null ? null : { sha: m[1], path: m[2] };
    });
    const manifestPaths = new Set(manifestRows.map((r) => r.path));
    const sumsPaths = new Set(entries.filter(Boolean).map((e) => e.path));
    let allMatch = entries.every((e) => e !== null) && manifestPaths.size === sumsPaths.size && [...manifestPaths].every((p) => sumsPaths.has(p));
    for (const e of entries) {
      if (e === null) {
        allMatch = false;
        break;
      }
      if (sha256Hex(readFileSync(path.join(ROOT, e.path))) !== e.sha) {
        allMatch = false;
        break;
      }
    }
    sumsOk = allMatch;
  } catch (e) {
    failures.push(`SHA256SUMS unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }
  check(sumsOk, "SHA256SUMS.txt covers the manifest file set and every hash recomputes");

  // 6. Frozen trace schema hash.
  let schemaOk;
  try {
    const contractSha = readFileSync(path.join(ROOT, "specs", "CONTRACT_SHA256.txt"), "utf8");
    const line = contractSha.split("\n").find((l) => l.trim().endsWith("specs/pageintegrity.trace.v1.schema.json"));
    const expected = line === undefined ? "" : line.split(/\s+/)[0];
    const actual = sha256Hex(readFileSync(path.join(ROOT, "specs", "pageintegrity.trace.v1.schema.json")));
    schemaOk = expected !== "" && expected === actual;
  } catch {
    schemaOk = false;
  }
  check(schemaOk, "frozen trace schema hash in CONTRACT_SHA256.txt matches specs/pageintegrity.trace.v1.schema.json");

  // 7. Secret scan over tracked text files.
  const secretPatterns = [
    /BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY/,
    /AKIA[0-9A-Z]{16}/,
    /\bghp_[A-Za-z0-9]{20,}/,
    /\bgho_[A-Za-z0-9]{20,}/,
    /\bsk-(live|proj)-[A-Za-z0-9]{10,}/,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  ];
  const hits = [];
  for (const f of tracked) {
    if (/\.(png|docx|zip)$/.test(f)) continue;
    let text;
    try {
      text = readFileSync(path.join(ROOT, f), "utf8");
    } catch {
      continue;
    }
    for (const re of secretPatterns) {
      if (re.test(text)) hits.push(`${f}: ${re}`);
    }
  }
  check(hits.length === 0, `secret scan over ${tracked.length} tracked files: ${hits.length} hits`);
  for (const h of hits) failures.push(`secret scan hit: ${h}`);

  if (failures.length > 0) {
    console.error(`[verify:release] FAIL — ${failures.length} check(s) failed`);
    process.exit(1);
  }
  console.log("[verify:release] PASS — release bundle is complete and consistent");
}

main();
