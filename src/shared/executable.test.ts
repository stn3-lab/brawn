import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_PATHEXT,
  clearWindowsRegistryPathCache,
  executableNames,
  expandWindowsEnvRefs,
  fallbackBinaryDirs,
  findExecutableInPath,
  mergeWindowsPathEntries,
  parseWindowsRegQueryPath,
  pathSearchDirs,
  readWindowsRegistryPath,
  setWindowsRegistryPathReader,
  stripPathQuotes,
  windowsExecutableNames,
  withLiveWindowsPath,
} from "./executable";

function tmp(prefix = "brawn-exec-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("windowsExecutableNames follows PATHEXT order and skips the bare name", () => {
  assert.deepEqual(
    windowsExecutableNames("dsh", undefined),
    DEFAULT_PATHEXT.split(";").map((extension) => `dsh${extension}`),
  );
  assert.deepEqual(windowsExecutableNames("claude", ".EXE;.CMD"), [
    "claude.EXE",
    "claude.CMD",
  ]);
  // A command that already carries an extension is used as-is.
  assert.deepEqual(windowsExecutableNames("codex.exe", ".COM;.EXE"), ["codex.exe"]);
  // Lower-case PATHEXT entries are honoured without duplicating names.
  assert.deepEqual(windowsExecutableNames("node", ".exe;.cmd"), ["node.exe", "node.cmd"]);
  assert.deepEqual(executableNames("node", "win32", { PATHEXT: ".EXE" }), ["node.EXE"]);
  assert.deepEqual(executableNames("node", "linux", {}), ["node"]);
  // An explicit extensionless entry is the only way a bare file is considered.
  assert.deepEqual(windowsExecutableNames("tool", ".;.CMD"), ["tool", "tool.CMD"]);
});

test("Windows discovery prefers claude.cmd over the sibling extensionless npm script", () => {
  const npmDir = "C:\\Users\\alice\\AppData\\Roaming\\npm";
  const posixScript = `${npmDir}\\claude`;
  const cmdShim = `${npmDir}\\claude.cmd`;
  const seen: string[] = [];
  const found = findExecutableInPath("claude", { PATH: npmDir }, {
    platform: "win32",
    homeDir: "C:\\Users\\alice",
    probe: (candidate) => {
      seen.push(candidate);
      return candidate === posixScript || candidate === cmdShim;
    },
  });
  assert.equal(found, cmdShim);
  assert.ok(seen.includes(cmdShim));
  assert.ok(!seen.includes(posixScript));
});

test("stripPathQuotes removes only surrounding double quotes", () => {
  assert.equal(stripPathQuotes('  "C:\\Program Files\\nodejs"  '), "C:\\Program Files\\nodejs");
  assert.equal(stripPathQuotes("C:\\Tools"), "C:\\Tools");
  assert.equal(stripPathQuotes('"C:\\Tools'), '"C:\\Tools');
});

test("pathSearchDirs splits Windows PATH with semicolons and unquotes entries", () => {
  const env = {
    PATH: '"C:\\Program Files\\nodejs";C:\\Tools;;"D:\\Apps\\bin"',
    APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
    USERPROFILE: "C:\\Users\\alice",
  };
  const dirs = pathSearchDirs(env, "win32", "C:\\Users\\alice");
  assert.deepEqual(dirs.slice(0, 3), [
    "C:\\Program Files\\nodejs",
    "C:\\Tools",
    "D:\\Apps\\bin",
  ]);
  assert.ok(dirs.includes("C:\\Users\\alice\\AppData\\Roaming\\npm"));
  assert.ok(dirs.includes("C:\\Users\\alice\\AppData\\Local\\Programs"));
  assert.ok(dirs.includes("C:\\Users\\alice\\.local\\bin"));
  assert.ok(dirs.includes("C:\\Users\\alice\\.claude\\local"));
  assert.ok(!dirs.includes(""));
});

test("pathSearchDirs splits POSIX PATH and appends GUI fallbacks", () => {
  const home = "/home/alice";
  const dirs = pathSearchDirs({ PATH: "/usr/bin:/opt/x y/bin" }, "linux", home);
  assert.deepEqual(dirs.slice(0, 2), ["/usr/bin", "/opt/x y/bin"]);
  assert.ok(dirs.includes("/opt/homebrew/bin"));
  assert.ok(dirs.includes("/usr/local/bin"));
  assert.ok(dirs.includes("/home/alice/.local/bin"));
  assert.ok(dirs.includes("/home/alice/.npm-global/bin"));
  assert.ok(dirs.includes("/home/alice/.volta/bin"));
  assert.ok(dirs.includes("/home/alice/.asdf/shims"));
  assert.ok(dirs.includes("/home/alice/.mise/shims"));
});

test("path fallbacks include an active nvm node bin directory", () => {
  const home = tmp();
  try {
    const bin = path.join(home, ".nvm", "versions", "node", "v22.1.0", "bin");
    fs.mkdirSync(bin, { recursive: true });
    const dirs = pathSearchDirs({ PATH: "/usr/bin" }, process.platform, home);
    assert.ok(dirs.includes(bin));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("path fallbacks can be disabled for isolated hosts", () => {
  const env = { PATH: "C:\\Tools", BRAWN_DISABLE_PATH_FALLBACKS: "1" };
  assert.deepEqual(pathSearchDirs(env, "win32", "C:\\Users\\alice"), ["C:\\Tools"]);
});

test("fallbackBinaryDirs includes Windows and POSIX user locations", () => {
  const dirs = fallbackBinaryDirs(
    { APPDATA: "C:\\Roaming", LOCALAPPDATA: "C:\\Local", USERPROFILE: "C:\\Users\\alice" },
    "win32",
    "C:\\Users\\alice",
  );
  assert.ok(dirs.includes("C:\\Roaming\\npm"));
  assert.ok(dirs.includes("C:\\Local\\Programs"));
  assert.ok(dirs.includes("/opt/homebrew/bin"));
  assert.ok(dirs.includes("/usr/local/bin"));
});

test("findExecutableInPath honours PATHEXT and quoted PATH entries", () => {
  const seen: string[] = [];
  const env = {
    PATH: '"C:\\Program Files\\nodejs";C:\\Tools',
    PATHEXT: ".EXE;.CMD",
  };
  const target = "C:\\Tools\\claude.CMD";
  const found = findExecutableInPath("claude", env, {
    platform: "win32",
    homeDir: "C:\\Users\\alice",
    probe: (candidate) => {
      seen.push(candidate);
      return candidate === target;
    },
  });
  assert.equal(found, target);
  assert.ok(seen.includes("C:\\Program Files\\nodejs\\claude.EXE"));
  assert.ok(seen.includes("C:\\Program Files\\nodejs\\claude.CMD"));
  assert.ok(seen.indexOf("C:\\Program Files\\nodejs\\claude.EXE") < seen.indexOf(target));
});

test("findExecutableInPath discovers executables in a GUI fallback directory", () => {
  const home = tmp();
  try {
    const bin = path.join(home, ".local", "bin");
    fs.mkdirSync(bin, { recursive: true });
    const isWin = process.platform === "win32";
    const executable = path.join(bin, isWin ? "brawn-fallback-probe.CMD" : "brawn-fallback-probe");
    fs.writeFileSync(
      executable,
      isWin ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n",
      isWin ? undefined : { mode: 0o755 },
    );
    if (!isWin) {
      fs.chmodSync(executable, 0o755);
    }
    const found = findExecutableInPath(
      "brawn-fallback-probe",
      isWin ? { PATH: "", USERPROFILE: home } : { PATH: "", HOME: home },
      {
        platform: process.platform,
        homeDir: home,
      },
    );
    assert.equal(
      isWin ? found?.toLowerCase() : found,
      isWin ? executable.toLowerCase() : executable,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fallbackBinaryDirs covers Windows and macOS agy + package-manager bin dirs", () => {
  const winDirs = fallbackBinaryDirs(
    {
      APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      USERPROFILE: "C:\\Users\\alice",
      ProgramFiles: "C:\\Program Files",
      NVM_SYMLINK: "C:\\nvm4w\\nodejs",
    },
    "win32",
    "C:\\Users\\alice",
  );
  for (const expected of [
    "C:\\Users\\alice\\AppData\\Roaming\\npm",
    "C:\\Users\\alice\\AppData\\Local\\pnpm",
    "C:\\Users\\alice\\.bun\\bin",
    "C:\\Users\\alice\\.cargo\\bin",
    "C:\\Users\\alice\\scoop\\shims",
    "C:\\Users\\alice\\AppData\\Local\\Volta\\bin",
    "C:\\nvm4w\\nodejs",
    "C:\\Users\\alice\\AppData\\Local\\Programs\\nodejs",
    "C:\\Program Files\\nodejs",
    "C:\\Users\\alice\\AppData\\Local\\Programs\\Git\\cmd",
    "C:\\Program Files\\Git\\cmd",
    "C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity\\bin",
    "C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\bin",
    "C:\\Users\\alice\\.antigravity\\bin",
    "C:\\Users\\alice\\.gemini\\antigravity\\bin",
  ]) {
    assert.ok(winDirs.includes(expected), `missing win32 fallback dir: ${expected}`);
  }

  const macDirs = fallbackBinaryDirs({}, "darwin", "/Users/alice");
  for (const expected of [
    "/Applications/Antigravity.app/Contents/Resources/app/bin",
    "/Users/alice/Applications/Antigravity.app/Contents/Resources/app/bin",
    "/Users/alice/.antigravity/bin",
    "/Users/alice/.gemini/antigravity/bin",
    "/Users/alice/.bun/bin",
    "/Users/alice/.cargo/bin",
    "/Users/alice/Library/pnpm",
  ]) {
    assert.ok(macDirs.includes(expected), `missing darwin fallback dir: ${expected}`);
  }
});

test("parseWindowsRegQueryPath and expandWindowsEnvRefs handle REG_EXPAND_SZ safely", () => {
  const regOutput = [
    "",
    "HKEY_CURRENT_USER\\Environment",
    "    Path    REG_EXPAND_SZ    %LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin;%APPDATA%\\npm;%PATH%;%UNKNOWN_VAR%\\bin",
    "",
  ].join("\r\n");
  const parsed = parseWindowsRegQueryPath(regOutput);
  assert.equal(
    parsed,
    "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin;%APPDATA%\\npm;%PATH%;%UNKNOWN_VAR%\\bin",
  );
  assert.equal(
    parseWindowsRegQueryPath("HKEY_LOCAL_MACHINE\\...\r\n    Path    REG_SZ    C:\\Program Files\\nodejs\r\n"),
    "C:\\Program Files\\nodejs",
  );

  const expanded = expandWindowsEnvRefs(parsed, {
    USERPROFILE: "C:\\Users\\san-x",
    PATH: "C:\\Windows\\System32",
  });
  assert.equal(
    expanded,
    "C:\\Users\\san-x\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin;C:\\Users\\san-x\\AppData\\Roaming\\npm;%PATH%;%UNKNOWN_VAR%\\bin",
  );
});

test("live Windows Registry PATH refresh merges, caches, clears on forceRefresh, and respects guards", () => {
  let reads = 0;
  let userReg = "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin";
  let machineReg = "C:\\Program Files\\nodejs;C:\\Windows\\System32";
  setWindowsRegistryPathReader(() => {
    reads += 1;
    return { user: userReg, machine: machineReg };
  });
  try {
    const baseEnv = {
      Path: "C:\\Windows\\System32",
      USERPROFILE: "C:\\Users\\san-x",
      LOCALAPPDATA: "C:\\Users\\san-x\\AppData\\Local",
    };

    // Guard invariants: never hit Registry on non-win32, fallbacks: false, or BRAWN_DISABLE_PATH_FALLBACKS=1.
    assert.equal(withLiveWindowsPath(baseEnv, { platform: "darwin" }), baseEnv);
    assert.equal(withLiveWindowsPath(baseEnv, { platform: "win32", fallbacks: false }), baseEnv);
    const disabledEnv = { ...baseEnv, BRAWN_DISABLE_PATH_FALLBACKS: "1" };
    assert.equal(withLiveWindowsPath(disabledEnv, { platform: "win32" }), disabledEnv);
    assert.equal(reads, 0);

    // First win32 merge reads Registry, expands %LOCALAPPDATA%, deduplicates System32, and preserves `Path` key casing.
    const t0 = Date.now() - 2_000;
    const merged = withLiveWindowsPath(baseEnv, { platform: "win32", now: () => t0 });
    assert.equal(reads, 1);
    assert.equal("PATH" in merged, false, "must not duplicate Path and PATH keys");
    assert.equal(
      merged.Path,
      [
        "C:\\Windows\\System32",
        "C:\\Users\\san-x\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin",
        "C:\\Program Files\\nodejs",
      ].join(";"),
    );

    // Cached within TTL; forceRefresh re-reads and sees newly installed Git/Claude.
    userReg = "%APPDATA%\\npm";
    machineReg = "C:\\Program Files\\nodejs;C:\\Program Files\\Git\\cmd";
    const cached = withLiveWindowsPath(baseEnv, { platform: "win32", now: () => t0 + 1_000 });
    assert.equal(reads, 1);
    assert.equal(cached.Path, merged.Path);

    const refreshed = withLiveWindowsPath(baseEnv, {
      platform: "win32",
      forceRefresh: true,
      now: () => t0 + 1_000,
    });
    assert.equal(reads, 2);
    assert.ok(refreshed.Path?.includes("C:\\Users\\san-x\\AppData\\Roaming\\npm"));
    assert.ok(refreshed.Path?.includes("C:\\Program Files\\Git\\cmd"));

    // findExecutableInPath discovers newly registered CLI without restarting host (using warm cache).
    const found = findExecutableInPath("claude", baseEnv, {
      platform: "win32",
      homeDir: "C:\\Users\\san-x",
      probe: (candidate) =>
        candidate === "C:\\Users\\san-x\\AppData\\Roaming\\npm\\claude.cmd",
    });
    assert.equal(found, "C:\\Users\\san-x\\AppData\\Roaming\\npm\\claude.cmd");
    assert.equal(reads, 2);

    clearWindowsRegistryPathCache();
    assert.deepEqual(
      readWindowsRegistryPath(baseEnv, { platform: "win32", now: () => t0 + 1_000 }),
      { user: userReg, machine: machineReg },
    );
    assert.equal(reads, 3);

    assert.equal(
      mergeWindowsPathEntries('"C:\\Tools";C:\\Windows\\System32', { user: "c:\\tools;C:\\New", machine: "" }, {}),
      "C:\\Tools;C:\\Windows\\System32;C:\\New",
    );
  } finally {
    setWindowsRegistryPathReader(null);
  }
});
