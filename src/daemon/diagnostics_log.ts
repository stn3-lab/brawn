// Local-only Daemon Black-Box Diagnostics log, per-PID abnormal-exit markers,
// bounded tail reader, diagnostic bundle formatter, and safe logs-folder opener.
//
// All persisted lines and returned diagnostic text pass through home-path,
// credential, API-key, hex-token, and URL-query scrubbing. Nothing leaves the
// local machine.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  formatHostDiagnostics,
  redactHomePath,
  sanitizeDiagnosticText,
  type CockpitDoctorWire,
} from "../cockpit/doctor";
import type { CockpitBuildInfoWire } from "../../shared/contracts/cockpit";
import { applyPrivateDirMode, applyPrivateFileMode, isPidAlive, readTailBytes } from "../shared/utils";
import type { DaemonMode } from "./types";

const LOGS_DIR_NAME = "logs";
const DAEMON_LOG_FILE = "daemon.log";
const DAEMON_OLD_LOG_FILE = "daemon.old.log";
const RUN_MARKER_RE = /^daemon\.(\d+)\.run$/;
const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024;
const DEFAULT_TAIL_MAX_LINES = 80;
const DEFAULT_TAIL_MAX_BYTES = 16 * 1024;
const MAX_SINGLE_LINE_CHARS = 2_048;

const EXTRA_AUTH_HEADER_RE =
  /(?<![A-Za-z0-9_-])(["']?)(x-brawn-token|x-antigravity-[a-z0-9_-]*token|x-api-key|x-auth-token|set[_-]?cookie|cookie)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\r\n;,}"']+)/gi;
const AUTH_SCHEME_TOKEN_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const API_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{10,}|xox[baprs]-[0-9A-Za-z-]{8,})\b/g;
const HEX_TOKEN_RE = /\b[0-9a-f]{32,}\b/gi;
const QUERY_SECRET_RE =
  /([?&](?:[a-z0-9_.-]*(?:token|csrf|secret|key|auth|pass|sig)[a-z0-9_.-]*)=)[^&#\s"'<>]+/gi;
const BARE_CSRF_RE =
  /(\bcsrf\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}"'<>]+)/gi;

export interface DaemonRunMarker {
  pid: number;
  started_at: string;
  version: string;
  mode: DaemonMode | string;
}

export interface DiagnosticsLogOptions {
  stateDir: string;
  pid?: number;
  version?: string;
  mode?: DaemonMode | string;
  maxBytes?: number;
  homeDir?: string | null;
  platform?: NodeJS.Platform;
  isPidAlive?: (pid: number) => boolean;
  now?: () => Date;
}

export interface DiagnosticsLogger {
  readonly logDir: string;
  readonly logPath: string;
  readonly abnormalExits: readonly DaemonRunMarker[];
  log(category: string, message: string): void;
  readTail(options?: { maxLines?: number; maxBytes?: number }): string[];
  close(reason?: string): void;
}

export type LogsDirOpener = (dir: string) => boolean | void;

export function logsDirPath(stateDir: string): string {
  return path.join(stateDir, LOGS_DIR_NAME);
}

/** Ensure `<stateDir>/logs` exists with private (0o700) permissions. */
export function ensureLogsDir(stateDir: string): string {
  const dir = logsDirPath(stateDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  applyPrivateDirMode(dir);
  return dir;
}

export interface ScrubOptions {
  homeDir?: string | null;
  platform?: NodeJS.Platform;
}

/** Scrub a single line of diagnostic text (paths, tokens, keys, URL secrets). */
export function scrubDiagnosticLine(
  value: string,
  options: ScrubOptions = {},
): string {
  const homeDir = options.homeDir !== undefined ? options.homeDir : os.homedir();
  const platform = options.platform ?? process.platform;
  const collapsed = String(value ?? "").replace(/[\r\n]+/g, " ").trimEnd();
  const queryScrubbed = collapsed.replace(QUERY_SECRET_RE, "$1<redacted>");
  const base = sanitizeDiagnosticText(
    redactHomePath(queryScrubbed, homeDir, platform),
    homeDir,
    platform,
  );
  const scrubbed = base
    .replace(
      EXTRA_AUTH_HEADER_RE,
      (_match, keyQuote: string, key: string, sep: string, value: string) => {
        const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
        return `${keyQuote}${key}${keyQuote}${sep}${quote}<redacted>${quote}`;
      },
    )
    .replace(AUTH_SCHEME_TOKEN_RE, "$1 <redacted>")
    .replace(QUERY_SECRET_RE, "$1<redacted>")
    .replace(BARE_CSRF_RE, "$1<redacted>")
    .replace(API_KEY_RE, "<redacted>")
    .replace(HEX_TOKEN_RE, "<redacted>");
  if (scrubbed.length > MAX_SINGLE_LINE_CHARS) {
    return `${scrubbed.slice(0, MAX_SINGLE_LINE_CHARS - 1)}…`;
  }
  return scrubbed;
}

/** Scrub multi-line diagnostic text line by line while preserving line breaks. */
export function scrubDiagnosticText(
  value: string,
  options: ScrubOptions = {},
): string {
  return String(value ?? "")
    .split(/\r?\n/)
    .map((line) => scrubDiagnosticLine(line, options))
    .join("\n");
}

function appendLogLine(
  stateDir: string,
  line: string,
  maxBytes: number,
  scrubOptions: ScrubOptions,
): void {
  const dir = ensureLogsDir(stateDir);
  const logFile = path.join(dir, DAEMON_LOG_FILE);
  const oldFile = path.join(dir, DAEMON_OLD_LOG_FILE);
  const entry = `${scrubDiagnosticLine(line, scrubOptions)}\n`;
  const entryBytes = Buffer.byteLength(entry, "utf8");
  const limit = Math.max(128, Math.trunc(maxBytes));
  try {
    const stat = fs.statSync(logFile);
    if (stat.size > 0 && stat.size + entryBytes > limit) {
      try {
        fs.rmSync(oldFile, { force: true });
      } catch {
        // Best-effort cleanup before rotation.
      }
      fs.renameSync(logFile, oldFile);
      applyPrivateFileMode(oldFile);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      // Best-effort rotation; still append the line.
    }
  }
  fs.appendFileSync(logFile, entry, { encoding: "utf8", mode: 0o600 });
  applyPrivateFileMode(logFile);
}

function parseRunMarker(filePath: string, fallbackPid: number): DaemonRunMarker {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const pid =
      typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0
        ? raw.pid
        : fallbackPid;
    const startedAt =
      typeof raw.started_at === "string" && raw.started_at.trim()
        ? raw.started_at.trim()
        : "unknown";
    const version =
      typeof raw.version === "string" && raw.version.trim()
        ? raw.version.trim()
        : "unknown";
    const mode =
      typeof raw.mode === "string" && raw.mode.trim()
        ? raw.mode.trim()
        : "unknown";
    return { pid, started_at: startedAt, version, mode };
  } catch {
    return {
      pid: fallbackPid,
      started_at: "unknown",
      version: "unknown",
      mode: "unknown",
    };
  }
}

function writeRunMarker(dir: string, marker: DaemonRunMarker): string {
  const markerPath = path.join(dir, `daemon.${marker.pid}.run`);
  fs.writeFileSync(markerPath, `${JSON.stringify(marker)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  applyPrivateFileMode(markerPath);
  return markerPath;
}

/**
 * Read bounded, scrubbed recent lines from `<stateDir>/logs/daemon.log`.
 *
 * Defaults to at most 80 lines and 16 KiB total UTF-8 bytes.
 */
export function readDiagnosticsLogTail(
  stateDir: string,
  options: {
    maxLines?: number;
    maxBytes?: number;
    homeDir?: string | null;
    platform?: NodeJS.Platform;
  } = {},
): string[] {
  const maxLines = Math.max(1, Math.trunc(options.maxLines ?? DEFAULT_TAIL_MAX_LINES));
  const maxBytes = Math.max(64, Math.trunc(options.maxBytes ?? DEFAULT_TAIL_MAX_BYTES));
  const logFile = path.join(logsDirPath(stateDir), DAEMON_LOG_FILE);
  const readWindow = Math.max(maxBytes * 2, 32 * 1024);
  const raw = readTailBytes(logFile, readWindow)?.text ?? "";
  if (!raw) return [];

  const scrubOptions: ScrubOptions = {
    homeDir: options.homeDir,
    platform: options.platform,
  };
  const candidates = raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(-maxLines)
    .map((line) => scrubDiagnosticLine(line, scrubOptions));

  const kept: string[] = [];
  let totalBytes = 0;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    let line = candidates[i]!;
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (totalBytes + separatorBytes + lineBytes > maxBytes) {
      if (kept.length === 0) {
        // Always include at least a truncated slice of the newest line.
        const slice = Buffer.from(line, "utf8").subarray(0, maxBytes).toString("utf8");
        kept.push(slice);
      }
      break;
    }
    kept.push(line);
    totalBytes += separatorBytes + lineBytes;
  }
  kept.reverse();
  return kept;
}

/** Fail-safe single-entry append to `<stateDir>/logs/daemon.log` (never throws). */
export function appendDiagnosticRecord(
  stateDir: string,
  category: string,
  message: string,
  options: ScrubOptions & { maxBytes?: number; now?: () => Date } = {},
): void {
  const stamp = (options.now ?? (() => new Date()))().toISOString();
  const safeCategory = String(category || "daemon").replace(/[^a-zA-Z0-9._-]/g, "_");
  try {
    appendLogLine(
      stateDir,
      `${stamp} [${safeCategory}] ${message}`,
      options.maxBytes ?? DEFAULT_MAX_LOG_BYTES,
      options,
    );
  } catch {
    // Diagnostics logging is strictly best-effort and must never throw.
  }
}

/**
 * Initialize `<stateDir>/logs/`, detect dead-PID `daemon.<pid>.run` markers,
 * record `abnormal_exit` entries, write our own run marker, and return a logger.
 */
export function openDiagnosticsLog(
  options: DiagnosticsLogOptions,
): DiagnosticsLogger {
  const stateDir = options.stateDir;
  const pid = options.pid ?? process.pid;
  const version = options.version ?? "unknown";
  const mode = options.mode ?? "standalone";
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  const alive = options.isPidAlive ?? isPidAlive;
  const now = options.now ?? (() => new Date());
  const scrubOptions: ScrubOptions = {
    homeDir: options.homeDir,
    platform: options.platform,
  };

  const logDir = ensureLogsDir(stateDir);
  const logPath = path.join(logDir, DAEMON_LOG_FILE);
  const abnormalExits: DaemonRunMarker[] = [];

  const writeEntry = (category: string, message: string): void => {
    const stamp = now().toISOString();
    const safeCategory = String(category || "daemon").replace(/[^a-zA-Z0-9._-]/g, "_");
    try {
      appendLogLine(
        stateDir,
        `${stamp} [${safeCategory}] ${message}`,
        maxBytes,
        scrubOptions,
      );
    } catch {
      // Diagnostics logging is strictly best-effort and must never crash the daemon.
    }
  };

  // Detect leftover run markers whose PID is no longer alive.
  try {
    const entries = fs.readdirSync(logDir).sort();
    for (const name of entries) {
      const match = RUN_MARKER_RE.exec(name);
      if (!match) continue;
      const markerPid = Number.parseInt(match[1]!, 10);
      if (!Number.isInteger(markerPid) || markerPid <= 0) continue;
      if (markerPid === pid) continue;
      if (alive(markerPid)) continue;
      const markerFile = path.join(logDir, name);
      const marker = parseRunMarker(markerFile, markerPid);
      abnormalExits.push(marker);
      writeEntry(
        "abnormal_exit",
        `pid=${marker.pid} mode=${marker.mode} version=${marker.version} started_at=${marker.started_at}`,
      );
      try {
        fs.rmSync(markerFile, { force: true });
      } catch {
        // Best-effort stale marker cleanup.
      }
    }
  } catch {
    // Ignore directory scan errors; marker creation below is still attempted.
  }

  let ownMarkerPath: string | null = null;
  try {
    ownMarkerPath = writeRunMarker(logDir, {
      pid,
      started_at: now().toISOString(),
      version,
      mode,
    });
  } catch {
    ownMarkerPath = null;
  }

  let closed = false;
  return {
    logDir,
    logPath,
    abnormalExits,
    log: (category: string, message: string) => {
      writeEntry(category, message);
    },
    readTail: (tailOptions) =>
      readDiagnosticsLogTail(stateDir, {
        ...tailOptions,
        homeDir: options.homeDir,
        platform: options.platform,
      }),
    close: (reason = "shutdown") => {
      if (closed) return;
      closed = true;
      writeEntry("daemon", `stop pid=${pid} mode=${mode} reason=${reason}`);
      if (ownMarkerPath) {
        try {
          fs.rmSync(ownMarkerPath, { force: true });
        } catch {
          // Best-effort marker removal on shutdown.
        }
      }
    },
  };
}

export interface DiagnosticJobFailure {
  job_id: string;
  executor: string;
  status: string;
  exit_code: number | null;
  reason: string | null;
  finished_at: string | null;
  stderr_tail?: string | null;
  stdout_tail?: string | null;
}

export interface DiagnosticWakeAudit {
  job_id: string;
  status: string;
  verified: boolean;
  verification: string;
  attempts: number;
  resolution_reason: string | null;
  last_error: string | null;
  exhausted: boolean;
}

/** Combine environment doctor report, abnormal-exit notes, failed jobs, wake audits, and scrubbed daemon log tail. */
export function formatDiagnosticsBundle(input: {
  doctor: CockpitDoctorWire | null | undefined;
  buildInfo: CockpitBuildInfoWire | null | undefined;
  abnormalExits: readonly DaemonRunMarker[];
  tailLines: readonly string[];
  recentFailures?: readonly DiagnosticJobFailure[];
  recentWakeAudits?: readonly DiagnosticWakeAudit[];
  homeDir?: string | null;
  platform?: NodeJS.Platform;
}): string {
  const scrubOptions: ScrubOptions = {
    homeDir: input.homeDir,
    platform: input.platform,
  };
  const sections: string[] = [
    formatHostDiagnostics(input.doctor, input.buildInfo).trimEnd(),
  ];

  if (input.abnormalExits.length > 0) {
    const exitLines = [
      "### Abnormal Exits",
      "",
      ...input.abnormalExits.map(
        (entry) =>
          `- Previous daemon exited abnormally: pid=${entry.pid} · mode=${entry.mode} · version=${entry.version} · started_at=${entry.started_at}`,
      ),
    ];
    sections.push(exitLines.join("\n"));
  }

  const failures = input.recentFailures ?? [];
  if (failures.length > 0) {
    const failureLines: string[] = ["### Recent Failed / Interrupted Tasks", ""];
    for (const item of failures) {
      const code = item.exit_code !== null ? ` · exit=${item.exit_code}` : "";
      const reason = item.reason ? ` · reason=${scrubDiagnosticLine(item.reason, scrubOptions).slice(0, 180)}` : "";
      const finished = item.finished_at ? ` · at=${item.finished_at}` : "";
      failureLines.push(`- **${item.job_id}** (${item.executor}) · ${item.status}${code}${reason}${finished}`);
      const stderrTail = item.stderr_tail ? scrubDiagnosticText(item.stderr_tail, scrubOptions).trim() : "";
      if (stderrTail) {
        failureLines.push(`  - stderr: \`${stderrTail.replace(/\s+/g, " ").slice(0, 320)}\``);
      }
      const stdoutTail = item.stdout_tail ? scrubDiagnosticText(item.stdout_tail, scrubOptions).trim() : "";
      if (stdoutTail) {
        failureLines.push(`  - stdout: \`${stdoutTail.replace(/\s+/g, " ").slice(0, 320)}\``);
      }
    }
    sections.push(failureLines.join("\n"));
  }

  const wakes = input.recentWakeAudits ?? [];
  if (wakes.length > 0) {
    const wakeLines: string[] = ["### Recent Wake Delivery Audits", ""];
    for (const item of wakes) {
      const parts = [
        `verified=${item.verified}`,
        `verification=${scrubDiagnosticLine(item.verification || "unknown", scrubOptions)}`,
        `attempts=${item.attempts}`,
      ];
      if (item.resolution_reason) {
        parts.push(`route=${scrubDiagnosticLine(item.resolution_reason, scrubOptions)}`);
      }
      if (item.exhausted) {
        parts.push("exhausted=true");
      }
      if (item.last_error) {
        parts.push(`error=${scrubDiagnosticLine(item.last_error, scrubOptions).slice(0, 180)}`);
      }
      wakeLines.push(`- **${item.job_id}** (${item.status}) · ${parts.join(" · ")}`);
    }
    sections.push(wakeLines.join("\n"));
  }

  const scrubbedTail = input.tailLines
    .map((line) => scrubDiagnosticLine(line, scrubOptions))
    .filter((line) => line.length > 0);
  sections.push(
    [
      "### Recent Daemon Logs",
      "",
      "```text",
      scrubbedTail.length > 0 ? scrubbedTail.join("\n") : "(no recent daemon logs)",
      "```",
    ].join("\n"),
  );

  return `${scrubDiagnosticText(sections.join("\n\n"), scrubOptions)}\n`;
}

/** Platform command to open a local directory in the OS file manager. */
export function logsOpenCommand(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "darwin") {
    return { command: "open", args: [dir] };
  }
  if (platform === "win32") {
    return { command: "explorer", args: [dir] };
  }
  return { command: "xdg-open", args: [dir] };
}

/** Open a fixed local directory in the OS file manager without blocking. */
export function openDirectoryInFileManager(
  dir: string,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: typeof spawn = spawn,
): boolean {
  const { command, args } = logsOpenCommand(dir, platform);
  try {
    const child = spawnImpl(command, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}
