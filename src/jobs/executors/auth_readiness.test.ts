import { afterEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_AUTH_READINESS_TTL_MS,
  inspectExecutorAuthReadiness,
  invalidateExecutorAuthReadiness,
  isExecutorAuthMarkedExpired,
  markExecutorAuthExpired,
  type AuthProbeOutput,
} from "./auth_readiness";
import { rmWithRetry } from "../../shared/utils";

const TEMP_DIRS: string[] = [];

function tmpDir(prefix = "brawn-auth-readiness-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  invalidateExecutorAuthReadiness();
  while (TEMP_DIRS.length > 0) {
    rmWithRetry(TEMP_DIRS.pop()!);
  }
});

describe("anti-false-positive executor auth readiness", () => {
  it("codex with custom model_provider (magpie), openai_base_url, or OPENAI_API_KEY returns ready without spawning probe", async () => {
    const home = tmpDir();
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      'model_provider = "magpie"\nmodel = "gpt-5"\n',
      "utf8",
    );

    let probeCalls = 0;
    const probe = async (): Promise<AuthProbeOutput> => {
      probeCalls += 1;
      return { exitCode: 1, stdout: "", stderr: "Not logged in" };
    };

    const magpie = await inspectExecutorAuthReadiness("codex", {
      binPath: "/usr/local/bin/codex",
      env: { HOME: home },
      homeDir: home,
      probe,
    });
    assert.deepEqual(magpie, { status: "ready", reason: null });
    assert.equal(probeCalls, 0);

    const apiKeyHome = tmpDir();
    const apiKey = await inspectExecutorAuthReadiness("codex", {
      binPath: "/usr/local/bin/codex",
      env: { HOME: apiKeyHome, OPENAI_API_KEY: "sk-test" },
      homeDir: apiKeyHome,
      probe,
    });
    assert.deepEqual(apiKey, { status: "ready", reason: null });
    assert.equal(probeCalls, 0);

    const officialHome = tmpDir();
    const loggedOut = await inspectExecutorAuthReadiness("codex", {
      binPath: "/usr/local/bin/codex",
      env: { HOME: officialHome },
      homeDir: officialHome,
      probe,
    });
    assert.deepEqual(loggedOut, { status: "needs_setup", reason: "auth_expired" });
    assert.equal(probeCalls, 1);

    // Timeout / unknown output fails open as ready.
    const timeoutHome = tmpDir();
    const timedOut = await inspectExecutorAuthReadiness("codex", {
      binPath: "/usr/local/bin/codex",
      env: { HOME: timeoutHome },
      homeDir: timeoutHome,
      probe: async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true }),
    });
    assert.deepEqual(timedOut, { status: "ready", reason: null });
  });

  it("claude honors env API keys and apiKeyHelper without spawning, and marks auth_expired only on loggedIn=false without apiKeySource", async () => {
    let probeCalls = 0;
    const loggedOutProbe = async (): Promise<AuthProbeOutput> => {
      probeCalls += 1;
      return {
        exitCode: 1,
        stdout: JSON.stringify({ loggedIn: false, authMethod: "none", apiKeySource: "none" }),
        stderr: "",
      };
    };

    const envHome = tmpDir();
    for (const extraEnv of [
      { ANTHROPIC_API_KEY: "sk-ant-1" },
      { ANTHROPIC_AUTH_TOKEN: "tok-1" },
      { ANTHROPIC_BASE_URL: "https://proxy.local" },
    ]) {
      const res = await inspectExecutorAuthReadiness("claude", {
        binPath: "/usr/local/bin/claude",
        env: { HOME: envHome, ...extraEnv },
        homeDir: envHome,
        probe: loggedOutProbe,
      });
      assert.deepEqual(res, { status: "ready", reason: null });
    }
    assert.equal(probeCalls, 0);

    // ~/.claude/settings.json apiKeyHelper returns ready without spawning.
    const helperHome = tmpDir();
    fs.mkdirSync(path.join(helperHome, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(helperHome, ".claude", "settings.json"),
      JSON.stringify({ apiKeyHelper: "/usr/local/bin/fetch-key" }),
      "utf8",
    );
    const helperRes = await inspectExecutorAuthReadiness("claude", {
      binPath: "/usr/local/bin/claude",
      env: { HOME: helperHome },
      homeDir: helperHome,
      probe: loggedOutProbe,
    });
    assert.deepEqual(helperRes, { status: "ready", reason: null });
    assert.equal(probeCalls, 0);

    // Explicit loggedIn: false with no apiKeySource -> auth_expired.
    const plainHome = tmpDir();
    const expired = await inspectExecutorAuthReadiness("claude", {
      binPath: "/usr/local/bin/claude",
      env: { HOME: plainHome },
      homeDir: plainHome,
      probe: loggedOutProbe,
    });
    assert.deepEqual(expired, { status: "needs_setup", reason: "auth_expired" });
    assert.equal(probeCalls, 1);

    // loggedIn: false WITH apiKeySource -> ready (no false positive).
    const keySourceHome = tmpDir();
    const withKeySource = await inspectExecutorAuthReadiness("claude", {
      binPath: "/usr/local/bin/claude",
      env: { HOME: keySourceHome },
      homeDir: keySourceHome,
      probe: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ loggedIn: false, apiKeySource: "apiKeyHelper" }),
        stderr: "",
      }),
    });
    assert.deepEqual(withKeySource, { status: "ready", reason: null });

    // Non-JSON / timeout fails open.
    const badJsonHome = tmpDir();
    const badJson = await inspectExecutorAuthReadiness("claude", {
      binPath: "/usr/local/bin/claude",
      env: { HOME: badJsonHome },
      homeDir: badJsonHome,
      probe: async () => ({ exitCode: 1, stdout: "error: unknown flag", stderr: "" }),
    });
    assert.deepEqual(badJson, { status: "ready", reason: null });
  });

  it("agy fails open on transient TLS/EOF errors, caches 5m, deduplicates single-flight, and supports passive auth_expired marking", async () => {
    let clockMs = 10_000;
    const home = tmpDir();

    // 1. Transient TLS/EOF error fails open as ready.
    const transientRes = await inspectExecutorAuthReadiness("agy", {
      binPath: "/usr/local/bin/agy",
      env: { HOME: home },
      homeDir: home,
      now: () => clockMs,
      probe: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: 'Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
      }),
    });
    assert.deepEqual(transientRes, { status: "ready", reason: null });

    // 2. Cached for 5 minutes; concurrent single-flight collapses into 1 probe.
    invalidateExecutorAuthReadiness("agy");
    let probeCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowProbe = async (): Promise<AuthProbeOutput> => {
      probeCalls += 1;
      await gate;
      return { exitCode: 1, stdout: "", stderr: "Not signed in. Run `agy login`." };
    };
    const [a, b] = await Promise.all([
      inspectExecutorAuthReadiness("agy", {
        binPath: "/usr/local/bin/agy",
        env: { HOME: home },
        homeDir: home,
        now: () => clockMs,
        probe: slowProbe,
      }),
      (() => {
        release();
        return inspectExecutorAuthReadiness("agy", {
          binPath: "/usr/local/bin/agy",
          env: { HOME: home },
          homeDir: home,
          now: () => clockMs,
          probe: slowProbe,
        });
      })(),
    ]);
    assert.equal(probeCalls, 1);
    assert.deepEqual(a, { status: "needs_setup", reason: "auth_expired" });
    assert.deepEqual(b, { status: "needs_setup", reason: "auth_expired" });

    // Within 5m TTL stays cached; past TTL re-probes.
    clockMs += DEFAULT_AUTH_READINESS_TTL_MS - 1_000;
    await inspectExecutorAuthReadiness("agy", {
      binPath: "/usr/local/bin/agy",
      env: { HOME: home },
      homeDir: home,
      now: () => clockMs,
      probe: async () => {
        probeCalls += 1;
        return { exitCode: 0, stdout: "Signed in", stderr: "" };
      },
    });
    assert.equal(probeCalls, 1);

    clockMs += 2_000;
    const refreshed = await inspectExecutorAuthReadiness("agy", {
      binPath: "/usr/local/bin/agy",
      env: { HOME: home },
      homeDir: home,
      now: () => clockMs,
      probe: async () => {
        probeCalls += 1;
        return { exitCode: 0, stdout: "Signed in", stderr: "" };
      },
    });
    assert.equal(probeCalls, 2);
    assert.deepEqual(refreshed, { status: "ready", reason: null });

    // 3. Passive runtime marking overrides cached ready until invalidated.
    markExecutorAuthExpired("agy");
    assert.equal(isExecutorAuthMarkedExpired("agy"), true);
    const passive = await inspectExecutorAuthReadiness("agy", {
      binPath: "/usr/local/bin/agy",
      env: { HOME: home },
      homeDir: home,
      now: () => clockMs,
      probe: async () => {
        probeCalls += 1;
        return { exitCode: 0, stdout: "Signed in", stderr: "" };
      },
    });
    assert.deepEqual(passive, { status: "needs_setup", reason: "auth_expired" });
    assert.equal(probeCalls, 2);

    invalidateExecutorAuthReadiness("agy");
    assert.equal(isExecutorAuthMarkedExpired("agy"), false);
  });
});
