/**
 * The single Side Panel UI state singleton, HTTP client, defensive JSON
 * helpers, and repaint channel (zero DOM controller code).
 */

import { t } from "../i18n";
import type { CockpitState } from "../cockpit/cockpitContract";
import type { HttpCockpitAdapter } from "../cockpit/httpAdapter";
import {
  HttpDaemonClient,
  type EventStreamStatus,
  type UiCapabilities,
} from "../cockpit/httpClient";
import type { ActiveProject } from "../components/SidePanel";

export type Json = Record<string, unknown>;

export const POLL_MS = 45_000;
/** Micro-debounce for coalescing a burst of WebSocket invalidations. */
export const REALTIME_DEBOUNCE_MS = 100;

export const client = new HttpDaemonClient();

export function asRecord(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};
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

/** Full remount vs in-place refresh. */
export type RepaintMode = "full" | "refresh";

let painter: ((mode: RepaintMode) => void) | null = null;

export function setPainter(next: ((mode: RepaintMode) => void) | null): void {
  painter = next;
}

export function requestFullRender(): void {
  painter?.("full");
}

export function requestRefresh(): void {
  painter?.("refresh");
}

export const state = {
  hostCapabilities: undefined as UiCapabilities | undefined,
  activeProject: { projectRoot: null, projectName: null } as ActiveProject,
  projectPinned: false,
  /** Conversation this panel is showing; empty while the picker is unbound. */
  activeConversationId: "",
  /** Monotonic user/host selection generation used to discard stale fetches. */
  sessionGeneration: 0,
  /** Project root that belongs to the current selection (not the live display). */
  sessionProjectRoot: "",
  /** Last conversation the backend actually resolved. */
  displayedConversationId: "",
  /** Monotonic nonce forwarded to `<SidePanel resetNonce={...} />` on session switches. */
  transientResetNonce: 0,
  autoRefresh: true,
  cockpitState: null as CockpitState | null,
  cockpitPollTimer: undefined as number | undefined,
  connected: false,
  streamStatus: "connected" as EventStreamStatus,
  notice: "",
  noticeKind: "info" as "info" | "success" | "danger",
  toolError: "",
};

export function resetTransientPanelUi(): void {
  state.transientResetNonce += 1;
}

/**
 * Transient banner copy (success/danger notices). Callers below the renderer
 * raise copy through this one implementation.
 */
export function setNotice(
  text: string,
  kind: "info" | "success" | "danger" = "info",
): void {
  state.notice = text;
  state.noticeKind = kind;
  state.toolError = "";
  requestRefresh();
  window.setTimeout(() => {
    if (state.notice === text) {
      state.notice = "";
      requestRefresh();
    }
  }, 4500);
}

/** Mutable adapter slot shared across app modules. */
export const ui = {
  sidePanelCockpit: null as HttpCockpitAdapter | null,
};
