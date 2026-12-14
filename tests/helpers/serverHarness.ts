// Shared harness for MCP server unit tests: env sandboxing, JSON-RPC shape
// assertions, job seeding, temp repos, polling and bundled-entrypoint runs.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, spawnSync } from "node:child_process";

import * as jobs from "../../src/jobs/jobs";
import { CockpitHarness } from "./cockpitHarness";
import { safeRealpath } from "../../src/shared/utils";
import { writeFile } from "./fakeCli";

export type Dict = Record<string, any>;

export function tmp(prefix = "brawn-srv-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** macOS `/var` is a symlink to `/private/var`; compare canonical paths. */
export function real(target: string, ...segments: string[]): string {
  return fs.realpathSync.native(path.resolve(target, ...segments));
}

export function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

export async function withEnvAsync<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

export function response(result: Dict | null): Dict {
  assert.ok(result !== null, "expected a JSON-RPC response");
  return result;
}

export function structured(result: Dict | null): Dict {
  const resp = response(result);
  assert.equal(resp.result.isError, false, JSON.stringify(resp.result));
  return resp.result.structuredContent;
}

export function content(result: Dict | null): Dict {
  return JSON.parse(response(result).result.content[0].text);
}

export async function callTool(srv: CockpitHarness, name: string, args: Dict = {}): Promise<Dict> {
  return response(
    await srv.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  );
}

export function writeJob(mgr: jobs.JobManager, meta: Dict, stdout = "", summary = ""): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(mgr.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  fs.writeFileSync(stdoutPath, stdout, "utf8");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(lastMsgPath, summary, "utf8");
  const now = Date.now() / 1000;
  meta.executor ??= "codex";
  meta.role ??= "implementer";
  meta.mode ??= "workspace_write";
  meta.status ??= "completed";
  meta.created_at ??= now;
  meta.finished_at ??= now;
  meta.exit_code ??= 0;
  meta.session_id ??= null;
  meta.effective_cwd ??= mgr.stateDir;
  meta.stdout_path ??= stdoutPath;
  meta.stderr_path ??= path.join(jobDir, "stderr.log");
  meta.last_msg_path ??= lastMsgPath;
  mgr._save_meta(meta);
}

export async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), "timed out waiting for condition");
}

export function initRepo(root: string, name = "repo"): string {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(git("init").status, 0);
  assert.equal(git("config", "user.email", "test@example.com").status, 0);
  assert.equal(git("config", "user.name", "Tester").status, 0);
  fs.writeFileSync(path.join(repo, "app.txt"), "v1\n", "utf8");
  assert.equal(git("add", "app.txt").status, 0);
  assert.equal(git("commit", "-m", "init").status, 0);
  return repo;
}

export function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/** Run a bundled entrypoint with all stdio captured and hard-cleaned up. */
export async function runEntrypoint(
  args: string[],
  stdin: string,
  env: Record<string, string | undefined> = {},
  timeoutMs = 20000,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    if (env[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = env[key];
    }
  }
  try {
    return await new Promise((resolve, reject) => {
      const child = execFile(
        process.execPath,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          env: process.env,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error && (error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
            reject(new Error(`entrypoint timed out: ${args.join(" ")}`));
            return;
          }
          resolve({ stdout, stderr, code: error ? (error.code as number) ?? null : 0 });
        },
      );
      child.stdin?.on("error", () => {
        // EPIPE is expected when the child exits before consuming stdin.
      });
      child.stdin?.end(stdin);
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}
