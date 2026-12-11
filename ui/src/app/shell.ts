/**
 * Shell runtime: the single MCP App instance, the `#app` mount point,
 * shared types/constants, defensive readers, payload parsing, error copy and the
 * render invalidation channel.
 *
 * This module is a leaf: it imports no other app module, so the normalize and
 * state layers can depend on it without forming a cycle.
 */

import type { Surface } from "../contract";
import type { FlowNode } from "../flow";
import { t } from "../i18n";
import { jobElapsed } from "../labels";
import type { Job, Json } from "../model";
import type { OrbStage, OrbState } from "../orbs";
import { App } from "@modelcontextprotocol/ext-apps";

declare const __GEMINIRON_APP_VERSION__: string;

export type ActionName = "cancel" | "merge_worktree" | "cleanup_worktree";
export type DashboardToolName = "app_get_dashboard_state" | "app_job_action_refresh";
export type AppSurface = Surface;

export interface ViewSnapshot {
  scrollX: number;
  scrollY: number;
  drawerScroll: number;
}

export interface MountedNode {
  id: string;
  element: HTMLElement;
  orb: HTMLCanvasElement | null;
  statusEl: HTMLElement | null;
  metaEl: HTMLElement | null;
  loopEl: HTMLElement | null;
}

export interface NodeMetric {
  orbState: OrbState;
  activityLabel: string;
  stageProgress: number;
  idleSec: number;
  lastActivityAt: number | null;
}

export const POLL_MS = 2500;
/** Brisk cadence while the manual `+` panel is unbound and waiting to bind. */
export const UNBOUND_POLL_MS = 1800;
export const ALL_PROJECTS = "__all__";
export const ALL_BATCHES = "__all__";
export const PHASES = ["explore", "plan", "execute", "review", "verify"] as const;
export const STAGE_LABEL_KEYS: Record<OrbStage, string> = {
  idle: "main.stage.idle",
  preparing: "main.stage.preparing",
  thinking: "main.stage.thinking",
  working: "main.stage.working",
  verifying: "main.stage.verifying",
  done: "main.stage.done",
  blocked: "main.stage.blocked",
};

export const APP_VERSION =
  typeof __GEMINIRON_APP_VERSION__ === "string" && __GEMINIRON_APP_VERSION__.trim()
    ? __GEMINIRON_APP_VERSION__.trim()
    : "0.0.0";

export const app = new App({ name: "GeminIron", version: APP_VERSION }, {}, { autoResize: false });
export const rootElement = document.querySelector<HTMLDivElement>("#app");
if (!rootElement) throw new Error("Missing #app root");
export const root: HTMLDivElement = rootElement;

export function asRecord(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

export function asString(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

export function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function first(...values: unknown[]): unknown {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

export function timestamp(value: unknown): number | null {
  const numeric = asNumber(value);
  if (numeric !== null) return numeric > 10_000_000_000 ? numeric / 1000 : numeric;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed / 1000;
  }
  return null;
}

export function parsePayload(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function parseToolResult(result: unknown): unknown {
  const record = asRecord(result);
  const structured = parsePayload(record.structuredContent);
  if (structured !== undefined && structured !== null) return structured;
  for (const content of asArray(record.content)) {
    const text = asRecord(content).text;
    if (typeof text === "string") {
      const parsed = parsePayload(text);
      if (parsed !== null) return parsed;
    }
  }
  return result;
}

export function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? "";
}

export function nodeElapsed(node: FlowNode<Job>): number {
  return node.attempts.reduce((total, attempt) => total + jobElapsed(attempt), 0);
}

export function toolResultMessage(result: unknown): string {
  const record = asRecord(result);
  const parts: string[] = [];
  for (const content of asArray(record.content)) {
    const text = asRecord(content).text;
    if (typeof text === "string") parts.push(text);
  }
  for (const key of ["error", "message"] as const) {
    const value = record[key];
    if (typeof value === "string") parts.push(value);
  }
  return parts.join(" ").trim() || t("main.requestFailed");
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return toolResultMessage(error);
}

/**
 * Render invalidation channel.
 *
 * `render.ts` owns the shell mount and in-place refresh. Lower layers (state,
 * transport, session) must be able to ask for a repaint without importing the
 * renderer, otherwise those modules and `render` would form an import cycle.
 * `boot.ts` calls `render.ts`'s idempotent `registerPainter()` explicitly, so
 * every request below is serviced by the live implementation.
 */

/** Full remount (shell structure / surface change) vs in-place refresh. */
export type RepaintMode = "full" | "refresh";

let painter: ((mode: RepaintMode) => void) | null = null;

/** Registered by `render.ts`; not part of the public UI surface. */
export function setPainter(next: ((mode: RepaintMode) => void) | null): void {
  painter = next;
}

export function requestFullRender(): void {
  painter?.("full");
}

export function requestRefresh(): void {
  painter?.("refresh");
}
