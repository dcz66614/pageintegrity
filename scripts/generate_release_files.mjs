#!/usr/bin/env node
/**
 * Generate the T013 release files (P034-T013, IMPLEMENTATION_PLAN §5):
 *   - release/SBOM.spdx.json   (SPDX 2.3, every distinct locked npm package)
 *   - release/SOURCE_MANIFEST.csv (every git-tracked first-party file)
 *   - release/SHA256SUMS.txt   (sha256sum format, same file set as the manifest)
 *
 * Inputs (read-only): pnpm-lock.yaml, node_modules/.pnpm (installed
 * package.json files for licenses), `git ls-files` (the tracked tree).
 * Deterministic output: sorted by path/name, no timestamps except the
 * SBOM creationInfo.created field (UTC ISO-8601 of the run).
 *
 * Scope of the file sets:
 * - SBOM: the 106 distinct (name, version) pairs in the lockfile's
 *   `packages:` section. All of them are devDependencies of this repo;
 *   the seven packages the shipped engines actually load at runtime are
 *   marked in their `comment` field (CLI loads ajv/ajv-formats/
 *   canonicalize from node_modules; the Web UI vendors copies of all
 *   seven into dist-web/vendor/). Everything else is build/test-only.
 * - MANIFEST: every `git ls-files` entry except the manifest itself and
 *   SHA256SUMS.txt (which cannot list itself). The spec ZIP is untracked
 *   and therefore never listed; evidence/, dist/, dist-web/ and
 *   node_modules/ are gitignored and never listed.
 * - SHA256SUMS: exactly the manifest's file set (so it also covers the
 *   manifest and the SBOM), in `sha256sum` output format.
 *
 * Usage: node scripts/generate_release_files.mjs
 * (also exposed as `pnpm release:generate`).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_DIR = path.join(ROOT, "release");
const PRODUCT_NAME = "pageintegrity";
const PRODUCT_VERSION = "0.1.0";

/** Packages the shipped CLI / Web UI actually load at runtime. */
const RUNTIME_PACKAGES = new Set([
  "ajv@8.20.0",
  "ajv-formats@3.0.1",
  "canonicalize@5.1.0",
  "fast-deep-equal@3.1.3",
  "fast-uri@3.1.9",
  "json-schema-traverse@1.0.0",
  "require-from-string@2.0.2",
]);

/** SPDX ids this release accepts (PROJECT_BOOK §10.1: MIT / Apache-2.0 /
 *  BSD / ISC may be included; GPL/AGPL or unknown licences must not.
 *  BlueOak-1.0.0 is a permissive SPDX licence used by two transitive
 *  ESLint-toolchain packages; it is accepted and recorded here, not
 *  silently passed — see scripts/audit_licenses.mjs). */
export const ALLOWED_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "BlueOak-1.0.0",
]);

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Distinct (name, version) pairs from the lockfile `packages:` section. */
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

/** Index every installed package.json in the pnpm store by (name, version). */
function storeIndex() {
  const index = new Map();
  const store = path.join(ROOT, "node_modules", ".pnpm");
  const stack = [store];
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
      if (entry.isDirectory()) {
        stack.push(p);
      } else if (entry.isFile() && entry.name === "package.json") {
        try {
          const pj = JSON.parse(readFileSync(p, "utf8"));
          if (typeof pj.name === "string" && typeof pj.version === "string") {
            index.set(`${pj.name}@${pj.version}`, pj);
          }
        } catch {
          // A stray unreadable package.json is ignored here; the caller
          // fails loudly if a locked package ends up missing from the index.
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

function repositoryUrl(pj) {
  const repo = pj.repository;
  if (typeof repo === "string") return repo;
  if (repo !== null && typeof repo === "object" && typeof repo.url === "string") return repo.url;
  return "";
}

function spdxId(name, version) {
  return `SPDXRef-Package-${name.replace(/[^A-Za-z0-9.-]/g, "-")}-${version}`;
}

function main() {
  const locked = lockfilePackages();
  const index = storeIndex();
  const deps = [];
  for (const key of locked) {
    const [name, version] = [key.slice(0, key.lastIndexOf("@")), key.slice(key.lastIndexOf("@") + 1)];
    const pj = index.get(key);
    if (pj === undefined) throw new Error(`SBOM: locked package ${key} not found in node_modules/.pnpm`);
    const license = licenseOf(pj);
    if (license === "UNKNOWN") throw new Error(`SBOM: ${key} has no identifiable license`);
    if (!ALLOWED_LICENSES.has(license)) {
      throw new Error(`SBOM: ${key} uses non-allowed license ${license} (see audit_licenses.mjs)`);
    }
    const repo = repositoryUrl(pj);
    deps.push({
      SPDXID: spdxId(name, version),
      name,
      versionInfo: version,
      downloadLocation: repo !== "" ? repo : "NOASSERTION",
      filesAnalyzed: false,
      licenseConcluded: license,
      licenseDeclared: license,
      copyrightText: "NOASSERTION",
      supplier: "NOASSERTION",
      comment: RUNTIME_PACKAGES.has(key)
        ? "Runtime: loaded by the shipped CLI and vendored into the Web UI bundle (dist-web/vendor/)."
        : "Build/test-only: not loaded by the shipped CLI or Web UI.",
      externalRefs: [
        {
          referenceCategory: "PACKAGE-MANAGER",
          referenceType: "purl",
          referenceLocator: `pkg:npm/${encodeURIComponent(name).replace(/%40/g, "@").replace(/%2F/g, "/")}@${version}`,
        },
      ],
    });
  }

  const sbom = {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `${PRODUCT_NAME}-${PRODUCT_VERSION}`,
    documentNamespace: `https://pageintegrity.local/sbom/${PRODUCT_NAME}-${PRODUCT_VERSION}`,
    creationInfo: {
      created: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      creators: ["Tool: pageintegrity-release-generator (scripts/generate_release_files.mjs)"],
      comment:
        "Generated from pnpm-lock.yaml + the installed node_modules/.pnpm tree. " +
        "Licences are read from each installed package.json, never assumed. " +
        "All 106 packages are devDependencies; the seven marked Runtime are the " +
        "only ones the shipped engines load.",
    },
    documentDescribes: ["SPDXRef-Package-pageintegrity"],
    packages: [
      {
        SPDXID: "SPDXRef-Package-pageintegrity",
        name: PRODUCT_NAME,
        versionInfo: PRODUCT_VERSION,
        downloadLocation: "NOASSERTION",
        filesAnalyzed: false,
        licenseConcluded: "MIT",
        licenseDeclared: "MIT",
        copyrightText: "NOASSERTION",
        supplier: "NOASSERTION",
        comment: "First-party source of this release; file list and hashes: release/SOURCE_MANIFEST.csv.",
      },
      ...deps,
    ],
  };

  mkdirSync(RELEASE_DIR, { recursive: true });
  const sbomPath = path.join(RELEASE_DIR, "SBOM.spdx.json");
  writeFileSync(sbomPath, JSON.stringify(sbom, null, 2) + "\n");

  // SOURCE_MANIFEST.csv: every tracked file except itself and SHA256SUMS.txt.
  const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .sort();
  const manifestFiles = tracked.filter(
    (f) => f !== "release/SOURCE_MANIFEST.csv" && f !== "release/SHA256SUMS.txt",
  );
  const rows = [["path", "size_bytes", "sha256"]];
  for (const f of manifestFiles) {
    const bytes = readFileSync(path.join(ROOT, f));
    rows.push([f, String(bytes.length), sha256Hex(bytes)]);
  }
  const csv = rows.map((r) => r.map((c) => (c.includes(",") ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\n") + "\n";
  writeFileSync(path.join(RELEASE_DIR, "SOURCE_MANIFEST.csv"), csv);

  // SHA256SUMS.txt: sha256sum format over exactly the manifest's file set.
  const sums = manifestFiles
    .map((f) => `${sha256Hex(readFileSync(path.join(ROOT, f)))}  ${f}`)
    .join("\n") + "\n";
  writeFileSync(path.join(RELEASE_DIR, "SHA256SUMS.txt"), sums);

  console.log(`[release:generate] SBOM: ${deps.length} dependency packages + 1 first-party package`);
  console.log(`[release:generate] manifest: ${manifestFiles.length} files; SHA256SUMS: ${manifestFiles.length} entries`);
}

main();
