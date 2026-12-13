import { test } from "vitest";
import assert from "node:assert/strict";

import { classifyModelProvider } from "./model_provider";

test("provider-only values classify as their own provider", () => {
  assert.equal(classifyModelProvider("anthropic"), "anthropic");
  assert.equal(classifyModelProvider("google"), "google");
  assert.equal(classifyModelProvider("openai"), "openai");
  assert.equal(classifyModelProvider("deepseek"), "deepseek");
});

test("model ids classify by provider family without word false positives", () => {
  assert.equal(classifyModelProvider("claude-sonnet-4-5"), "anthropic");
  assert.equal(classifyModelProvider("gemini-3-pro"), "google");
  assert.equal(classifyModelProvider("gemma-3"), "google");
  assert.equal(classifyModelProvider("gpt-5-codex"), "openai");
  assert.equal(classifyModelProvider("codex-mini-latest"), "openai");
  assert.equal(classifyModelProvider("auto/o3-mini"), "openai");
  assert.equal(classifyModelProvider("openai/o4-mini"), "openai");
  assert.equal(classifyModelProvider("deepseek-v4.1-flash"), "deepseek");
  assert.equal(classifyModelProvider("no1thing"), "");
  assert.equal(classifyModelProvider("mystery-model"), "");
  assert.equal(classifyModelProvider(null), "");
});
