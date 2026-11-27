/**
 * Strict JSON parser for trace input (P034-T002, PROJECT_BOOK §0.6).
 *
 * JSON.parse is not enough for the contract: it silently keeps the last
 * value of duplicate object properties, accepts arbitrarily deep nesting
 * (up to the engine's stack), and accepts numbers that overflow to
 * Infinity. This parser rejects, with a JSON Pointer path for each
 * failure:
 * - malformed JSON (bad syntax, trailing content, bad escapes, lone
 *   surrogates, non-finite numbers, a leading BOM);
 * - duplicate object properties (§0.6: trace 拒绝重复 JSON object
 *   property);
 * - nesting deeper than MAX_JSON_DEPTH (§0.6: 拒绝超深嵌套);
 * - a single string value larger than MAX_STRING_BYTES in UTF-8
 *   (§0.6: 拒绝超限字段; the 1 MiB bound matches the §0.6 single-record
 *   limit scale and is recorded as a T002 decision in VALIDATOR_NOTES.md).
 *
 * The parser produces plain JSON values only (null, boolean, string,
 * finite number, array, plain object). Numbers become IEEE-754 doubles,
 * exactly as JSON.parse produces them, so downstream JCS hashing agrees
 * with the ECMAScript number formatting the contract requires.
 */

/** Maximum JSON nesting depth (containers). Deeper input is rejected. */
export const MAX_JSON_DEPTH = 100;

/** Maximum UTF-8 byte length of a single string value. */
export const MAX_STRING_BYTES = 1024 * 1024;

/** Structured parse failure. `code` is stable for validator findings. */
export interface JsonParseError {
  code:
    | "PARSE_ERROR"
    | "DUPLICATE_PROPERTY"
    | "MAX_DEPTH_EXCEEDED"
    | "FIELD_TOO_LARGE";
  /** Human-readable message (English, stable wording). */
  message: string;
  /** Byte offset in the input where the failure was detected. */
  offset: number;
  /** JSON Pointer (RFC 6901) of the value being parsed, "" for the root. */
  path: string;
}

export type JsonParseResult =
  | { ok: true; value: unknown }
  | { ok: false; error: JsonParseError };

/** Result of parsing one JSON string value (value is always a string). */
type StringParseResult =
  | { ok: true; value: string }
  | { ok: false; error: JsonParseError };

const HEX_DIGITS = "0123456789abcdefABCDEF";

/** Escape one path segment for a JSON Pointer (RFC 6901). */
function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function joinPointer(base: string, segment: string): string {
  return `${base}/${escapePointerSegment(segment)}`;
}

class Parser {
  private readonly text: string;
  private index = 0;
  private readonly encoder = new TextEncoder();

  constructor(text: string) {
    this.text = text;
  }

  parse(): JsonParseResult {
    if (this.text.charCodeAt(0) === 0xfeff) {
      return this.fail("PARSE_ERROR", "input starts with a byte order mark", 0, "");
    }
    this.skipWhitespace();
    const result = this.parseValue(0, "");
    if (!result.ok) {
      return result;
    }
    this.skipWhitespace();
    if (this.index < this.text.length) {
      return this.fail(
        "PARSE_ERROR",
        `trailing content after top-level value at offset ${this.index}`,
        this.index,
        "",
      );
    }
    return { ok: true, value: result.value };
  }

  private fail(
    code: JsonParseError["code"],
    message: string,
    offset: number,
    path: string,
  ): { ok: false; error: JsonParseError } {
    return { ok: false, error: { code, message, offset, path } };
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length) {
      const ch = this.text[this.index];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        this.index++;
      } else {
        break;
      }
    }
  }

  private parseValue(
    depth: number,
    path: string,
  ): JsonParseResult {
    if (this.index >= this.text.length) {
      return this.fail("PARSE_ERROR", "unexpected end of input", this.index, path);
    }
    const ch = this.text[this.index];
    if (ch === "{") {
      return this.parseObject(depth, path);
    }
    if (ch === "[") {
      return this.parseArray(depth, path);
    }
    if (ch === '"') {
      const str = this.parseString(path);
      if (!str.ok) {
        return str;
      }
      return { ok: true, value: str.value };
    }
    if (ch === "t") {
      return this.parseLiteral("true", true, path);
    }
    if (ch === "f") {
      return this.parseLiteral("false", false, path);
    }
    if (ch === "n") {
      return this.parseLiteral("null", null, path);
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      return this.parseNumber(path);
    }
    return this.fail(
      "PARSE_ERROR",
      `unexpected character ${JSON.stringify(ch)} at offset ${this.index}`,
      this.index,
      path,
    );
  }

  private parseLiteral(
    word: string,
    value: boolean | null,
    path: string,
  ): JsonParseResult {
    if (this.text.startsWith(word, this.index)) {
      this.index += word.length;
      return { ok: true, value };
    }
    return this.fail(
      "PARSE_ERROR",
      `invalid literal at offset ${this.index}`,
      this.index,
      path,
    );
  }

  private parseObject(depth: number, path: string): JsonParseResult {
    if (depth >= MAX_JSON_DEPTH) {
      return this.fail(
        "MAX_DEPTH_EXCEEDED",
        `nesting depth exceeds ${MAX_JSON_DEPTH}`,
        this.index,
        path,
      );
    }
    // Consume '{'.
    this.index++;
    const obj: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.skipWhitespace();
    if (this.text[this.index] === "}") {
      this.index++;
      return { ok: true, value: obj };
    }
    for (;;) {
      this.skipWhitespace();
      if (this.text[this.index] !== '"') {
        return this.fail(
          "PARSE_ERROR",
          `expected object key at offset ${this.index}`,
          this.index,
          path,
        );
      }
      const keyStart = this.index;
      const key = this.parseString(path);
      if (!key.ok) {
        return key;
      }
      if (seen.has(key.value)) {
        return this.fail(
          "DUPLICATE_PROPERTY",
          `duplicate object property ${JSON.stringify(key.value)}`,
          keyStart,
          joinPointer(path, key.value),
        );
      }
      seen.add(key.value);
      this.skipWhitespace();
      if (this.text[this.index] !== ":") {
        return this.fail(
          "PARSE_ERROR",
          `expected ':' after object key at offset ${this.index}`,
          this.index,
          path,
        );
      }
      this.index++;
      this.skipWhitespace();
      const childPath = joinPointer(path, key.value);
      const value = this.parseValue(depth + 1, childPath);
      if (!value.ok) {
        return value;
      }
      obj[key.value] = value.value;
      this.skipWhitespace();
      const next = this.text[this.index];
      if (next === "}") {
        this.index++;
        return { ok: true, value: obj };
      }
      if (next !== ",") {
        return this.fail(
          "PARSE_ERROR",
          `expected ',' or '}' at offset ${this.index}`,
          this.index,
          path,
        );
      }
      this.index++;
    }
  }

  private parseArray(depth: number, path: string): JsonParseResult {
    if (depth >= MAX_JSON_DEPTH) {
      return this.fail(
        "MAX_DEPTH_EXCEEDED",
        `nesting depth exceeds ${MAX_JSON_DEPTH}`,
        this.index,
        path,
      );
    }
    // Consume '['.
    this.index++;
    const arr: unknown[] = [];
    this.skipWhitespace();
    if (this.text[this.index] === "]") {
      this.index++;
      return { ok: true, value: arr };
    }
    let elementIndex = 0;
    for (;;) {
      this.skipWhitespace();
      const value = this.parseValue(depth + 1, `${path}/${elementIndex}`);
      if (!value.ok) {
        return value;
      }
      arr.push(value.value);
      elementIndex++;
      this.skipWhitespace();
      const next = this.text[this.index];
      if (next === "]") {
        this.index++;
        return { ok: true, value: arr };
      }
      if (next !== ",") {
        return this.fail(
          "PARSE_ERROR",
          `expected ',' or ']' at offset ${this.index}`,
          this.index,
          path,
        );
      }
      this.index++;
    }
  }

  private parseString(path: string): StringParseResult {
    // Assumes text[index] === '"'.
    const start = this.index;
    this.index++;
    let out = "";
    while (this.index < this.text.length) {
      const ch = this.text[this.index];
      if (ch === '"') {
        this.index++;
        return this.checkedString(out, start, path);
      }
      if (ch === "\\") {
        const esc = this.parseEscape(path);
        if (!esc.ok) {
          return esc;
        }
        out += esc.value;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        return this.fail(
          "PARSE_ERROR",
          `unescaped control character U+${code.toString(16).padStart(4, "0")} in string`,
          this.index,
          path,
        );
      }
      // Lone surrogates cannot be encoded to UTF-8; reject them. A raw
      // high surrogate is only valid as half of a surrogate pair: either
      // followed by a raw low surrogate code unit, or by an escaped
      // low surrogate (\uDC00–\uDFFF).
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = this.text[this.index + 1];
        if (next !== undefined) {
          const nextCode = next.charCodeAt(0);
          if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
            out += String.fromCodePoint(
              0x10000 + ((code - 0xd800) << 10) + (nextCode - 0xdc00),
            );
            this.index += 2;
            continue;
          }
        }
        if (next === "\\" && this.text[this.index + 2] === "u") {
          const lowHex = this.text.slice(this.index + 3, this.index + 7);
          if (
            lowHex.length === 4 &&
            [...lowHex].every((c) => HEX_DIGITS.includes(c))
          ) {
            const low = Number.parseInt(lowHex, 16);
            if (low >= 0xdc00 && low <= 0xdfff) {
              out += String.fromCodePoint(
                0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00),
              );
              this.index += 7;
              continue;
            }
          }
        }
        return this.fail(
          "PARSE_ERROR",
          "lone high surrogate in string",
          this.index,
          path,
        );
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        return this.fail(
          "PARSE_ERROR",
          "lone low surrogate in string",
          this.index,
          path,
        );
      }
      out += ch;
      this.index++;
    }
    return this.fail("PARSE_ERROR", "unterminated string", start, path);
  }

  private checkedString(
    value: string,
    start: number,
    path: string,
  ): StringParseResult {
    if (value.length > 65536) {
      const bytes = this.encoder.encode(value).length;
      if (bytes > MAX_STRING_BYTES) {
        return this.fail(
          "FIELD_TOO_LARGE",
          `string value exceeds ${MAX_STRING_BYTES} UTF-8 bytes`,
          start,
          path,
        );
      }
    }
    return { ok: true, value };
  }

  private parseEscape(path: string): StringParseResult {
    // Assumes text[index] === '\\'.
    const start = this.index;
    this.index++;
    const esc = this.text[this.index];
    if (esc === undefined) {
      return this.fail("PARSE_ERROR", "unterminated escape sequence", start, path);
    }
    this.index++;
    switch (esc) {
      case '"':
        return { ok: true, value: '"' };
      case "\\":
        return { ok: true, value: "\\" };
      case "/":
        return { ok: true, value: "/" };
      case "b":
        return { ok: true, value: "\b" };
      case "f":
        return { ok: true, value: "\f" };
      case "n":
        return { ok: true, value: "\n" };
      case "r":
        return { ok: true, value: "\r" };
      case "t":
        return { ok: true, value: "\t" };
      case "u": {
        const hex = this.text.slice(this.index, this.index + 4);
        if (
          hex.length < 4 ||
          [...hex].some((c) => !HEX_DIGITS.includes(c))
        ) {
          return this.fail(
            "PARSE_ERROR",
            `invalid \\u escape at offset ${start}`,
            start,
            path,
          );
        }
        this.index += 4;
        const code = Number.parseInt(hex, 16);
        if (code >= 0xd800 && code <= 0xdbff) {
          // High surrogate: must be followed by a low surrogate, either
          // as an escaped \uDC00–\uDFFF or as a raw low-surrogate unit.
          const nextCh = this.text[this.index];
          if (nextCh !== undefined) {
            const nextCode = nextCh.charCodeAt(0);
            if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
              this.index++;
              return {
                ok: true,
                value: String.fromCodePoint(
                  0x10000 + ((code - 0xd800) << 10) + (nextCode - 0xdc00),
                ),
              };
            }
          }
          if (
            this.text[this.index] === "\\" &&
            this.text[this.index + 1] === "u"
          ) {
            const lowHex = this.text.slice(this.index + 2, this.index + 6);
            if (
              lowHex.length === 4 &&
              [...lowHex].every((c) => HEX_DIGITS.includes(c))
            ) {
              const low = Number.parseInt(lowHex, 16);
              if (low >= 0xdc00 && low <= 0xdfff) {
                this.index += 6;
                return {
                  ok: true,
                  value: String.fromCodePoint(
                    0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00),
                  ),
                };
              }
            }
          }
          return this.fail(
            "PARSE_ERROR",
            "lone high surrogate in \\u escape",
            start,
            path,
          );
        }
        if (code >= 0xdc00 && code <= 0xdfff) {
          return this.fail(
            "PARSE_ERROR",
            "lone low surrogate in \\u escape",
            start,
            path,
          );
        }
        return { ok: true, value: String.fromCharCode(code) };
      }
      default:
        return this.fail(
          "PARSE_ERROR",
          `invalid escape \\${esc} at offset ${start}`,
          start,
          path,
        );
    }
  }

  private parseNumber(path: string): JsonParseResult {
    const start = this.index;
    if (this.text[this.index] === "-") {
      this.index++;
    }
    const intStart = this.index;
    if (this.text[this.index] === "0") {
      this.index++;
    } else if (
      this.text[this.index] !== undefined &&
      this.text[this.index] >= "1" &&
      this.text[this.index] <= "9"
    ) {
      while (
        this.text[this.index] !== undefined &&
        this.text[this.index] >= "0" &&
        this.text[this.index] <= "9"
      ) {
        this.index++;
      }
    } else {
      return this.fail(
        "PARSE_ERROR",
        `invalid number at offset ${start}`,
        start,
        path,
      );
    }
    if (intStart === this.index) {
      return this.fail(
        "PARSE_ERROR",
        `invalid number at offset ${start}`,
        start,
        path,
      );
    }
    if (this.text[this.index] === ".") {
      this.index++;
      if (
        this.text[this.index] === undefined ||
        this.text[this.index] < "0" ||
        this.text[this.index] > "9"
      ) {
        return this.fail(
          "PARSE_ERROR",
          `invalid number at offset ${start}`,
          start,
          path,
        );
      }
      while (
        this.text[this.index] !== undefined &&
        this.text[this.index] >= "0" &&
        this.text[this.index] <= "9"
      ) {
        this.index++;
      }
    }
    if (this.text[this.index] === "e" || this.text[this.index] === "E") {
      this.index++;
      if (this.text[this.index] === "+" || this.text[this.index] === "-") {
        this.index++;
      }
      if (
        this.text[this.index] === undefined ||
        this.text[this.index] < "0" ||
        this.text[this.index] > "9"
      ) {
        return this.fail(
          "PARSE_ERROR",
          `invalid number at offset ${start}`,
          start,
          path,
        );
      }
      while (
        this.text[this.index] !== undefined &&
        this.text[this.index] >= "0" &&
        this.text[this.index] <= "9"
      ) {
        this.index++;
      }
    }
    const raw = this.text.slice(start, this.index);
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      return this.fail(
        "PARSE_ERROR",
        `number ${raw} is not finite`,
        start,
        path,
      );
    }
    return { ok: true, value };
  }
}

/**
 * Parse JSON text strictly. Returns `{ok: true, value}` or
 * `{ok: false, error}` with a stable code, message, byte offset, and
 * JSON Pointer path.
 */
export function parseJsonStrict(text: string): JsonParseResult {
  return new Parser(text).parse();
}
