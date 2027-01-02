import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  escapeAppleScriptString,
  formatNativeCommand,
  NativeOpenError,
  openExecutorLogin,
  openTaskNative,
  powershellQuote,
  shellQuote,
  type NativeLaunchRequest,
} from "./native_open";
import { rmWithRetry } from "../shared/utils";

test("openTaskNative rejects active tasks with 409 and missing session_id with 400", async () => {
  for (const status of ["running", "queued", "pending", "starting", "in_progress"]) {
    await assert.rejects(
      openTaskNative({
        executor: "claude",
        status,
        session_id: "sess-1",
        project_root: "/tmp/proj",
      }),
      (err: unknown) => err instanceof NativeOpenError && err.status === 409,
    );
  }

  await assert.rejects(
    openTaskNative({
      executor: "claude",
      status: "completed",
      session_id: "   ",
      project_root: "/tmp/proj",
    }),
    (err: unknown) => err instanceof NativeOpenError && err.status === 400,
  );

  await assert.rejects(
    openTaskNative({
      executor: "claude",
      status: "completed",
      session_id: "sess-1\nrm -rf /",
      project_root: "/tmp/proj",
    }),
    (err: unknown) => err instanceof NativeOpenError && err.status === 400,
  );
});

test("openTaskNative builds expected commands for claude, codex, agy, and dsh (tui + desktop)", async () => {
  const baseMeta = {
    status: "completed",
    session_id: "sess-42",
    project_root: "/tmp/proj",
  };

  const claude = await openTaskNative(
    { ...baseMeta, executor: "claude" },
    { mode: "command", platform: "darwin", resolveBin: () => "/usr/local/bin/claude" },
  );
  assert.deepEqual(claude, {
    ok: true,
    launched: false,
    mode: "command",
    executor: "claude",
    session_id: "sess-42",
    cwd: "/tmp/proj",
    worktree_fallback: false,
    command: "/usr/local/bin/claude --resume sess-42",
    launch_target: "command",
  });

  const codex = await openTaskNative(
    { ...baseMeta, executor: "codex" },
    { mode: "command", platform: "darwin", resolveBin: () => "codex" },
  );
  assert.equal(codex.command, "codex resume sess-42");

  const agy = await openTaskNative(
    { ...baseMeta, executor: "agy" },
    { mode: "command", platform: "darwin", resolveBin: () => "agy" },
  );
  assert.equal(agy.command, "agy --conversation sess-42");

  const dshTui = await openTaskNative(
    { ...baseMeta, executor: "dsh" },
    {
      mode: "command",
      platform: "darwin",
      resolveBin: () => "/opt/bin/dsh",
      hasDshTuiProfile: () => true,
    },
  );
  assert.equal(dshTui.command, "/opt/bin/dsh tui --resume sess-42");

  const dshDesktop = await openTaskNative(
    { ...baseMeta, executor: "dsh" },
    {
      mode: "command",
      platform: "darwin",
      resolveBin: () => "/Applications/DeepSeek Harness.app/Contents/Resources/dsh",
      hasDshTuiProfile: () => false,
    },
  );
  assert.equal(
    dshDesktop.command,
    "'/Applications/DeepSeek Harness.app/Contents/Resources/dsh' --profile headless --session-id sess-42",
  );
});

test("openTaskNative prefers existing worktree_path and falls back with worktree_fallback=true", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-native-open-"));
  const wtDir = path.join(dir, "wt-exists");
  const projDir = path.join(dir, "proj");
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  try {
    const kept = await openTaskNative(
      {
        executor: "codex",
        status: "completed",
        session_id: "s-1",
        worktree_path: wtDir,
        project_root: projDir,
      },
      { mode: "command", resolveBin: () => "codex" },
    );
    assert.equal(kept.cwd, wtDir);
    assert.equal(kept.worktree_fallback, false);

    const missing = await openTaskNative(
      {
        executor: "codex",
        status: "completed",
        session_id: "s-1",
        worktree_path: path.join(dir, "wt-deleted"),
        project_root: projDir,
      },
      { mode: "command", resolveBin: () => "codex" },
    );
    assert.equal(missing.cwd, projDir);
    assert.equal(missing.worktree_fallback, true);
  } finally {
    rmWithRetry(dir);
  }
});

test("openTaskNative safely quotes shell args and launches via execFile on macOS", async () => {
  const execCalls: Array<{ file: string; args: readonly string[] }> = [];
  const execFileImpl = (
    file: string,
    args: readonly string[],
    _options: { timeout?: number; windowsHide?: boolean },
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    execCalls.push({ file, args });
    callback(null, "", "");
  };

  const trickySession = `sess'$(whoami)";echo pwn`;
  const trickyCwd = `/tmp/my "repo" 'dir'`;

  const result = await openTaskNative(
    {
      executor: "claude",
      status: "completed",
      session_id: trickySession,
      cwd: trickyCwd,
    },
    {
      mode: "open",
      platform: "darwin",
      terminalApp: "terminal",
      resolveBin: () => "claude",
      execFileImpl,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.launched, true);
  assert.equal(result.launch_target, "terminal");
  assert.equal(result.command, `claude --resume ${shellQuote(trickySession)}`);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].file, "osascript");
  assert.equal(execCalls[0].args[0], "-e");
  const script = execCalls[0].args[1];
  assert.match(script, /tell application "Terminal"/);
  assert.ok(
    script.includes(
      escapeAppleScriptString(
        `cd -- ${shellQuote(trickyCwd)} && ${result.command}`,
      ),
    ),
  );

  // dsh without TUI profile on macOS opens DeepSeek Harness.app directly via `open -a`
  const dshDesktop = await openTaskNative(
    {
      executor: "dsh",
      status: "failed",
      session_id: "dsh-sess-9",
      project_root: "/tmp/proj",
    },
    {
      mode: "open",
      platform: "darwin",
      hasDshTuiProfile: () => false,
      resolveBin: () => "dsh",
      execFileImpl,
    },
  );
  assert.equal(dshDesktop.launched, true);
  assert.equal(dshDesktop.launch_target, "deepseek_harness_app");
  assert.equal(dshDesktop.command, "dsh --profile headless --session-id dsh-sess-9");
  assert.equal(execCalls[1].file, "open");
  assert.deepEqual(execCalls[1].args, ["-a", "DeepSeek Harness"]);

  // iTerm2 launcher via injectable launcher seam
  const requests: NativeLaunchRequest[] = [];
  const iterm = await openTaskNative(
    {
      executor: "dsh",
      status: "completed",
      session_id: "dsh-tui-1",
      project_root: "/tmp/proj",
    },
    {
      mode: "open",
      platform: "darwin",
      terminalApp: "iterm2",
      hasDshTuiProfile: () => true,
      resolveBin: () => "dsh",
      launcher: (req) => {
        requests.push(req);
        return true;
      },
    },
  );
  assert.equal(iterm.launched, true);
  assert.equal(iterm.launch_target, "iterm2");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].file, "osascript");
  assert.match(requests[0].args[1], /tell application "iTerm"/);
});

test("formatNativeCommand emits PowerShell-safe & call operator on win32 and POSIX quoting elsewhere", () => {
  const winDsh =
    "C:\\Users\\san-x\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.CMD";
  assert.equal(
    formatNativeCommand(
      [winDsh, "--profile", "headless", "--session-id", "sess-42"],
      "win32",
    ),
    `& '${winDsh}' --profile headless --session-id sess-42`,
  );

  // Bare command name needs no call operator.
  assert.equal(
    formatNativeCommand(["dsh", "tui", "--resume", "sess-42"], "win32"),
    "dsh tui --resume sess-42",
  );

  // Single quotes are doubled and PowerShell metacharacters stay inside verbatim quotes.
  assert.equal(
    powershellQuote(`sess'$(whoami)";$env:SECRET`),
    `'sess''$(whoami)";$env:SECRET'`,
  );
  assert.equal(
    formatNativeCommand(
      ["C:\\Users\\O'Brien\\bin\\claude.cmd", "--resume", `s'1;$(calc)`],
      "win32",
    ),
    `& 'C:\\Users\\O''Brien\\bin\\claude.cmd' --resume 's''1;$(calc)'`,
  );

  // POSIX platforms keep POSIX single-quote escaping without `& `.
  assert.equal(
    formatNativeCommand(
      ["/Applications/DeepSeek Harness.app/Contents/Resources/dsh", "--session-id", "sess-42"],
      "darwin",
    ),
    `'/Applications/DeepSeek Harness.app/Contents/Resources/dsh' --session-id sess-42`,
  );
});

test("openTaskNative launches DeepSeek Harness.exe and PowerShell sessions on win32", async () => {
  const winEnv = {
    USERPROFILE: "C:\\Users\\san-x",
    LOCALAPPDATA: "C:\\Users\\san-x\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
    BRAWN_DISABLE_PATH_FALLBACKS: "1",
  };
  const winDshBin =
    "C:\\Users\\san-x\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.CMD";
  const localAppExe =
    "C:\\Users\\san-x\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe";
  const programFilesExe =
    "C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe";

  // 1. Desktop app found under %LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe
  const execCalls: Array<{ file: string; args: readonly string[] }> = [];
  const execFileImpl = (
    file: string,
    args: readonly string[],
    _options: { timeout?: number; windowsHide?: boolean },
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    execCalls.push({ file, args });
    callback(null, "", "");
  };

  const dshDesktop = await openTaskNative(
    {
      executor: "dsh",
      status: "completed",
      session_id: "dsh-win-1",
      project_root: "C:\\Users\\san-x\\repo",
    },
    {
      mode: "open",
      platform: "win32",
      env: winEnv,
      homeDir: "C:\\Users\\san-x",
      hasDshTuiProfile: () => false,
      resolveBin: () => winDshBin,
      existsSync: (target) => target === localAppExe,
      execFileImpl,
    },
  );
  assert.equal(dshDesktop.ok, true);
  assert.equal(dshDesktop.launched, true);
  assert.equal(dshDesktop.launch_target, "deepseek_harness_app");
  assert.equal(
    dshDesktop.command,
    `& '${winDshBin}' --profile headless --session-id dsh-win-1`,
  );
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].file, "powershell.exe");
  assert.ok(
    execCalls[0].args[3].includes(`Start-Process -FilePath '${localAppExe}'`),
  );

  // 2. Falls back to %ProgramFiles%\DeepSeek Harness\DeepSeek Harness.exe
  const dshProgramFiles = await openTaskNative(
    {
      executor: "dsh",
      status: "completed",
      session_id: "dsh-win-2",
      project_root: "C:\\Users\\san-x\\repo",
    },
    {
      mode: "open",
      platform: "win32",
      env: winEnv,
      homeDir: "C:\\Users\\san-x",
      hasDshTuiProfile: () => false,
      resolveBin: () => winDshBin,
      existsSync: (target) => target === programFilesExe,
      execFileImpl,
    },
  );
  assert.equal(dshProgramFiles.launched, true);
  assert.equal(dshProgramFiles.launch_target, "deepseek_harness_app");
  assert.ok(
    execCalls[1].args[3].includes(`Start-Process -FilePath '${programFilesExe}'`),
  );

  // 3. When desktop exe is missing, falls back cleanly to copyable PowerShell command
  const dshMissing = await openTaskNative(
    {
      executor: "dsh",
      status: "completed",
      session_id: "dsh-win-3",
      project_root: "C:\\Users\\san-x\\repo",
    },
    {
      mode: "open",
      platform: "win32",
      env: winEnv,
      homeDir: "C:\\Users\\san-x",
      hasDshTuiProfile: () => false,
      resolveBin: () => winDshBin,
      existsSync: () => false,
      execFileImpl,
    },
  );
  assert.equal(dshMissing.launched, false);
  assert.equal(dshMissing.launch_target, "command");
  assert.equal(execCalls.length, 2);

  // 4. CLI session launches PowerShell with Set-Location -LiteralPath and safely quoted command
  const trickyCwd = `C:\\Users\\O'Brien\\my "repo" [1]`;
  const trickySession = `sess'$(whoami)";echo pwn`;
  const cliResult = await openTaskNative(
    {
      executor: "claude",
      status: "completed",
      session_id: trickySession,
      cwd: trickyCwd,
    },
    {
      mode: "open",
      platform: "win32",
      env: winEnv,
      homeDir: "C:\\Users\\san-x",
      resolveBin: () => "C:\\Program Files\\Claude\\claude.cmd",
      execFileImpl,
    },
  );
  assert.equal(cliResult.launched, true);
  assert.equal(cliResult.launch_target, "terminal");
  assert.equal(
    cliResult.command,
    `& 'C:\\Program Files\\Claude\\claude.cmd' --resume 'sess''$(whoami)";echo pwn'`,
  );
  assert.equal(execCalls.length, 3);
  assert.equal(execCalls[2].file, "powershell.exe");
  const startCmd = execCalls[2].args[3];
  const encodedMatch = /'-EncodedCommand', '([A-Za-z0-9+/=]+)'/.exec(startCmd);
  assert.ok(encodedMatch, `expected -EncodedCommand in: ${startCmd}`);
  const decoded = Buffer.from(encodedMatch[1], "base64").toString("utf16le");
  assert.equal(
    decoded,
    `Set-Location -LiteralPath 'C:\\Users\\O''Brien\\my "repo" [1]'; ${cliResult.command}`,
  );
});

test("openExecutorLogin builds login commands and launches cross-platform terminals or DeepSeek Harness app", async () => {
  const agyCmd = await openExecutorLogin("agy", {
    mode: "command",
    platform: "darwin",
    resolveBin: () => "/usr/local/bin/agy",
  });
  assert.deepEqual(agyCmd, {
    ok: true,
    launched: false,
    mode: "command",
    executor: "agy",
    command: "/usr/local/bin/agy login",
    launch_target: "command",
  });

  const claudeCmd = await openExecutorLogin("claude", {
    mode: "command",
    platform: "darwin",
    resolveBin: () => "claude",
  });
  assert.equal(claudeCmd.command, "claude auth login");

  const codexCmd = await openExecutorLogin("codex", {
    mode: "command",
    platform: "darwin",
    resolveBin: () => "codex",
  });
  assert.equal(codexCmd.command, "codex login");

  // macOS iTerm2 launch for agy login
  const macRequests: NativeLaunchRequest[] = [];
  const agyOpen = await openExecutorLogin("agy", {
    mode: "open",
    platform: "darwin",
    terminalApp: "iterm2",
    resolveBin: () => "agy",
    launcher: (req) => {
      macRequests.push(req);
      return true;
    },
  });
  assert.equal(agyOpen.launched, true);
  assert.equal(agyOpen.launch_target, "iterm2");
  assert.equal(macRequests[0].file, "osascript");
  assert.match(macRequests[0].args[1], /tell application "iTerm"/);
  assert.match(macRequests[0].args[1], /agy login/);

  // macOS dsh opens DeepSeek Harness desktop app
  const dshRequests: NativeLaunchRequest[] = [];
  const dshOpen = await openExecutorLogin("dsh", {
    mode: "open",
    platform: "darwin",
    resolveBin: () => "dsh",
    launcher: (req) => {
      dshRequests.push(req);
      return true;
    },
  });
  assert.equal(dshOpen.launched, true);
  assert.equal(dshOpen.launch_target, "deepseek_harness_app");
  assert.equal(dshRequests[0].file, "open");
  assert.deepEqual(dshRequests[0].args, ["-a", "DeepSeek Harness"]);

  // Windows PowerShell launch for claude auth login
  const winRequests: NativeLaunchRequest[] = [];
  const winClaude = await openExecutorLogin("claude", {
    mode: "open",
    platform: "win32",
    resolveBin: () => "claude",
    launcher: (req) => {
      winRequests.push(req);
      return true;
    },
  });
  assert.equal(winClaude.launched, true);
  assert.equal(winClaude.launch_target, "terminal");
  assert.equal(winRequests[0].file, "powershell.exe");

  // Linux falls back cleanly to copyable command
  const linuxCodex = await openExecutorLogin("codex", {
    mode: "open",
    platform: "linux",
    resolveBin: () => "codex",
  });
  assert.equal(linuxCodex.launched, false);
  assert.equal(linuxCodex.launch_target, "command");
  assert.equal(linuxCodex.command, "codex login");

  // Rejects unknown executor or invalid mode
  await assert.rejects(
    openExecutorLogin("unknown", { mode: "open" }),
    (err: unknown) => err instanceof NativeOpenError && err.status === 400,
  );
  await assert.rejects(
    openExecutorLogin("agy", { mode: "bad" as "open" }),
    (err: unknown) => err instanceof NativeOpenError && err.status === 400,
  );
});
