/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) wrapper (P034-T002).
 *
 * The `canonicalize` npm package (5.1.0, pinned in devDependencies) performs
 * the actual serialization: object keys sorted by UTF-16 code unit (the
 * order JCS requires), ECMAScript number formatting via JSON.stringify, and
 * JCS string escaping. This module adds the fail-closed guard the package
 * itself does not provide: values with no JSON representation (undefined,
 * functions, symbols, bigint, non-finite numbers, cycles, non-plain objects)
 * are rejected with a clear error instead of being silently dropped or
 * coerced (JSON.stringify drops undefined object members and turns them
 * into null inside arrays, which would silently change the hashed content).
 *
 * Only erasable TypeScript syntax is used (no enums, no parameter
 * properties) so Node's type stripping can load this file directly.
 */
import canonicalize from "canonicalize";

/** Maximum nesting depth accepted by the JSON-compatibility walk. */
export const MAX_CANONICALIZE_DEPTH = 500;

/**
 * Reject any value that is not a plain JSON value. Accepts null, booleans,
 * strings, finite numbers, arrays, and plain objects (prototype
 * Object.prototype or null). Rejects undefined, functions, symbols, bigint,
 * NaN/Infinity, cycles, and class instances (including Date/Map and any
 * object with a toJSON method, whose serialization would depend on code
 * rather than on the value itself).
 */
export function assertJsonValue(value: unknown): void {
  const ancestors = new Set<object>();
  check(value, 0, ancestors);
}

function check(value: unknown, depth: number, ancestors: Set<object>): void {
  if (value === null) {
    return;
  }
  switch (typeof value) {
    case "boolean":
    case "string":
      return;
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`number ${String(value)} has no JCS representation`);
      }
      return;
    case "undefined":
    case "function":
    case "symbol":
    case "bigint":
      throw new TypeError(`value of type ${typeof value} has no JSON representation`);
    case "object": {
      if (depth > MAX_CANONICALIZE_DEPTH) {
        throw new TypeError(`nesting depth exceeds ${MAX_CANONICALIZE_DEPTH}`);
      }
      if (ancestors.has(value)) {
        throw new TypeError("circular structure has no JCS representation");
      }
      if (Array.isArray(value)) {
        ancestors.add(value);
        try {
          for (const element of value) {
            check(element, depth + 1, ancestors);
          }
        } finally {
          ancestors.delete(value);
        }
        return;
      }
      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError("only plain objects have a JCS representation");
      }
      ancestors.add(value);
      try {
        for (const key of Object.keys(value)) {
          check((value as Record<string, unknown>)[key], depth + 1, ancestors);
        }
      } finally {
        ancestors.delete(value);
      }
      return;
    }
    default:
      throw new TypeError(`value of type ${typeof value} has no JSON representation`);
  }
}

/**
 * Canonicalize a JSON value per RFC 8785 JCS. Returns the canonical string
 * (no whitespace, keys sorted by UTF-16 code unit, ECMAScript numbers,
 * JCS string escaping). Throws TypeError for non-JSON input.
 */
export function canonicalizeJson(value: unknown): string {
  assertJsonValue(value);
  const out: string | undefined = canonicalize(value);
  if (out === undefined) {
    // Unreachable for validated JSON input (the package returns undefined
    // only for values JSON.stringify drops); kept as a fail-closed guard.
    throw new Error("canonicalize returned undefined for a JSON value");
  }
  return out;
}

/** Canonicalize a JSON value and return its UTF-8 bytes. */
export function canonicalizeUtf8(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalizeJson(value));
}

/** Byte length of the JCS canonical form (UTF-8) of a JSON value. */
export function canonicalByteSize(value: unknown): number {
  return canonicalizeUtf8(value).length;
}
