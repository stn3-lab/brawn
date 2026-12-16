/**
 * Shell runtime: the HTTP client, the `#app` mount point, shared
 * types/constants, defensive readers, error copy and the render invalidation
 * channel.
 *
 * This module is a leaf: it imports no other app module, so the state and
 * session layers can depend on it without forming a cycle.
 */

import { t } from "../i18n";
import { HttpDaemonClient } from "../cockpit/httpClient";

export type Json = Record<string, unknown>;

export const POLL_MS = 45_000;
/** Micro-debounce for coalescing a burst of WebSocket invalidations. */
export const REALTIME_DEBOUNCE_MS = 100;

export const client = new HttpDaemonClient();
const rootElement = document.querySelector<HTMLDivElement>("#app");
if (!rootElement) throw new Error("Missing #app root");
export const root: HTMLDivElement = rootElement;

export function asRecord(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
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
 * session) must be able to ask for a repaint without importing the renderer,
 * otherwise those modules and `render` would form an import cycle. `boot.ts`
 * calls `render.ts`'s idempotent `registerPainter()` explicitly, so every
 * request below is serviced by the live implementation.
 */

/** Full remount vs in-place refresh. */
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
