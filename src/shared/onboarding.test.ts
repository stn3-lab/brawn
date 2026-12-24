import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";

import { preInvocationPanelPill, processPreInvocation } from "../guard/hook_guard";
import { clearCapabilityCache } from "../jobs/capabilities";
import {
  hasAnyHistoricalJobs,
  isOnboardingNeeded,
  markOnboardingCompleted,
  markOnboardingPromptIntroduced,
  readOnboardingState,
} from "./onboarding";
import { closeStateDb, stateDbPath } from "./state_db";
import { updateUnifiedSettings } from "./settings";

function tmp(prefix = "brawn-onboarding-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeExecutable(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, process.platform === "win32" ? `${name}.cmd` : name);
  const script =
    process.platform === "win32"
      ? "@echo off\r\necho 1.0.0\r\n"
      : "#!/bin/sh\necho 1.0.0\n";
  fs.writeFileSync(target, script, { mode: 0o755 });
  return target;
}

test("onboarding state persists atomically with 0600 permissions and idempotent timestamps", () => {
  const stateDir = tmp();
  try {
    assert.deepEqual(readOnboardingState(stateDir), {
      completed_at: null,
      prompt_introduced_at: null,
    });

    const intro = markOnboardingPromptIntroduced(stateDir, 1_700_000_010);
    assert.equal(intro.prompt_introduced_at, 1_700_000_010);
    assert.equal(intro.completed_at, null);

    // Second call preserves the original timestamp.
    const introAgain = markOnboardingPromptIntroduced(stateDir, 1_700_000_999);
    assert.equal(introAgain.prompt_introduced_at, 1_700_000_010);

    const completed = markOnboardingCompleted(stateDir, 1_700_000_020);
    assert.equal(completed.completed_at, 1_700_000_020);

    assert.deepEqual(readOnboardingState(stateDir), {
      completed_at: 1_700_000_020,
      prompt_introduced_at: 1_700_000_010,
    });

    if (process.platform !== "win32") {
      const mode = fs.statSync(stateDbPath(stateDir)).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("isOnboardingNeeded returns false when historical jobs exist or onboarding is completed", () => {
  const stateDir = tmp();
  try {
    assert.equal(hasAnyHistoricalJobs(stateDir), false);
    assert.equal(isOnboardingNeeded(stateDir, false), true);
    assert.equal(isOnboardingNeeded(stateDir, true), false);

    // Existing users with recorded job directories are never nagged.
    fs.mkdirSync(path.join(stateDir, "jobs", "dsh-123456-abcd"), { recursive: true });
    assert.equal(hasAnyHistoricalJobs(stateDir), true);
    assert.equal(isOnboardingNeeded(stateDir, hasAnyHistoricalJobs(stateDir)), false);

    // Marking completed also disables onboarding even when hasAnyJobs is false.
    markOnboardingCompleted(stateDir, 1_700_000_100);
    assert.equal(isOnboardingNeeded(stateDir, false), false);
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("failed onboarding writes return actual unpersisted state instead of fabricating timestamps", () => {
  const stateDir = tmp("brawn-onboarding-unwritable-");
  try {
    // A directory at brawn.db cannot be opened or quarantined as a SQLite file.
    fs.mkdirSync(stateDbPath(stateDir), { recursive: true });
    assert.deepEqual(markOnboardingCompleted(stateDir, 1_700_000_123), {
      completed_at: null,
      prompt_introduced_at: null,
    });
    assert.deepEqual(markOnboardingPromptIntroduced(stateDir, 1_700_000_123), {
      completed_at: null,
      prompt_introduced_at: null,
    });
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("first /brawn hook injects one-time onboarding note when agents are available and handles 0-agent guidance", async () => {
  const stateDir = tmp("brawn-hook-onboard-");
  const zeroStateDir = tmp("brawn-hook-zero-");
  const binDir = tmp("brawn-fake-bin-");
  const emptyBinDir = tmp("brawn-empty-bin-");
  const cid1 = "11111111-aaaa-4bbb-8ccc-000000000001";
  const cid2 = "22222222-aaaa-4bbb-8ccc-000000000002";
  try {
    clearCapabilityCache();
    makeFakeExecutable(binDir, "codex");
    updateUnifiedSettings(
      stateDir,
      {
        default_executor: "codex",
        disabled_executors: ["dsh", "claude", "agy"],
      },
      { env: {} },
    );
    const envWithCodex = {
      BRAWN_STATE_DIR: stateDir,
      PATH: binDir,
      HOME: emptyBinDir,
    };

    const firstPayload = {
      hookEventName: "PreInvocation",
      conversationId: cid1,
      prompt: "/brawn",
    };
    await processPreInvocation(firstPayload, envWithCodex);
    const firstInjected = await preInvocationPanelPill(firstPayload, envWithCodex);
    assert.ok(firstInjected !== null);
    const firstText = String(firstInjected.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.match(firstText, /\[Brawn First-Run Onboarding\]/);
    assert.match(firstText, /Detected local agents: codex \(default: codex\)/);
    assert.ok(readOnboardingState(stateDir).prompt_introduced_at !== null);

    // A second conversation after prompt_introduced_at is stamped does NOT get the onboarding note again.
    const secondPayload = {
      hookEventName: "PreInvocation",
      conversationId: cid2,
      prompt: "/brawn fix tests",
    };
    await processPreInvocation(secondPayload, envWithCodex);
    const secondInjected = await preInvocationPanelPill(secondPayload, envWithCodex);
    const secondText = String(secondInjected?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.doesNotMatch(secondText, /\[Brawn First-Run Onboarding\]/);

    // 0 usable agents: disables all or none on PATH -> injects concise 0-agent guidance.
    clearCapabilityCache();
    updateUnifiedSettings(
      zeroStateDir,
      { disabled_executors: ["dsh", "claude", "codex", "agy"] },
      { env: {} },
    );
    const envNoAgents = {
      BRAWN_STATE_DIR: zeroStateDir,
      PATH: emptyBinDir,
      HOME: emptyBinDir,
    };
    const zeroPayload = {
      hookEventName: "PreInvocation",
      conversationId: cid1,
      prompt: "/brawn",
    };
    await processPreInvocation(zeroPayload, envNoAgents);
    const zeroInjected = await preInvocationPanelPill(zeroPayload, envNoAgents);
    assert.ok(zeroInjected !== null);
    const zeroText = String(zeroInjected.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.match(zeroText, /No Local Agents Available/);
    assert.match(zeroText, /Do not dispatch a job yet/);
    assert.ok(readOnboardingState(zeroStateDir).prompt_introduced_at !== null);
  } finally {
    clearCapabilityCache();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(zeroStateDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(emptyBinDir, { recursive: true, force: true });
  }
});
