#!/usr/bin/env node
/**
 * Contract test for pageintegrity.trace/v1 (P034-T001 acceptance: pnpm test:contract).
 *
 * Checks:
 *   1. The schema compiles under JSON Schema Draft 2020-12 (Ajv validates it
 *      against the meta-schema on compile).
 *   2. Every fixture in fixtures/contract/valid-manifest.json validates cleanly
 *      and contains no duplicate JSON object properties (§0.6).
 *   3. Every fixture in fixtures/contract/invalid-manifest.json FAILS with the
 *      expected Ajv keyword at the expected instancePath — or fails at the
 *      expected parse stage ("parse" for malformed JSON, "duplicate-key" for
 *      duplicate object properties, which JSON.parse would silently drop).
 *   4. Field coverage: every leaf field listed in specs/TRACE_CONTRACT.md §1
 *      exists in the schema (property walk).
 *   5. specs/CONTRACT_SHA256.txt matches a fresh recomputation of every
 *      listed file, and lists exactly the schema + contract doc + manifests +
 *      all fixture files.
 *
 * Writes a log to evidence/contract/test-contract.log and exits 0 only if
 * every check passes.
 */
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_PATH = join(ROOT, "specs", "pageintegrity.trace.v1.schema.json");
const CONTRACT_DOC = join(ROOT, "specs", "TRACE_CONTRACT.md");
const HASH_FILE = join(ROOT, "specs", "CONTRACT_SHA256.txt");
const VALID_MANIFEST = join(ROOT, "fixtures", "contract", "valid-manifest.json");
const INVALID_MANIFEST = join(ROOT, "fixtures", "contract", "invalid-manifest.json");
const VALID_DIR = join(ROOT, "fixtures", "contract", "valid");
const INVALID_DIR = join(ROOT, "fixtures", "contract", "invalid");
const LOG_PATH = join(ROOT, "evidence", "contract", "test-contract.log");

const logLines = [];
function log(line = "") {
  logLines.push(line);
  console.log(line);
}

const failures = [];
function fail(message) {
  failures.push(message);
  log(`FAIL: ${message}`);
}

// ---------------------------------------------------------------------------
// Duplicate JSON object property scanner (§0.6: trace 拒绝重复属性).
// JSON.parse silently keeps the last value, so duplicates must be detected
// on the raw text before parsing.
// ---------------------------------------------------------------------------
function decodeJsonString(raw) {
  // raw includes the surrounding quotes.
  return JSON.parse(raw);
}

function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") {
      i++;
      continue;
    }
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      tokens.push({ type: ch, value: ch });
      i++;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === '"') break;
        j++;
      }
      if (j >= text.length) throw new Error("unterminated string");
      tokens.push({ type: "string", value: text.slice(i, j + 1) });
      i = j + 1;
      continue;
    }
    const rest = text.slice(i);
    const num = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(rest);
    if (num) {
      tokens.push({ type: "number", value: num[0] });
      i += num[0].length;
      continue;
    }
    if (rest.startsWith("true") || rest.startsWith("false") || rest.startsWith("null")) {
      const word = rest.startsWith("true") ? "true" : rest.startsWith("false") ? "false" : "null";
      tokens.push({ type: "literal", value: word });
      i += word.length;
      continue;
    }
    throw new Error(`unexpected character ${JSON.stringify(ch)} at offset ${i}`);
  }
  return tokens;
}

function assertNoDuplicateKeys(text) {
  const tokens = tokenize(text);
  let pos = 0;
  function peek() {
    return tokens[pos];
  }
  function next() {
    return tokens[pos++];
  }
  function parseValue(path) {
    const tok = peek();
    if (!tok) throw new Error("unexpected end of input");
    if (tok.type === "{") return parseObject(path);
    if (tok.type === "[") return parseArray(path);
    next();
  }
  function parseObject(path) {
    next(); // {
    const keys = new Set();
    if (peek()?.type === "}") {
      next();
      return;
    }
    for (;;) {
      const keyTok = next();
      if (!keyTok || keyTok.type !== "string") {
        throw new Error(`expected object key at ${path || "/"}`);
      }
      const key = decodeJsonString(keyTok.value);
      if (keys.has(key)) {
        throw new Error(`duplicate key "${key}" at ${path || "/"}`);
      }
      keys.add(key);
      const colon = next();
      if (!colon || colon.type !== ":") throw new Error(`expected ':' after key at ${path || "/"}`);
      parseValue(path ? `${path}/${key}` : `/${key}`);
      const sep = next();
      if (sep?.type === "}") return;
      if (!sep || sep.type !== ",") throw new Error(`expected ',' or '}' at ${path || "/"}`);
    }
  }
  function parseArray(path) {
    next(); // [
    let index = 0;
    if (peek()?.type === "]") {
      next();
      return;
    }
    for (;;) {
      parseValue(`${path}/${index}`);
      index++;
      const sep = next();
      if (sep?.type === "]") return;
      if (!sep || sep.type !== ",") throw new Error(`expected ',' or ']' at ${path || "/"}`);
    }
  }
  parseValue("");
  if (pos !== tokens.length) throw new Error("trailing tokens after top-level value");
}

// ---------------------------------------------------------------------------
// Schema field-path walk (for coverage check against TRACE_CONTRACT.md §1).
// ---------------------------------------------------------------------------
function deref(root, node) {
  // Follow local $ref pointers (#/...) with cycle protection.
  const seen = new Set();
  let current = node;
  while (
    current &&
    typeof current === "object" &&
    typeof current.$ref === "string" &&
    current.$ref.startsWith("#/")
  ) {
    if (seen.has(current.$ref)) break;
    seen.add(current.$ref);
    const parts = current.$ref
      .slice(2)
      .split("/")
      .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
    let target = root;
    for (const part of parts) target = target?.[part];
    if (!target) return undefined;
    current = target;
  }
  return current;
}

function schemaHasPath(schema, path) {
  const segments = path.split(".");
  let node = schema;
  for (const segment of segments) {
    node = deref(schema, node);
    if (!node) return false;
    if (segment.endsWith("[]")) {
      const name = segment.slice(0, -2);
      let arr = node.properties?.[name];
      if (!arr) return false;
      arr = deref(schema, arr);
      if (!arr) return false;
      node = arr.items ?? arr.prefixItems?.[0];
      if (!node) return false;
    } else {
      let next = node.properties?.[segment];
      if (!next) {
        // Look inside anyOf/oneOf/allOf branches (e.g. nullable cursor unions
        // where the real properties live behind a $ref).
        const branches = [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])];
        for (const branch of branches) {
          const b = deref(schema, branch);
          if (b?.properties?.[segment]) {
            next = b.properties[segment];
            break;
          }
        }
      }
      if (!next) return false;
      node = next;
    }
  }
  return true;
}

function contractFieldPaths() {
  const doc = readFileSync(CONTRACT_DOC, "utf8");
  const section = doc.split("## 1.")[1]?.split("## 2.")[0] ?? "";
  const paths = [];
  for (const line of section.split("\n")) {
    const match = /^\|\s*`([^`]+)`\s*\|/.exec(line);
    if (match) paths.push(match[1]);
  }
  return paths;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------
function main() {
  const startedAt = new Date().toISOString();
  log(`P034-T001 contract test — ${startedAt}`);
  log(`node ${process.version}`);
  log("");

  // 1. Compile the schema (Ajv validates it against the 2020-12 meta-schema).
  let validate;
  let schema;
  try {
    schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
    // strictTuples is OFF on purpose: Ajv's strictTuples demands a prefixItems
    // tuple fully bound the array (minItems == maxItems == tuple length, or
    // items:false). `pages` is a legitimate PARTIAL tuple — it constrains only
    // index 0 (first page) on a 1..1000 array with an open tail — which the
    // JSON Schema spec allows. Disabling this one Ajv style lint (all other
    // strict checks stay on) keeps the schema textbook-valid Draft 2020-12.
    // The first-page rule itself is still exercised by fixtures
    // invalid-first-page-index.json / invalid-first-page-cursor.json.
    const ajv = new Ajv2020({ strict: true, strictTuples: false, allErrors: true });
    addFormats(ajv);
    validate = ajv.compile(schema);
    log("schema: compiled OK (Draft 2020-12, strict mode, ajv-formats)");
  } catch (error) {
    fail(`schema failed to compile: ${error.message}`);
    finish();
    return;
  }

  // 2. Valid fixtures must pass with zero errors and no duplicate keys.
  const validManifest = JSON.parse(readFileSync(VALID_MANIFEST, "utf8"));
  let validCount = 0;
  for (const entry of validManifest.files) {
    const file = join(VALID_DIR, entry.file);
    const raw = readFileSync(file, "utf8");
    try {
      assertNoDuplicateKeys(raw);
    } catch (error) {
      fail(`valid/${entry.file}: ${error.message}`);
      continue;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      fail(`valid/${entry.file}: JSON.parse failed: ${error.message}`);
      continue;
    }
    const ok = validate(data);
    if (!ok) {
      fail(
        `valid/${entry.file}: schema errors: ${JSON.stringify(validate.errors, null, 2)}`,
      );
      continue;
    }
    validCount++;
    log(`valid/${entry.file}: PASS`);
  }
  if (validCount !== validManifest.files.length) {
    fail(`valid fixtures: ${validCount}/${validManifest.files.length} passed`);
  } else {
    log(`valid fixtures: ${validCount}/${validManifest.files.length} passed`);
  }
  log("");

  // 3. Invalid fixtures must fail with the expected keyword/path (or stage).
  const invalidManifest = JSON.parse(readFileSync(INVALID_MANIFEST, "utf8"));
  let invalidCount = 0;
  for (const entry of invalidManifest.files) {
    const file = join(INVALID_DIR, entry.file);
    const raw = readFileSync(file, "utf8");
    let stage = null;
    let data = null;
    let parseError = null;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      parseError = error;
      stage = "parse";
    }
    if (stage === null) {
      try {
        assertNoDuplicateKeys(raw);
      } catch (error) {
        if (/duplicate key/.test(error.message)) {
          stage = "duplicate-key";
        } else {
          fail(`invalid/${entry.file}: duplicate-key scanner error: ${error.message}`);
          continue;
        }
      }
    }
    if (entry.keyword === "parse" || entry.keyword === "duplicate-key") {
      if (stage === entry.keyword) {
        invalidCount++;
        log(`invalid/${entry.file}: PASS (rejected at ${stage} stage: ${entry.reason})`);
      } else {
        fail(
          `invalid/${entry.file}: expected ${entry.keyword} rejection, got ` +
            (stage ? `${stage} stage` : "schema validation"),
        );
      }
      continue;
    }
    if (stage !== null) {
      fail(`invalid/${entry.file}: expected schema failure, got ${stage} stage (${parseError?.message ?? ""})`);
      continue;
    }
    const ok = validate(data);
    if (ok) {
      fail(`invalid/${entry.file}: unexpectedly VALID (${entry.reason})`);
      continue;
    }
    const match = (validate.errors ?? []).some((error) => {
      if (error.keyword !== entry.keyword) return false;
      if (error.instancePath !== entry.path) return false;
      if (entry.missingProperty && error.params?.missingProperty !== entry.missingProperty) {
        return false;
      }
      if (
        entry.additionalProperty &&
        error.params?.additionalProperty !== entry.additionalProperty
      ) {
        return false;
      }
      return true;
    });
    if (match) {
      invalidCount++;
      log(`invalid/${entry.file}: PASS (${entry.keyword} at ${entry.path || "/"}: ${entry.reason})`);
    } else {
      fail(
        `invalid/${entry.file}: no ${entry.keyword} error at ${entry.path || "/"}; ` +
          `got: ${JSON.stringify(validate.errors)}`,
      );
    }
  }
  if (invalidCount !== invalidManifest.files.length) {
    fail(`invalid fixtures: ${invalidCount}/${invalidManifest.files.length} rejected as expected`);
  } else {
    log(`invalid fixtures: ${invalidCount}/${invalidManifest.files.length} rejected as expected`);
  }
  log("");

  // 4. Field coverage: every TRACE_CONTRACT.md §1 field exists in the schema.
  const paths = contractFieldPaths();
  log(`contract field table: ${paths.length} leaf fields`);
  const missing = paths.filter((path) => !schemaHasPath(schema, path));
  if (missing.length > 0) {
    fail(`fields missing from schema: ${missing.join(", ")}`);
  } else {
    log("field coverage: all listed fields exist in the schema");
  }
  const contractId = "PI-TRACE-V1-FROZEN-2026-11-27";
  if (!JSON.stringify(schema).includes(contractId)) {
    fail(`schema does not mention contract ID ${contractId}`);
  } else {
    log(`contract ID ${contractId} present in schema`);
  }
  log("");

  // 5. CONTRACT_SHA256.txt matches a fresh recomputation.
  const hashLines = readFileSync(HASH_FILE, "utf8")
    .split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const [hash, rel] = line.split(/  +/);
      return { hash, rel };
    });
  let hashOk = 0;
  for (const { hash, rel } of hashLines) {
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) {
      fail(`CONTRACT_SHA256.txt lists missing file: ${rel}`);
      continue;
    }
    if (sha256File(abs) !== hash) {
      fail(`hash mismatch: ${rel}`);
      continue;
    }
    hashOk++;
  }
  const expectedFiles = new Set([
    relative(ROOT, SCHEMA_PATH),
    relative(ROOT, CONTRACT_DOC),
    relative(ROOT, VALID_MANIFEST),
    relative(ROOT, INVALID_MANIFEST),
    ...readdirSync(VALID_DIR).map((f) => join("fixtures", "contract", "valid", f)),
    ...readdirSync(INVALID_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => join("fixtures", "contract", "invalid", f)),
  ]);
  const listedFiles = new Set(hashLines.map((entry) => entry.rel));
  for (const rel of expectedFiles) {
    if (!listedFiles.has(rel)) fail(`CONTRACT_SHA256.txt omits file: ${rel}`);
  }
  for (const rel of listedFiles) {
    if (!expectedFiles.has(rel)) fail(`CONTRACT_SHA256.txt lists unexpected file: ${rel}`);
  }
  log(`hash check: ${hashOk}/${hashLines.length} listed files match recomputation`);
  log("");

  finish();
}

function finish() {
  mkdirSync(dirname(LOG_PATH), { recursive: true });
  if (failures.length === 0) {
    log("RESULT: PASS");
  } else {
    log(`RESULT: FAIL (${failures.length} failure(s))`);
    for (const message of failures) log(`  - ${message}`);
  }
  writeFileSync(LOG_PATH, `${logLines.join("\n")}\n`, "utf8");
  if (failures.length > 0) process.exit(1);
}

main();
