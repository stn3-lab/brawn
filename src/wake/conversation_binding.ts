// Per-window `active_conversation.json` binding.
//
// The PreToolUse hook overwrites the exact LS scope before every tool call, and
// the MCP connection supplies the authoritative session id, so a scoped map is
// sufficient. There is no PID/PPID ancestor guessing and no dispatch-origin
// fallback chain.

import * as fs from "node:fs";
import * as path from "node:path";

import { conversationBindingPath } from "../shared/constants";
import { withFileLock } from "../shared/utils";
import {
  defaultAgyDataDir,
  defaultDaemonDir,
  resolveLsIdentity,
  type LsIdentity,
} from "../adapters/agy/ls_hub";

export interface ConversationBinding {
  conversation_id: string;
  at: number;
  scope_key?: string | null;
  project_root?: string | null;
  ls_pid?: number | null;
  ls_port?: number | null;
  scoped?: boolean;
}

export interface ConversationBindingDocument {
  version: number;
  conversation_id?: string;
  at?: number;
  latest?: ConversationBinding | null;
  by_scope?: Record<string, ConversationBinding>;
  by_project?: Record<string, ConversationBinding>;
}

export interface ResolveBindingScopeOptions {
  env?: Record<string, string | undefined>;
  conversationId?: string | null;
  projectRoot?: string | null;
  daemonDir?: string | null;
  agyDataDir?: string | null;
  presenceDir?: string | null;
  ppid?: number;
  identity?: Partial<LsIdentity> | null;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  isPidAlive?: (pid: number) => boolean;
}

function isDict(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalRoot(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "__all__") return null;
  const resolved = path.resolve(trimmed);
  const root = path.parse(resolved).root;
  return resolved === root ? resolved : resolved.replace(/[\\/]+$/, "");
}

function asBinding(value: unknown): ConversationBinding | null {
  if (!isDict(value)) return null;
  const conversationId =
    typeof value.conversation_id === "string" ? value.conversation_id.trim() : "";
  if (!conversationId) return null;
  const at = Number(value.at);
  return {
    conversation_id: conversationId,
    at: Number.isFinite(at) ? at : 0,
    scope_key: typeof value.scope_key === "string" ? value.scope_key : null,
    project_root: canonicalRoot(value.project_root),
    ls_pid: Number.isInteger(value.ls_pid) ? Number(value.ls_pid) : null,
    ls_port: Number.isInteger(value.ls_port) ? Number(value.ls_port) : null,
  };
}

/** Resolve the scope key for the current window/LS instance. */
export function resolveBindingScope(
  options: ResolveBindingScopeOptions = {},
): LsIdentity & { projectRoot: string | null } {
  const explicitScope =
    typeof options.identity?.scopeKey === "string" && options.identity.scopeKey.trim()
      ? options.identity.scopeKey.trim()
      : Number.isInteger(options.identity?.httpPort)
        ? `ls:${options.identity?.pid ?? "unknown"}:${options.identity?.httpPort}`
        : Number.isInteger(options.identity?.pid)
          ? `pid:${options.identity?.pid}`
          : null;
  const daemonDir =
    options.daemonDir ?? path.join(options.agyDataDir ?? defaultAgyDataDir(), "daemon");
  const projectRoot = canonicalRoot(options.projectRoot);
  if (explicitScope) {
    return {
      scopeKey: explicitScope,
      pid: options.identity?.pid ?? null,
      httpPort: options.identity?.httpPort ?? null,
      httpsPort: options.identity?.httpsPort ?? null,
      lsVersion: options.identity?.lsVersion ?? null,
      hubFile: options.identity?.hubFile ?? null,
      projectRoot,
    };
  }
  const identity = resolveLsIdentity({
    env: options.env,
    conversationId: options.conversationId,
    projectRoot,
    daemonDir,
    agyDataDir: options.agyDataDir,
    presenceDir: options.presenceDir,
    ppid: options.ppid,
    isPidAlive: options.isPidAlive,
    lockOwnerResolver: options.lockOwnerResolver,
  });
  return { ...identity, projectRoot };
}

/** Read the raw binding document, tolerating old/corrupt files. */
export function readConversationBindingDocument(
  stateDirOrPath: string,
): ConversationBindingDocument | null {
  const target = stateDirOrPath.endsWith(".json")
    ? stateDirOrPath
    : conversationBindingPath(stateDirOrPath);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    return null;
  }
  if (!isDict(raw)) return null;
  const byScope: Record<string, ConversationBinding> = {};
  if (isDict(raw.by_scope)) {
    for (const [key, value] of Object.entries(raw.by_scope)) {
      const entry = asBinding(value);
      if (entry) byScope[key] = entry;
    }
  }
  const byProject: Record<string, ConversationBinding> = {};
  if (isDict(raw.by_project)) {
    for (const [key, value] of Object.entries(raw.by_project)) {
      const entry = asBinding(value);
      if (entry) byProject[key] = entry;
    }
  }
  const latest = asBinding(raw.latest);
  const topLevel = asBinding(raw);
  return {
    version: Number(raw.version) || 1,
    conversation_id:
      typeof raw.conversation_id === "string" ? raw.conversation_id : undefined,
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : undefined,
    latest: latest ?? topLevel,
    by_scope: byScope,
    by_project: byProject,
  };
}

export interface ReadConversationBindingOptions {
  scopeKey?: string | null;
  projectRoot?: string | null;
  /** Positive ownership proof for an unscoped v1 record after upgrade. */
  positiveOwner?: (conversationId: string) => boolean;
}

/**
 * Read the binding for one exact scope.
 *
 * A scoped map is authoritative: a missing entry is `null`, never another
 * window's conversation. A file with no scoped entries is still readable for
 * upgrade compatibility, but only with a positive ownership proof.
 */
export function readConversationBinding(
  stateDirOrPath: string,
  options: ReadConversationBindingOptions = {},
): ConversationBinding | null {
  const document = readConversationBindingDocument(stateDirOrPath);
  if (!document) return null;
  const scoped = document.by_scope ?? {};
  const scopeKey =
    typeof options.scopeKey === "string" ? options.scopeKey.trim() : "";
  if (scopeKey && scoped[scopeKey]) {
    return { ...scoped[scopeKey], scoped: true };
  }
  if (Object.keys(scoped).length > 0) return null;
  const latest = document.latest;
  if (!latest) return null;
  if (!options.positiveOwner?.(latest.conversation_id)) return null;
  return { ...latest, scoped: false };
}

export interface WriteConversationBindingOptions {
  conversationId: string;
  at?: number;
  scopeKey?: string | null;
  projectRoot?: string | null;
  lsPid?: number | null;
  lsPort?: number | null;
}

/**
 * Atomically persist a scoped binding while retaining the top-level fields for
 * hooks and readers that only understand the flat shape.
 */
export function writeConversationBinding(
  stateDirOrPath: string,
  options: WriteConversationBindingOptions,
): ConversationBinding | null {
  const conversationId =
    typeof options.conversationId === "string" ? options.conversationId.trim() : "";
  if (!conversationId) return null;
  const target = stateDirOrPath.endsWith(".json")
    ? stateDirOrPath
    : conversationBindingPath(stateDirOrPath);
  const at =
    typeof options.at === "number" && Number.isFinite(options.at)
      ? options.at
      : Date.now() / 1000;
  const projectRoot = canonicalRoot(options.projectRoot);
  const scopeKey =
    typeof options.scopeKey === "string" && options.scopeKey.trim()
      ? options.scopeKey.trim()
      : projectRoot
        ? `project:${projectRoot}`
        : "ls:unknown";
  const entry: ConversationBinding = {
    conversation_id: conversationId,
    at,
    scope_key: scopeKey,
    project_root: projectRoot,
    ls_pid: Number.isInteger(options.lsPid) ? Number(options.lsPid) : null,
    ls_port: Number.isInteger(options.lsPort) ? Number(options.lsPort) : null,
  };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    return withFileLock(target, () => {
      const previous = readConversationBindingDocument(target);
      const byScope = { ...(previous?.by_scope ?? {}), [scopeKey]: entry };
      const byProject = { ...(previous?.by_project ?? {}) };
      if (projectRoot) byProject[projectRoot] = entry;
      const cutoff = at - 7 * 24 * 3600;
      for (const [key, value] of Object.entries(byScope)) {
        if (value.at > 0 && value.at < cutoff) delete byScope[key];
      }
      const document = {
        version: 2,
        conversation_id: conversationId,
        at,
        latest: entry,
        by_scope: byScope,
        by_project: byProject,
      };
      const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random()
        .toString(16)
        .slice(2)}.tmp`;
      try {
        fs.writeFileSync(tmp, `${JSON.stringify(document)}\n`, { mode: 0o600 });
        fs.renameSync(tmp, target);
        return entry;
      } finally {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // best effort
        }
      }
    });
  } catch {
    return null;
  }
}

/** Resolve + write in one call (used by the hook guard). */
export function recordScopedConversationBinding(
  stateDir: string,
  options: WriteConversationBindingOptions & ResolveBindingScopeOptions,
): ConversationBinding | null {
  const identity = resolveBindingScope({
    ...options,
    conversationId: options.conversationId,
  });
  return writeConversationBinding(stateDir, {
    ...options,
    scopeKey: options.scopeKey ?? identity.scopeKey,
    lsPid: options.lsPid ?? identity.pid,
    lsPort: options.lsPort ?? identity.httpPort,
  });
}

export { defaultDaemonDir };
