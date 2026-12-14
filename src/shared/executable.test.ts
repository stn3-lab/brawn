import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_PATHEXT,
  executableNames,
  fallbackBinaryDirs,
  findExecutableInPath,
  pathSearchDirs,
  stripPathQuotes,
  windowsExecutableNames,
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
