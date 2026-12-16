/**
 * The single Side Panel UI state singleton, session selection and transient
 * banner copy.
 */

import { requestRefresh } from "./shell";
import type { CockpitState } from "../cockpit/cockpitContract";
import type { HttpCockpitAdapter } from "../cockpit/httpAdapter";
import type { EventStreamStatus, UiCapabilities } from "../cockpit/httpClient";
import type { ActiveProject, SidePanel } from "../sidePanel";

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
  // The graph/star surfaces live inside the mounted cockpit controller.
  ui.sidePanel?.resetTransient();
}

/**
 * Transient banner copy (success/danger notices). Callers below the renderer
 * raise copy through this one implementation.
 */
export function setNotice(text: string, kind: "info" | "success" | "danger" = "info"): void {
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

/** Mutable shell slots shared by every app module (one object, one identity). */
export const ui = {
  sidePanel: null as SidePanel | null,
  sidePanelCockpit: null as HttpCockpitAdapter | null,
};
