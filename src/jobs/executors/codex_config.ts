// Read the model Codex is configured to run when dispatch does not pin one.
//
// Codex resolves `model` (and an optional `profile` override) from
// `$CODEX_HOME/config.toml`. The parser below is a small, strict TOML reader:
// it validates strings (including multi-line forms), arrays and inline tables
// so a malformed config fails closed, while only retaining the top-level
// `model`/`profile` keys and `[profiles.<name>]` model overrides.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const CODEX_CONFIG_MAX_BYTES = 256 * 1024;

function homeDir(env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const configured = (env.HOME ?? "").trim();
  return configured || os.homedir();
}

function expandHome(value: string, env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const home = homeDir(env);
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return value;
}

/** Absolute path of the Codex config file for the supplied environment. */
export function codexConfigPath(env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const configured = (env.CODEX_HOME ?? "").trim();
  const home = configured ? expandHome(configured, env) : path.join(homeDir(env), ".codex");
  return path.join(home, "config.toml");
}

/** Resolve Codex's configured model, or null when unavailable/unparseable. */
export function resolveCodexConfigModel(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string | null {
  const configPath = codexConfigPath(env);
  let fd: number | null = null;
  try {
    fd = fs.openSync(configPath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > CODEX_CONFIG_MAX_BYTES) {
      return null;
    }
    const buffer = Buffer.allocUnsafe(CODEX_CONFIG_MAX_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = fs.readSync(fd, buffer, total, buffer.length - total, total);
      if (read === 0) break;
      total += read;
    }
    if (total > CODEX_CONFIG_MAX_BYTES) {
      return null;
    }
    return parseCodexConfigModel(buffer.toString("utf8", 0, total));
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // A close failure cannot recover a readable config.
      }
    }
  }
}

interface ConfigModelState {
  model: string | null;
  profile: string | null;
  profileModels: Map<string, string>;
}

/** Parse top-level `model`/`profile` and the selected profile's model override. */
export function parseCodexConfigModel(text: string): string | null {
  let state: ConfigModelState;
  try {
    state = new TomlScanner(text).parse();
  } catch {
    return null;
  }
  const selected = state.profile ? state.profileModels.get(state.profile) : undefined;
  const model = (selected ?? state.model ?? "").trim();
  return model || null;
}

const BARE_KEY_RE = /[A-Za-z0-9_-]/;
const VALUE_DELIMITERS = new Set([" ", "\t", "\r", "\n", "#", ",", "]", "}"]);
const INTEGER_RE = /^[+-]?(?:0|[1-9](?:_?\d)*)$/;
const HEX_INTEGER_RE = /^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/;
const OCT_INTEGER_RE = /^0o[0-7](?:_?[0-7])*$/;
const BIN_INTEGER_RE = /^0b[01](?:_?[01])*$/;
const FLOAT_RE =
  /^[+-]?(?:(?:\d(?:_?\d)*)?\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*))$/;
const SPECIAL_FLOAT_RE = /^[+-]?(?:inf|nan)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?$/;

class TomlScanner {
  private index = 0;
  private readonly standardTables = new Set<string>();
  private readonly arrayTables = new Set<string>();
  private readonly arrayTableCounts = new Map<string, number>();
  private readonly dottedKeyTables = new Set<string>();
  private readonly scalarPaths = new Set<string>();
  private readonly scopeKeys = new Map<string, Set<string>>();

  constructor(private readonly text: string) {}

  parse(): ConfigModelState {
    const state: ConfigModelState = { model: null, profile: null, profileModels: new Map() };
    this.skipWhitespaceAndComments();
    if (this.peek() === "\uFEFF") this.index += 1;
    let section: string[] | null = null;
    let sectionPath: string[] = [];
    let scope = pathKey([]);
    while (true) {
      this.skipWhitespaceAndComments();
      if (this.eof()) break;
      if (this.peek() === "[") {
        const header = this.parseTableHeader();
        const tableKey = pathKey(header.path);
        if (header.array) {
          if (this.standardTables.has(tableKey)) {
            throw new Error("TOML table redefined as array");
          }
          const count = (this.arrayTableCounts.get(tableKey) ?? 0) + 1;
          this.arrayTableCounts.set(tableKey, count);
          this.arrayTables.add(tableKey);
          section = ["", ...header.path];
          scope = `array:${tableKey}#${count}`;
        } else {
          if (this.standardTables.has(tableKey) || this.arrayTables.has(tableKey)) {
            throw new Error("duplicate TOML table");
          }
          if (this.dottedKeyTables.has(tableKey)) {
            throw new Error("TOML dotted-key table redefined");
          }
          for (const prefix of pathPrefixes(header.path)) {
            if (this.scalarPaths.has(prefix)) {
              throw new Error("TOML key redefined as table");
            }
          }
          this.standardTables.add(tableKey);
          section = header.path;
          scope = tableKey;
        }
        sectionPath = header.path;
        this.finishLine();
        continue;
      }
      const key = this.parseKeyPath();
      this.skipInlineWhitespace();
      this.expect("=");
      this.skipInlineWhitespace();
      const value = this.parseValue();
      this.registerKey(scope, [...sectionPath, ...key], sectionPath.length);
      this.record(state, section, key, value);
      this.finishLine();
    }
    return state;
  }

  private registerKey(scope: string, logicalPath: string[], sectionDepth: number): void {
    const full = pathKey(logicalPath);
    const keys = this.scopeKeys.get(scope) ?? new Set<string>();
    for (const existing of keys) {
      if (pathsConflict(existing, full)) {
        throw new Error("duplicate TOML key");
      }
    }
    const isArrayElement = scope.startsWith("array:");
    if (!isArrayElement) {
      for (const existing of this.scalarPaths) {
        if (existing === full) throw new Error("duplicate TOML key");
      }
      for (const tablePath of this.standardTables) {
        if (tablePath === full || isPathPrefix(full, tablePath)) {
          throw new Error("TOML key redefined as table");
        }
      }
      for (const tablePath of this.arrayTables) {
        if (tablePath === full || isPathPrefix(full, tablePath)) {
          throw new Error("TOML key redefined as table");
        }
      }
    }
    for (let index = sectionDepth + 1; index < logicalPath.length; index += 1) {
      this.dottedKeyTables.add(pathKey(logicalPath.slice(0, index)));
    }
    keys.add(full);
    this.scopeKeys.set(scope, keys);
    this.scalarPaths.add(full);
  }

  private record(
    state: ConfigModelState,
    section: string[] | null,
    key: string[],
    value: string | null,
  ): void {
    if (value === null) return;
    if (section === null) {
      if (key.length !== 1) return;
      if (key[0] === "model") state.model = value;
      else if (key[0] === "profile") state.profile = value;
      return;
    }
    if (section.length === 2 && section[0] === "profiles" && key.length === 1 && key[0] === "model") {
      state.profileModels.set(section[1], value);
    }
  }

  private parseTableHeader(): { path: string[]; array: boolean } {
    this.expect("[");
    const array = this.peek() === "[";
    if (array) this.index += 1;
    this.skipInlineWhitespace();
    const key = this.parseKeyPath();
    this.skipInlineWhitespace();
    this.expect("]");
    if (array) this.expect("]");
    return { path: key, array };
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [];
    while (true) {
      this.skipInlineWhitespace();
      parts.push(this.parseKeySegment());
      this.skipInlineWhitespace();
      if (this.peek() !== ".") break;
      this.index += 1;
    }
    return parts;
  }

  private parseKeySegment(): string {
    const char = this.peek();
    if (char === '"') return this.parseBasicString();
    if (char === "'") return this.parseLiteralString();
    let value = "";
    while (!this.eof() && BARE_KEY_RE.test(this.peek())) {
      value += this.peek();
      this.index += 1;
    }
    if (!value) throw new Error("invalid TOML key");
    return value;
  }

  private parseValue(): string | null {
    const char = this.peek();
    if (char === '"') {
      return this.startsWith('"""') ? this.parseMultilineBasicString() : this.parseBasicString();
    }
    if (char === "'") {
      return this.startsWith("'''") ? this.parseMultilineLiteralString() : this.parseLiteralString();
    }
    if (char === "[") {
      this.parseArray();
      return null;
    }
    if (char === "{") {
      this.parseInlineTable();
      return null;
    }
    this.parseScalar();
    return null;
  }

  private parseBasicString(): string {
    this.expect('"');
    let value = "";
    while (!this.eof()) {
      const char = this.next();
      if (char === '"') return value;
      if (char === "\n" || char === "\r") throw new Error("newline in TOML string");
      if (char === "\\") {
        value += this.parseEscape(false);
        continue;
      }
      if (isControl(char)) throw new Error("control character in TOML string");
      value += char;
    }
    throw new Error("unterminated TOML string");
  }

  private parseLiteralString(): string {
    this.expect("'");
    let value = "";
    while (!this.eof()) {
      const char = this.next();
      if (char === "'") return value;
      if (char === "\n" || char === "\r") throw new Error("newline in TOML literal string");
      if (isControl(char)) throw new Error("control character in TOML literal string");
      value += char;
    }
    throw new Error("unterminated TOML literal string");
  }

  private parseMultilineBasicString(): string {
    this.expect('"""');
    this.trimOpeningNewline();
    let value = "";
    while (!this.eof()) {
      const closing = this.consumeMultilineClose('"');
      if (closing !== null) return value + closing;
      const char = this.next();
      if (char === "\\") {
        value += this.parseEscape(true);
        continue;
      }
      if (char === "\r") {
        if (this.peek() === "\n") this.index += 1;
        value += "\n";
        continue;
      }
      if (char === "\n") {
        value += "\n";
        continue;
      }
      if (isControl(char)) throw new Error("control character in TOML string");
      value += char;
    }
    throw new Error("unterminated TOML multiline string");
  }

  private parseMultilineLiteralString(): string {
    this.expect("'''");
    this.trimOpeningNewline();
    let value = "";
    while (!this.eof()) {
      const closing = this.consumeMultilineClose("'");
      if (closing !== null) return value + closing;
      const char = this.next();
      if (char === "\r") {
        if (this.peek() === "\n") this.index += 1;
        value += "\n";
        continue;
      }
      if (char === "\n") {
        value += "\n";
        continue;
      }
      if (isControl(char)) throw new Error("control character in TOML literal string");
      value += char;
    }
    throw new Error("unterminated TOML multiline literal string");
  }

  /**
   * Consume a closing triple-quote run. TOML allows one or two quote
   * characters immediately before the delimiter, which become string content.
   */
  private consumeMultilineClose(quote: '"' | "'"): string | null {
    if (!this.startsWith(quote.repeat(3))) return null;
    let run = 3;
    while (this.text[this.index + run] === quote) run += 1;
    if (run > 5) throw new Error("invalid TOML multiline delimiter");
    this.index += run;
    return quote.repeat(run - 3);
  }

  private trimOpeningNewline(): void {
    if (this.peek() === "\r" && this.text[this.index + 1] === "\n") {
      this.index += 2;
    } else if (this.peek() === "\n") {
      this.index += 1;
    }
  }

  private parseEscape(multiline: boolean): string {
    const escape = this.next();
    if (multiline && (escape === " " || escape === "\t")) {
      let lookahead = this.index;
      while (this.text[lookahead] === " " || this.text[lookahead] === "\t") lookahead += 1;
      if (this.text[lookahead] === "\n") {
        this.index = lookahead + 1;
        this.trimContinuationWhitespace();
        return "";
      }
      if (this.text[lookahead] === "\r" && this.text[lookahead + 1] === "\n") {
        this.index = lookahead + 2;
        this.trimContinuationWhitespace();
        return "";
      }
    }
    if (escape === "\n" || escape === "\r") {
      if (!multiline) throw new Error("newline escape in TOML string");
      if (escape === "\r" && this.peek() === "\n") this.index += 1;
      this.trimContinuationWhitespace();
      return "";
    }
    switch (escape) {
      case "b":
        return "\b";
      case "t":
        return "\t";
      case "n":
        return "\n";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "u":
        return this.parseUnicodeEscape(4);
      case "U":
        return this.parseUnicodeEscape(8);
      default:
        throw new Error("invalid TOML escape");
    }
  }

  private trimContinuationWhitespace(): void {
    while (!this.eof() && /[ \t\r\n]/.test(this.peek())) this.index += 1;
  }

  private parseUnicodeEscape(length: number): string {
    const raw = this.text.slice(this.index, this.index + length);
    if (raw.length !== length || !/^[0-9A-Fa-f]+$/.test(raw)) {
      throw new Error("invalid TOML unicode escape");
    }
    this.index += length;
    const codePoint = Number.parseInt(raw, 16);
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      throw new Error("invalid TOML unicode code point");
    }
    return String.fromCodePoint(codePoint);
  }

  private parseArray(): void {
    this.expect("[");
    while (true) {
      this.skipWhitespaceAndComments();
      if (this.peek() === "]") {
        this.index += 1;
        return;
      }
      this.parseValue();
      this.skipWhitespaceAndComments();
      if (this.peek() === ",") {
        this.index += 1;
        continue;
      }
      if (this.peek() === "]") {
        this.index += 1;
        return;
      }
      throw new Error("invalid TOML array");
    }
  }

  private parseInlineTable(): void {
    this.expect("{");
    const keys = new Set<string>();
    while (true) {
      this.skipInlineWhitespace();
      if (this.peek() === "}") {
        this.index += 1;
        return;
      }
      const key = this.parseKeyPath();
      const full = pathKey(key);
      for (const existing of keys) {
        if (pathsConflict(existing, full)) {
          throw new Error("duplicate TOML inline table key");
        }
      }
      keys.add(full);
      this.skipInlineWhitespace();
      this.expect("=");
      this.skipInlineWhitespace();
      this.parseValue();
      this.skipInlineWhitespace();
      if (this.peek() === ",") {
        this.index += 1;
        continue;
      }
      if (this.peek() === "}") {
        this.index += 1;
        return;
      }
      throw new Error("invalid TOML inline table");
    }
  }

  private parseScalar(): void {
    const start = this.index;
    while (!this.eof() && !VALUE_DELIMITERS.has(this.peek())) {
      this.index += 1;
    }
    let token = this.text.slice(start, this.index);
    // TOML allows a space (instead of `T`) between a local date and time.
    if (DATE_RE.test(token) && this.peek() === " ") {
      let lookahead = this.index;
      while (this.text[lookahead] === " ") lookahead += 1;
      const time = /^\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?/.exec(
        this.text.slice(lookahead),
      );
      if (time) {
        token = `${token}T${time[0]}`;
        this.index = lookahead + time[0].length;
      }
    }
    if (
      token === "true" ||
      token === "false" ||
      INTEGER_RE.test(token) ||
      HEX_INTEGER_RE.test(token) ||
      OCT_INTEGER_RE.test(token) ||
      BIN_INTEGER_RE.test(token) ||
      FLOAT_RE.test(token) ||
      SPECIAL_FLOAT_RE.test(token) ||
      DATE_RE.test(token) ||
      TIME_RE.test(token) ||
      DATETIME_RE.test(token)
    ) {
      return;
    }
    throw new Error("invalid TOML value");
  }

  private finishLine(): void {
    while (this.peek() === " " || this.peek() === "\t") this.index += 1;
    if (this.peek() === "#") this.skipComment();
    if (this.peek() === "\r" && this.text[this.index + 1] === "\n") {
      this.index += 2;
      return;
    }
    if (this.peek() === "\n") {
      this.index += 1;
      return;
    }
    if (!this.eof()) throw new Error("unexpected TOML trailing content");
  }

  private skipWhitespaceAndComments(): void {
    while (!this.eof()) {
      const char = this.peek();
      if (char === " " || char === "\t" || char === "\r" || char === "\n") {
        this.index += 1;
      } else if (char === "#") {
        this.skipComment();
      } else {
        return;
      }
    }
  }

  private skipInlineWhitespace(): void {
    while (this.peek() === " " || this.peek() === "\t") this.index += 1;
  }

  private skipComment(): void {
    while (!this.eof() && this.peek() !== "\n" && this.peek() !== "\r") this.index += 1;
  }

  private expect(value: string): void {
    if (!this.text.startsWith(value, this.index)) throw new Error("unexpected TOML token");
    this.index += value.length;
  }

  private startsWith(value: string): boolean {
    return this.text.startsWith(value, this.index);
  }

  private peek(): string {
    return this.text[this.index] ?? "";
  }

  private next(): string {
    return this.text[this.index++] ?? "";
  }

  private eof(): boolean {
    return this.index >= this.text.length;
  }
}

function pathKey(parts: readonly string[]): string {
  return JSON.stringify(parts);
}

function pathParts(key: string): string[] {
  return JSON.parse(key) as string[];
}

function isPathPrefix(prefix: string, full: string): boolean {
  const prefixParts = pathParts(prefix);
  const fullParts = pathParts(full);
  return prefixParts.length <= fullParts.length &&
    prefixParts.every((part, index) => part === fullParts[index]);
}

function pathsConflict(left: string, right: string): boolean {
  return isPathPrefix(left, right) || isPathPrefix(right, left);
}

function pathPrefixes(parts: readonly string[]): string[] {
  return parts.map((_part, index) => pathKey(parts.slice(0, index + 1)));
}

function isControl(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (code < 0x20 && code !== 0x09) || code === 0x7f;
}
