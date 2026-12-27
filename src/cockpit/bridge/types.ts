// Cockpit state / option contracts shared by every bridge module.
//
// Every wire shape lives in `shared/contracts/cockpit.ts` so the backend and
// the cockpit panel cannot drift. This file is intentionally re-export-only
// apart from the backend call options, which are not part of the wire payload.

import type { HostAdapter } from "../../adapters/types";
import type { HostAdapterRegistry } from "../../adapters/registry";
import type { EnvironmentCapabilities } from "../../jobs/capability_types";
import type { PanelConversationScope } from "../../shared/panel_session";

export type {
  Brain,
  BrainActivitySource,
  BrainHealthSummary,
  CockpitAttention,
  CockpitAttentionCode,
  CockpitAttentionResolvedBy,
  CockpitAttentionWire,
  CockpitBrain,
  CockpitBrainHealthSummary,
  CockpitBrainState,
  CockpitBuildInfoWire,
  CockpitCapabilitiesWire,
  CockpitChangedFileStat,
  CockpitContext,
  CockpitContextWire,
  CockpitDashboardWire,
  CockpitDiffScope,
  CockpitExecutorWire,
  CockpitFailureCode,
  CockpitFailureDiagnostics,
  CockpitHotspot,
  CockpitHotspotWire,
  CockpitJobWire,
  CockpitLifecycle,
  CockpitNodeKind,
  CockpitOnboarding,
  CockpitOnboardingWire,
  CockpitUpdate,
  CockpitUpdateWire,
  CockpitPriorityState,
  CockpitPulse,
  CockpitPulseWire,
  CockpitRecentSession,
  CockpitRecentSessionWire,
  CockpitSession,
  CockpitSessionComparison,
  CockpitSessionComparisonWire,
  CockpitSessionMainComparison,
  CockpitSessionMainComparisonWire,
  CockpitSessionScorecard,
  CockpitSessionScorecardExecutor,
  CockpitSessionScorecardExecutorWire,
  CockpitSessionScorecardInputsWire,
  CockpitSessionScorecardWire,
  CockpitSessionSource,
  CockpitSessionSubagentComparison,
  CockpitSessionSubagentComparisonWire,
  CockpitSessionWire,
  CockpitSettingsWire,
  CockpitState,
  CockpitStateWire,
  CockpitTopology,
  CockpitTopologyAttempt,
  CockpitTopologyAttemptWire,
  CockpitTopologyEdge,
  CockpitTopologyEdgeWire,
  CockpitTopologyNode,
  CockpitTopologyNodeWire,
  CockpitTopologyWire,
  CockpitUsageSummary,
  CockpitUsageSummaryWire,
  Dict,
  ExecutorReadiness,
  ExecutorReadinessReason,
  FailureCode,
  FailureDiagnostics,
} from "../../../shared/contracts/cockpit";

export interface BuildCockpitStateOptions {
  projectRoot?: string | null;
  project_root?: string | null;
  batchId?: string | null;
  batch_id?: string | null;
  window?: string | null;
  conversationId?: string | null;
  conversation_id?: string | null;
  /** Conversation id supplied by the host transport (`params._meta`). */
  hostConversationId?: string | null;
  host_conversation_id?: string | null;
  /** Side panel defaults to the current session; pass `project` to opt out. */
  scope?: "session" | "project" | null;
  /** Override context-monitor telemetry scans for non-AGY hosts. */
  supportsContextTelemetry?: boolean;
  /** Optional host adapter override; defaults to `jobManager.hostAdapter`. */
  hostAdapter?: HostAdapter;
  /** Optional multi-host registry used to resolve the active conversation's adapter. */
  hostRegistry?: HostAdapterRegistry;
  /** Authoritative async verdict from `HostAdapter.getBrainState()`. */
  rpcBrainActive?: boolean | null;
  limit?: number;
  selectedJobId?: string | null;
  selected_job_id?: string | null;
  /**
   * Explicitly paint the unbound "waiting to bind this session" state. Callers
   * normally omit it: no conversation id already means unbound.
   */
  unbound?: boolean;
  /** Explicit discriminated conversation scope (`auto` | `unbound` | `session`). */
  conversationScope?: PanelConversationScope | null;
  /** Pre-probed capabilities supplied by async callers (e.g. Daemon HTTP routes). */
  capabilities?: EnvironmentCapabilities | null;
  /**
   * Test/embedding hook: resolve the pids holding a conversation's presence
   * lock. Production uses the real `presence/<id>.lock` probe.
   */
  presenceOwnerResolver?: ((conversationId: string) => number[] | null) | null;
}
