// Cross-platform npm invocation helper (Windows-safe without shell: true).

import { spawnSync } from "node:child_process";

export function npmInvocation(args, env = process.env) {
  if (process.platform !== "win32") return { command: "npm", args };
  const execPath = env.npm_execpath;
  if (execPath && /\.(?:c?js|mjs)$/i.test(execPath)) {
    return { command: process.execPath, args: [execPath, ...args] };
  }
  return {
    command: env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", "npm.cmd", ...args],
  };
}

export function spawnNpmSync(args, options = {}) {
  const invocation = npmInvocation(args, options.env ?? process.env);
  return spawnSync(invocation.command, invocation.args, {
    ...options,
    shell: false,
  });
}
