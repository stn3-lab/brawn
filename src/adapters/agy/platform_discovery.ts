// Cross-platform process, listening-port, and Antigravity path discovery.
//
// Every probe is a thin adapter around a pure parser so the platform-specific
// output formats can be exercised on any host. Commands are only a fallback:
// Linux reads `/proc` directly when the usual utilities are unavailable, which
// keeps wake delivery working on minimal containers and WSL images.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

export type DiscoveryPlatform = "darwin" | "linux" | "win32";
export type AddressFamily = "ipv4" | "ipv6";

export interface DiscoveredProcess {
  pid: number;
  command: string | null;
}

export interface ListeningEndpoint {
  port: number;
  pid: number | null;
  family: AddressFamily;
}

export interface ProcTcpSocket {
  port: number;
  inode: string;
  family: AddressFamily;
}

export interface WindowsNetstatEntry extends ListeningEndpoint {
  state: string;
  protocol: string;
  localAddress: string;
  foreignAddress: string;
}

export interface ProbeCommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
  code: string | null;
}

export interface ProbeCommandOptions {
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface SyncSpawnResult {
  status?: number | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: NodeJS.ErrnoException | null;
}

export type SyncSpawn = (
  command: string,
  args: string[],
  options: Record<string, unknown>,
) => SyncSpawnResult;

export type ProbeCommandRunner = (
  command: string,
  args: string[],
  options?: ProbeCommandOptions,
) => ProbeCommandResult;

const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_PROBE_MAX_BUFFER = 1024 * 1024;

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function emptyResult(error: string | null, code: string | null = null): ProbeCommandResult {
  return { ok: false, status: null, stdout: "", stderr: "", error, code };
}

function textOf(value: string | Buffer | null | undefined): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function failureDetail(result: ProbeCommandResult, fallback: string): string {
  return result.error || result.stderr || fallback;
}

/** Build a command runner that always hides the child console on Windows. */
export function createProbeCommandRunner(
  spawnImpl: SyncSpawn = spawnSync as unknown as SyncSpawn,
): ProbeCommandRunner {
  return (command, args, options = {}) => {
    try {
      const result = spawnImpl(command, args, {
        encoding: "utf8",
        timeout: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? DEFAULT_PROBE_MAX_BUFFER,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const error = result.error ?? null;
      return {
        ok: error === null && result.status === 0,
        status: result.status ?? null,
        stdout: textOf(result.stdout),
        stderr: textOf(result.stderr),
        error: error ? error.message : null,
        code: error?.code ?? null,
      };
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      return emptyResult(err.message, err.code ?? null);
    }
  };
}

/** Default probe runner used by every discovery adapter. */
export const runProbeCommand: ProbeCommandRunner = createProbeCommandRunner();

export function resolveDiscoveryPlatform(
  platform: NodeJS.Platform | string = process.platform,
): DiscoveryPlatform {
  if (platform === "darwin" || platform === "win32") return platform;
  return "linux";
}

function joinForPlatform(
  platform: DiscoveryPlatform,
  ...parts: string[]
): string {
  const adapter = platform === "win32" ? path.win32 : path.posix;
  return adapter.join(...parts);
}

export interface AntigravityPathOptions {
  platform?: NodeJS.Platform | string;
  homedir?: string;
  env?: Record<string, string | undefined>;
}

/** Home directory that is always absolute, even when the env omits HOME. */
function homeFor(options: AntigravityPathOptions): string {
  return asString(options.homedir) || os.homedir();
}

/** Antigravity's platform application-data directory. */
export function resolveAntigravityAppDataDir(
  options: AntigravityPathOptions = {},
): string {
  const platform = resolveDiscoveryPlatform(options.platform);
  const home = homeFor(options);
  const env = options.env ?? process.env;
  if (platform === "darwin") {
    return joinForPlatform(
      platform,
      home,
      "Library",
      "Application Support",
      "Antigravity",
    );
  }
  if (platform === "win32") {
    const appData =
      asString(env.APPDATA) ||
      joinForPlatform(platform, home, "AppData", "Roaming");
    return joinForPlatform(platform, appData, "Antigravity");
  }
  const configHome =
    asString(env.XDG_CONFIG_HOME) ||
    joinForPlatform(platform, home, ".config");
  return joinForPlatform(platform, configHome, "Antigravity");
}

/** Antigravity's per-user data root (`~/.gemini/antigravity`). */
export function resolveAntigravityDataDir(
  options: AntigravityPathOptions = {},
): string {
  const platform = resolveDiscoveryPlatform(options.platform);
  return joinForPlatform(platform, homeFor(options), ".gemini", "antigravity");
}

/** Directory holding the language-server hub descriptors. */
export function resolveAntigravityDaemonDir(
  options: AntigravityPathOptions = {},
): string {
  return joinForPlatform(
    resolveDiscoveryPlatform(options.platform),
    resolveAntigravityDataDir(options),
    "daemon",
  );
}

export function isLoopbackHost(host: string): boolean {
  const value = asString(host).toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "127.0.0.1" || value === "::1";
}

const LOOPBACK_URL_HOST_RE =
  /^(\s*)(?:([a-z][a-z0-9+.-]*):\/\/)?(\[::1\]|localhost|::1)(?=[:/?#]|$)/i;

/**
 * Normalize plain-HTTP `localhost` to `127.0.0.1`.
 *
 * Explicit IPv6 loopback is preserved so IPv6-only listeners keep working.
 * HTTPS `localhost` is preserved as well, because the certificate and SNI are
 * issued for that hostname.
 */
export function normalizeLoopbackUrl(value: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return text;
  return text.replace(
    LOOPBACK_URL_HOST_RE,
    (match: string, whitespace: string, scheme: string | undefined, host: string) => {
      if (host.toLowerCase() !== "localhost") return match;
      if (scheme && scheme.toLowerCase() !== "http") return match;
      return `${whitespace}${scheme ? `${scheme}://` : ""}127.0.0.1`;
    },
  );
}

function familyForAddress(address: string): AddressFamily {
  const value = asString(address);
  return value.startsWith("[") || value.includes("::") ? "ipv6" : "ipv4";
}

/** Last numeric component of `host:port`, including `[::1]:port` forms. */
export function portFromAddress(address: string): number | null {
  const value = asString(address);
  if (!value) return null;
  const bracketed = value.match(/^\[[^\]]+\]:(\d+)$/);
  if (bracketed) return positiveInt(bracketed[1]);
  const match = value.match(/:(\d+)$/);
  return match ? positiveInt(match[1]) : null;
}

function endpointKey(entry: ListeningEndpoint): string {
  return `${entry.port}|${entry.pid ?? ""}|${entry.family}`;
}

function dedupeEndpoints(entries: ListeningEndpoint[]): ListeningEndpoint[] {
  const seen = new Set<string>();
  const result: ListeningEndpoint[] = [];
  for (const entry of entries) {
    const key = endpointKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

/** Parse the `LISTEN` rows of `ss -tlpn`. */
export function parseSsListeners(output: string): ListeningEndpoint[] {
  const entries: ListeningEndpoint[] = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^state\b/i.test(trimmed)) continue;
    const tokens = trimmed.split(/\s+/);
    if ((tokens[0] ?? "").toUpperCase() !== "LISTEN") continue;
    const local = tokens[3] ?? "";
    const port = portFromAddress(local);
    if (port === null) continue;
    const family = familyForAddress(local);
    const pids = [...trimmed.matchAll(/\bpid=(\d+)\b/g)]
      .map((match) => positiveInt(match[1]))
      .filter((pid): pid is number => pid !== null);
    if (pids.length === 0) {
      entries.push({ port, pid: null, family });
      continue;
    }
    for (const pid of pids) {
      entries.push({ port, pid, family });
    }
  }
  return dedupeEndpoints(entries);
}

/** Parse `/proc/net/tcp` or `/proc/net/tcp6` listening rows. */
export function parseProcNetTcp(
  output: string,
  family: AddressFamily,
): ProcTcpSocket[] {
  const sockets: ProcTcpSocket[] = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^sl\b/i.test(trimmed)) continue;
    const tokens = trimmed.split(/\s+/);
    if (tokens.length < 10) continue;
    if ((tokens[3] ?? "").toUpperCase() !== "0A") continue;
    const local = tokens[1] ?? "";
    const inode = tokens[9] ?? "";
    if (!/^\d+$/.test(inode) || inode === "0") continue;
    const portHex = local.slice(local.lastIndexOf(":") + 1);
    if (!/^[0-9a-f]+$/i.test(portHex)) continue;
    const port = Number.parseInt(portHex, 16);
    if (!Number.isInteger(port) || port <= 0) continue;
    sockets.push({ port, inode, family });
  }
  return sockets;
}

export interface ProcFdLink {
  fd: string | number;
  target: string;
}

/** Extract socket inode numbers from `/proc/<pid>/fd` link targets. */
export function parseProcSocketInodes(links: ProcFdLink[]): Set<string> {
  const inodes = new Set<string>();
  for (const link of links) {
    const match = asString(link.target).match(/^socket:\[(\d+)\]$/);
    if (match) inodes.add(match[1]);
  }
  return inodes;
}

/** Read `/proc/<pid>/fd`; null means the process entry is not readable. */
export function readProcSocketInodes(
  pid: number,
  procRoot = "/proc",
): Set<string> | null {
  const fdDir = path.join(procRoot, String(pid), "fd");
  let names: string[];
  try {
    names = fs.readdirSync(fdDir);
  } catch {
    return null;
  }
  const links: ProcFdLink[] = [];
  for (const name of names) {
    try {
      links.push({ fd: name, target: fs.readlinkSync(path.join(fdDir, name)) });
    } catch {
      // A descriptor can close between readdir and readlink.
    }
  }
  return parseProcSocketInodes(links);
}

export interface ProcReadOptions {
  procRoot?: string;
  socketInodesForPid?: (pid: number) => Set<string> | null;
}

/** Match socket inodes against the listening rows in `/proc/net/tcp{,6}`. */
export function procListeningPortsFromInodes(
  inodes: Set<string>,
  options: { procRoot?: string } = {},
): { ok: boolean; ports: number[]; error: string | null } {
  const procRoot = options.procRoot ?? "/proc";
  let readable = false;
  const ports = new Set<number>();
  for (const [name, family] of [
    ["tcp", "ipv4"],
    ["tcp6", "ipv6"],
  ] as const) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(procRoot, "net", name), "utf8");
      readable = true;
    } catch {
      continue;
    }
    for (const socket of parseProcNetTcp(text, family)) {
      if (inodes.has(socket.inode)) ports.add(socket.port);
    }
  }
  if (!readable) {
    return { ok: false, ports: [], error: "proc net tables unreadable" };
  }
  return { ok: true, ports: [...ports].sort((a, b) => a - b), error: null };
}

/** Resolve one pid's listening TCP ports from `/proc`. */
export function procListeningPortsForPid(
  pid: number,
  options: ProcReadOptions = {},
): { ok: boolean; ports: number[]; error: string | null } {
  const inodes = options.socketInodesForPid
    ? options.socketInodesForPid(pid)
    : readProcSocketInodes(pid, options.procRoot ?? "/proc");
  if (inodes === null) {
    return { ok: false, ports: [], error: "proc fd table unreadable" };
  }
  return procListeningPortsFromInodes(inodes, options);
}

/** Parse `lsof -Fn` output into listening endpoints. */
export function parseLsofListeners(output: string): ListeningEndpoint[] {
  const entries: ListeningEndpoint[] = [];
  let currentPid: number | null = null;
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;
    if (value.startsWith("p")) {
      currentPid = positiveInt(value.slice(1));
      continue;
    }
    if (!value.startsWith("n")) continue;
    const address = value.slice(1);
    const port = portFromAddress(address);
    if (port === null) continue;
    entries.push({
      port,
      pid: currentPid,
      family: familyForAddress(address),
    });
  }
  return dedupeEndpoints(entries);
}

/** Parse `ps -eo pid=,args=` / `ps -axo pid=,command=` output. */
export function parsePsProcesses(output: string): DiscoveredProcess[] {
  const processes: DiscoveredProcess[] = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s*(.*)$/);
    if (!match) continue;
    const pid = positiveInt(match[1]);
    if (pid === null) continue;
    processes.push({ pid, command: asString(match[2]) || null });
  }
  return processes;
}

/** Read numeric `/proc/<pid>` entries without spawning `ps`. */
export function readProcProcesses(procRoot = "/proc"): DiscoveredProcess[] {
  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return [];
  }
  const processes: DiscoveredProcess[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = positiveInt(name);
    if (pid === null) continue;
    const dir = path.join(procRoot, name);
    let command = "";
    try {
      command = fs
        .readFileSync(path.join(dir, "cmdline"), "utf8")
        .split("\0")
        .filter(Boolean)
        .join(" ")
        .trim();
    } catch {
      // Fall through to comm.
    }
    if (!command) {
      try {
        command = fs.readFileSync(path.join(dir, "comm"), "utf8").trim();
      } catch {
        command = "";
      }
    }
    processes.push({ pid, command: command || null });
  }
  return processes.sort((left, right) => left.pid - right.pid);
}

interface PowerShellProcessRow {
  ProcessId?: unknown;
  processId?: unknown;
  PID?: unknown;
  pid?: unknown;
  CommandLine?: unknown;
  commandLine?: unknown;
  command_line?: unknown;
}

export interface WindowsProcessParseResult {
  ok: boolean;
  processes: DiscoveredProcess[];
  error: string | null;
}

/** Parse PowerShell process JSON, distinguishing malformed output from empty. */
export function parseWindowsProcessListResult(
  output: string,
): WindowsProcessParseResult {
  let text = String(output ?? "").replace(/^\uFEFF/, "").trim();
  if (!text) return { ok: true, processes: [], error: null };
  const start = text.search(/[[{]/);
  if (start > 0) text = text.slice(start);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      processes: [],
      error: `malformed PowerShell process JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (parsed === null) return { ok: true, processes: [], error: null };
  if (typeof parsed !== "object") {
    return {
      ok: false,
      processes: [],
      error: "PowerShell process JSON is not an object or array",
    };
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const processes: DiscoveredProcess[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const value = row as PowerShellProcessRow;
    const pid = positiveInt(value.ProcessId ?? value.processId ?? value.PID ?? value.pid);
    if (pid === null) continue;
    const command =
      asString(value.CommandLine ?? value.commandLine ?? value.command_line) ||
      null;
    processes.push({ pid, command });
  }
  return { ok: true, processes, error: null };
}

/** Convenience parser returning only processes; malformed input yields none. */
export function parseWindowsProcessList(output: string): DiscoveredProcess[] {
  return parseWindowsProcessListResult(output).processes;
}

/** Parse every TCP row from `netstat -ano` on Windows. */
export function parseWindowsNetstat(output: string): WindowsNetstatEntry[] {
  const entries: WindowsNetstatEntry[] = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    if (tokens.length < 5) continue;
    if ((tokens[0] ?? "").toUpperCase() !== "TCP") continue;
    const localAddress = tokens[1] ?? "";
    const foreignAddress = tokens[2] ?? "";
    const pid = positiveInt(tokens[tokens.length - 1]);
    const port = portFromAddress(localAddress);
    if (port === null || pid === null) continue;
    entries.push({
      port,
      pid,
      family: familyForAddress(localAddress),
      state: tokens.slice(3, -1).join(" "),
      protocol: "tcp",
      localAddress,
      foreignAddress,
    });
  }
  return entries;
}

/** A TCP listening row always has a wildcard foreign address with port zero. */
export function isWindowsListeningForeignAddress(value: string): boolean {
  const address = asString(value);
  return address === "0.0.0.0:0" || address === "[::]:0";
}

/** TCP listeners detected by foreign address, independent of display language. */
export function parseWindowsNetstatListeners(
  output: string,
): WindowsNetstatEntry[] {
  return parseWindowsNetstat(output).filter((entry) =>
    isWindowsListeningForeignAddress(entry.foreignAddress),
  );
}

/** Map pids to the distinct ports they listen on. */
export function listeningPortsByPid(
  entries: ListeningEndpoint[],
): Map<number, number[]> {
  const byPid = new Map<number, number[]>();
  for (const entry of entries) {
    if (entry.pid === null) continue;
    const ports = byPid.get(entry.pid) ?? [];
    if (!ports.includes(entry.port)) ports.push(entry.port);
    byPid.set(entry.pid, ports);
  }
  return byPid;
}

export interface ProcessDiscoveryOptions {
  platform?: NodeJS.Platform | string;
  commandRunner?: ProbeCommandRunner;
  procRoot?: string;
  timeoutMs?: number;
}

export interface ProcessDiscoveryResult {
  ok: boolean;
  processes: DiscoveredProcess[];
  source: "proc" | "ps" | "powershell" | null;
  error: string | null;
}

const POWERSHELL_PROCESS_COMMAND =
  "Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";

/** Discover running processes with a native source per platform. */
export function discoverProcesses(
  options: ProcessDiscoveryOptions = {},
): ProcessDiscoveryResult {
  const platform = resolveDiscoveryPlatform(options.platform);
  const runner = options.commandRunner ?? runProbeCommand;
  if (platform === "win32") {
    const result = runner(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        POWERSHELL_PROCESS_COMMAND,
      ],
      { timeoutMs: options.timeoutMs ?? 5000 },
    );
    if (!result.ok) {
      return {
        ok: false,
        processes: [],
        source: "powershell",
        error: failureDetail(result, "powershell process listing failed"),
      };
    }
    const parsed = parseWindowsProcessListResult(result.stdout);
    if (!parsed.ok) {
      return {
        ok: false,
        processes: [],
        source: "powershell",
        error: parsed.error,
      };
    }
    return {
      ok: true,
      processes: parsed.processes,
      source: "powershell",
      error: null,
    };
  }
  if (platform === "linux") {
    const processes = readProcProcesses(options.procRoot ?? "/proc");
    if (processes.length > 0) {
      return { ok: true, processes, source: "proc", error: null };
    }
  }
  const args =
    platform === "darwin"
      ? ["-axo", "pid=,command="]
      : ["-eo", "pid=,args="];
  const result = runner("ps", args, { timeoutMs: options.timeoutMs });
  if (!result.ok) {
    return {
      ok: false,
      processes: [],
      source: "ps",
      error: failureDetail(result, "ps process listing failed"),
    };
  }
  return {
    ok: true,
    processes: parsePsProcesses(result.stdout),
    source: "ps",
    error: null,
  };
}

export interface ListeningProbeOptions {
  platform?: NodeJS.Platform | string;
  commandRunner?: ProbeCommandRunner;
  procRoot?: string;
  timeoutMs?: number;
  socketInodesForPid?: (pid: number) => Set<string> | null;
}

export interface ListeningPortProbe {
  ok: boolean;
  ports: number[];
  source: "lsof" | "ss" | "proc" | "netstat" | null;
  error: string | null;
}

function lsofListenerCommand(pid: number): string[] {
  return ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"];
}

function lsofExitIsEmpty(result: ProbeCommandResult): boolean {
  return result.status === 1 && result.stdout.trim() === "";
}

function probeWithLsof(
  pid: number,
  runner: ProbeCommandRunner,
  timeoutMs?: number,
): { result: ProbeCommandResult; ok: boolean; ports: number[] } {
  const result = runner("lsof", lsofListenerCommand(pid), { timeoutMs });
  if (result.ok || lsofExitIsEmpty(result)) {
    const ports = parseLsofListeners(result.stdout)
      .filter((entry) => entry.pid === null || entry.pid === pid)
      .map((entry) => entry.port);
    return { result, ok: true, ports: [...new Set(ports)].sort((a, b) => a - b) };
  }
  return { result, ok: false, ports: [] };
}

/** Resolve a pid's listening TCP ports on the requested platform. */
export function discoverListeningPortsForPid(
  pid: number,
  options: ListeningProbeOptions = {},
): ListeningPortProbe {
  const target = positiveInt(pid);
  if (target === null) {
    return { ok: false, ports: [], source: null, error: "invalid pid" };
  }
  const platform = resolveDiscoveryPlatform(options.platform);
  const runner = options.commandRunner ?? runProbeCommand;

  if (platform === "win32") {
    const result = runner("netstat", ["-ano"], {
      timeoutMs: options.timeoutMs,
    });
    if (!result.ok) {
      return {
        ok: false,
        ports: [],
        source: "netstat",
        error: failureDetail(result, "netstat failed"),
      };
    }
    const ports = parseWindowsNetstatListeners(result.stdout)
      .filter((entry) => entry.pid === target)
      .map((entry) => entry.port);
    return {
      ok: true,
      ports: [...new Set(ports)].sort((a, b) => a - b),
      source: "netstat",
      error: null,
    };
  }

  const lsof = probeWithLsof(target, runner, options.timeoutMs);
  if (lsof.ok) {
    return { ok: true, ports: lsof.ports, source: "lsof", error: null };
  }
  const lsofError = failureDetail(lsof.result, "lsof failed");

  if (platform === "linux") {
    const ss = runner("ss", ["-tlpn"], { timeoutMs: options.timeoutMs });
    if (ss.ok) {
      const ssEntries = parseSsListeners(ss.stdout);
      const ports = ssEntries
        .filter((entry) => entry.pid === target)
        .map((entry) => entry.port);
      if (ports.length > 0) {
        return {
          ok: true,
          ports: [...new Set(ports)].sort((a, b) => a - b),
          source: "ss",
          error: null,
        };
      }
      // `ss` can list sockets without process attribution on locked-down
      // hosts; `/proc` is authoritative for this pid when it is readable.
      const proc = procListeningPortsForPid(target, options);
      if (proc.ok) {
        return { ok: true, ports: proc.ports, source: "proc", error: null };
      }
      if (ssEntries.some((entry) => entry.pid === null)) {
        return {
          ok: false,
          ports: [],
          source: "ss",
          error: `ss lacked pid attribution and proc fd table is unavailable: ${
            proc.error ?? "unavailable"
          }`,
        };
      }
      return { ok: true, ports: [], source: "ss", error: null };
    }
    const ssError = failureDetail(ss, "ss failed");
    const proc = procListeningPortsForPid(target, options);
    if (proc.ok) {
      return { ok: true, ports: proc.ports, source: "proc", error: null };
    }
    return {
      ok: false,
      ports: [],
      source: null,
      error: `lsof: ${lsofError}; ss: ${ssError}; proc: ${proc.error ?? "unavailable"}`,
    };
  }

  return { ok: false, ports: [], source: "lsof", error: lsofError };
}

export interface FileOwnerProbeOptions {
  platform?: NodeJS.Platform | string;
  commandRunner?: ProbeCommandRunner;
  procRoot?: string;
  timeoutMs?: number;
  /** Test seam for `/proc/<pid>/fd` readability. */
  readFdDir?: (fdDir: string) => string[];
}

export interface FileOwnerProbeResult {
  ok: boolean;
  pids: number[];
  source: "lsof" | "proc" | null;
  error: string | null;
  /** True when the platform cannot observe file ownership directly. */
  degraded: boolean;
}

function lsofLockPids(output: string): number[] {
  const pids: number[] = [];
  for (const token of String(output ?? "").split(/\s+/)) {
    const pid = positiveInt(token);
    if (pid !== null && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

export interface FileOwnerProcOptions {
  procRoot?: string;
  /** Test seam for `/proc/<pid>/fd` readability. */
  readFdDir?: (fdDir: string) => string[];
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

/**
 * Find every process holding `lockFile` open.
 *
 * Linux falls back to scanning `/proc/<pid>/fd` when `lsof` is absent, so a
 * lock holder is still provable on a minimal image. An unreadable fd table
 * returns null because absence of evidence is not proof of an unheld lock.
 */
export function findFileOwnerPids(
  lockFile: string,
  options: FileOwnerProcOptions = {},
): number[] | null {
  const procRoot = options.procRoot ?? "/proc";
  const readFdDir = options.readFdDir ?? fs.readdirSync;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockFile);
  } catch {
    return null;
  }
  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return null;
  }
  const pids: number[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = positiveInt(name);
    if (pid === null) continue;
    try {
      // Processes owned by another user cannot hold a same-owner lock file in
      // practice, and reading their fd table would only produce EACCES noise.
      if (fs.statSync(path.join(procRoot, name)).uid !== stat.uid) continue;
    } catch {
      continue;
    }
    const fdDir = path.join(procRoot, name, "fd");
    let descriptors: string[];
    try {
      descriptors = readFdDir(fdDir);
    } catch (error) {
      // A process can exit between readdir and readlink (ENOENT), but an
      // unreadable fd table means ownership cannot be disproven.
      if (isPermissionError(error)) return null;
      continue;
    }
    let holds = false;
    for (const fd of descriptors) {
      const link = path.join(fdDir, fd);
      try {
        const linkStat = fs.statSync(link);
        if (linkStat.dev === stat.dev && linkStat.ino === stat.ino) {
          holds = true;
          break;
        }
      } catch (error) {
        if (isPermissionError(error)) return null;
        // The process may have closed the descriptor.
      }
    }
    if (holds) pids.push(pid);
  }
  return pids;
}

/** Resolve lock-file owner pids using lsof, then Linux `/proc`. */
export function resolveFileOwnerPids(
  lockFile: string,
  options: FileOwnerProbeOptions = {},
): FileOwnerProbeResult {
  const platform = resolveDiscoveryPlatform(options.platform);
  const runner = options.commandRunner ?? runProbeCommand;
  const result = runner("lsof", ["-t", "--", lockFile], {
    timeoutMs: options.timeoutMs,
  });
  if (result.ok) {
    return {
      ok: true,
      pids: lsofLockPids(result.stdout),
      source: "lsof",
      error: null,
      degraded: false,
    };
  }
  if (lsofExitIsEmpty(result)) {
    return { ok: true, pids: [], source: "lsof", error: null, degraded: false };
  }
  const lsofError = failureDetail(result, "lsof failed");
  if (platform === "linux") {
    const pids = findFileOwnerPids(lockFile, {
      procRoot: options.procRoot,
      readFdDir: options.readFdDir,
    });
    if (pids !== null) {
      return { ok: true, pids, source: "proc", error: null, degraded: false };
    }
  }
  if (platform === "win32") {
    // Windows exposes no built-in handle query. Treat the presence lock as
    // advisory so an origin-ls or single-live hub can still receive wakes.
    return {
      ok: true,
      pids: [],
      source: null,
      error: `lock owner probe unavailable on win32 (${lsofError}); presence lock treated as advisory`,
      degraded: true,
    };
  }
  return { ok: false, pids: [], source: null, error: lsofError, degraded: false };
}
