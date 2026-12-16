import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import {
  decodeStepMetadata,
  readAgyTiming,
} from "./agy_timing";

const require = createRequire(import.meta.url);

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  do {
    const byte = rest % 128;
    rest = Math.floor(rest / 128);
    bytes.push(rest > 0 ? byte | 0x80 : byte);
  } while (rest > 0);
  return Buffer.from(bytes);
}

function fieldVarint(field: number, value: number): Buffer {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function fieldBytes(field: number, payload: Buffer): Buffer {
  return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);
}

function timestamp(ms: number): Buffer {
  const seconds = Math.floor(ms / 1_000);
  const nanos = Math.floor((ms - seconds * 1_000) * 1_000_000);
  return Buffer.concat([fieldVarint(1, seconds), fieldVarint(2, nanos)]);
}

function metadata(options: {
  start: number;
  first: number;
  finish: number;
  input?: number;
  output?: number;
  cache?: number;
  thinking?: number;
  text?: number;
}): Buffer {
  return Buffer.concat([
    fieldBytes(1, timestamp(options.start)),
    fieldBytes(6, timestamp(options.first)),
    fieldBytes(7, timestamp(options.finish)),
    fieldBytes(
      9,
      Buffer.concat([
        fieldVarint(2, options.input ?? 100),
        fieldVarint(3, options.output ?? 42),
        fieldVarint(5, options.cache ?? 7),
        fieldVarint(9, options.thinking ?? 12),
        fieldVarint(10, options.text ?? 30),
      ]),
    ),
  ]);
}

test("decodes AGY step metadata boundaries and usage", () => {
  const start = Date.parse("2026-12-01T10:00:00.123Z");
  const decoded = decodeStepMetadata(
    metadata({
      start,
      first: start + 5_000,
      finish: start + 9_000,
      input: 900,
      output: 120,
      cache: 300,
      thinking: 20,
      text: 100,
    }),
  );
  assert.ok(decoded);
  assert.equal(decoded.started_ms, start);
  assert.equal(decoded.first_token_ms, start + 5_000);
  assert.equal(decoded.finished_ms, start + 9_000);
  assert.deepEqual(decoded.usage, {
    input_tokens: 900,
    output_tokens: 120,
    cache_read_tokens: 300,
    text_tokens: 100,
    thinking_tokens: 20,
  });
});

test("rejects metadata without a start timestamp", () => {
  assert.equal(
    decodeStepMetadata(Buffer.from([0x32, 0x02, 0x08, 0x01])),
    null,
  );
  assert.equal(decodeStepMetadata(Buffer.from([0xff, 0xff])), null);
});

test("reads and caches native timing from a conversation database", (ctx) => {
  let sqlite: { DatabaseSync: new (file: string, options?: unknown) => any };
  try {
    sqlite = require("node:sqlite");
  } catch {
    ctx.skip(); // node:sqlite is unavailable on this runtime
    return;
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-agy-timing-"));
  const file = path.join(base, "conversation.db");
  const db = new sqlite.DatabaseSync(file);
  try {
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)");
    const start = Date.parse("2026-12-01T10:00:00Z");
    db.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)").run(
      1,
      metadata({ start, first: start + 2_000, finish: start + 5_000 }),
    );
    const first = readAgyTiming(file);
    assert.equal(first.signature !== null, true);
    assert.equal(first.steps.get(1)?.first_token_ms, start + 2_000);

    db.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)").run(
      2,
      metadata({ start: start + 10_000, first: start + 11_000, finish: start + 12_000 }),
    );
    const second = readAgyTiming(file);
    assert.notEqual(second.signature, first.signature);
    assert.equal(second.steps.size, 2);
  } finally {
    try {
      db.close();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
});
