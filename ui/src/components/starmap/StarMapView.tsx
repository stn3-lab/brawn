/** @jsxImportSource preact */
/**
 * Pure Preact Star Map (`<StarMapView />`).
 *
 * Composes pure layout math (`topoLayout.ts`), declarative SVG tethers,
 * 3D Canvas orbs via `<OrbCanvas />`, Brain Orb standby activation, settled
 * `+N` / collapse overflow strip, hover-intent popovers, onboarding cards,
 * pending-completion capsule, `ResizeObserver`, and keyboard navigation.
 */

import type { VNode } from "preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  resolveHostCapabilities,
  resolveHostId,
  type CockpitAdapter,
  type CockpitNode,
  type CockpitPendingCompletion,
  type CockpitState,
} from "../../cockpit/cockpitContract";
import { copyText } from "../../cockpit/httpClient";
import { activeAttentionNodes, executorDisplayName } from "../../cockpit/failureDiagnostics";
import {
  buildTetherPaths,
  compactTokenText,
  COMPLETION_HALO_MS,
  currentAttempt,
  formatElapsed,
  gemColor,
  HOVER_INTENT_MS,
  isLiveNode,
  pendingIsAuto,
  pendingJobIds,
  selectVisibleSettledGems,
  shortNodeTitle,
  sortSettledNodes,
  statusLabel,
  syntheticBrain,
  toneFor,
} from "../../cockpit/miniTopo";
import {
  computeStarMapLayout,
  STAR_BRIDGE_SIZE,
  starConnectedComponent,
  starMapPartition,
  starSettledGemColumns,
  starTierFor,
  type StarMapLayout,
  type StarTier,
} from "../../cockpit/topoLayout";
import { t } from "../../i18n";
import { brainOrbPalette, modelDisplayName } from "../../orbFamily";
import type { OrbState, OrbVendor } from "../../orbs";
import { useLanguage } from "../useLanguage";
import { AttentionBanner } from "./AttentionBanner";
import { ContextPopover, NodePopover } from "./NodePopover";
import {
  OnboardingCard,
  onboardingCopyKeys,
  resolveOnboardingView,
  type OnboardingAction,
} from "./OnboardingCard";
import { OrbCanvas, StarModelBadgeView } from "./OrbCanvas";
import {
  PendingCapsule,
  type PendingCapsuleActionPayload,
} from "./PendingCapsule";

export interface StarMapViewProps {
  state: CockpitState;
  adapter?: CockpitAdapter;
  compact?: boolean;
  /** Increment to reset hover/popover/expanded transient state on session switch. */
  resetNonce?: number;
  /** Optional inbox snapshot for hosts that don't pass a full CockpitState. */
  pendingCompletions?: readonly CockpitPendingCompletion[];
  /** Opens the inline Git Graph; an id reveals that task row. */
  onOpenFull?: (nodeId?: string) => void;
  onNotify?: (message: string) => void;
  /** Report one or more pending completions (0-token action). */
  onReportPending?: (ids: readonly string[]) => Promise<void> | void;
  /** Dismiss one or more pending completions (0-token action). */
  onDismissPending?: (ids: readonly string[]) => Promise<void> | void;
  /** Pause auto-return so the entries become manual-confirm cards. */
  onHoldPending?: (ids: readonly string[]) => Promise<void> | void;
  /** Open the Settings slide-over (e.g. from the first-run onboarding card). */
  onOpenSettings?: () => void;
  /** Activate session orchestration from Standby when the Brain Orb is clicked. */
  onActivateOrchestration?: () => void;
  /** Whether the host bridge can deliver messages directly to the active conversation. */
  hostCanMessage?: boolean;
}

function measureCanvasWidth(
  canvasEl: HTMLElement | null,
  rootEl: HTMLElement | null,
  observed: number | undefined,
  previous: number,
): number {
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value > 0;
  if (valid(observed)) return observed;
  if (canvasEl && valid(canvasEl.clientWidth)) return canvasEl.clientWidth;
  if (canvasEl) {
    const rect = canvasEl.getBoundingClientRect();
    if (valid(rect.width)) {
      const style = window.getComputedStyle(canvasEl);
      const border =
        (Number.parseFloat(style.borderLeftWidth) || 0) +
        (Number.parseFloat(style.borderRightWidth) || 0);
      return Math.max(0, rect.width - border);
    }
  }
  if (rootEl) {
    const rootRect = rootEl.getBoundingClientRect();
    if (valid(rootRect.width)) return rootRect.width;
  }
  return previous > 0 ? previous : 0;
}

function positionPopoverElement(
  root: HTMLElement,
  popover: HTMLElement,
  anchor: HTMLElement,
  popId: string,
): void {
  if (popover.hidden) return;
  const hostRect = root.getBoundingClientRect();
  if (!hostRect.width || !hostRect.height) return;
  const anchorRect = anchor.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const width = popRect.width || 240;
  const height = popRect.height || 140;
  const margin = 8;
  const viewportLeft = -hostRect.left + margin;
  const viewportRight = window.innerWidth - hostRect.left - margin;
  const viewportTop = -hostRect.top + margin;
  const viewportBottom = window.innerHeight - hostRect.top - margin;
  let left = anchorRect.left - hostRect.left + anchorRect.width / 2 - width / 2;
  let top = anchorRect.bottom - hostRect.top + 8;
  const maxLeft = Math.max(viewportLeft, viewportRight - width);
  left = Math.min(Math.max(left, viewportLeft), maxLeft);
  if (popId === "brain") {
    const below = anchorRect.bottom - hostRect.top + margin;
    top = Math.max(viewportTop, below);
    popover.style.maxHeight = `${Math.max(80, viewportBottom - top)}px`;
    popover.style.left = `${left.toFixed(1)}px`;
    popover.style.top = `${top.toFixed(1)}px`;
    return;
  }
  const maxTop = Math.max(viewportTop, viewportBottom - height);
  if (top > maxTop) {
    top = Math.max(viewportTop, anchorRect.top - hostRect.top - height - 8);
  }
  top = Math.min(Math.max(top, viewportTop), maxTop);
  popover.style.maxHeight = "";
  popover.style.left = `${left.toFixed(1)}px`;
  popover.style.top = `${top.toFixed(1)}px`;
}

function canvasTarget(
  target: EventTarget | null,
): { id: string; el: HTMLElement } | null {
  if (!(target instanceof Element)) return null;
  const node = target.closest<HTMLElement>("[data-star-node]");
  if (!node?.dataset.starNode) return null;
  return { id: node.dataset.starNode, el: node };
}

function nodeNeedsPending(
  node: CockpitNode,
  pendingIds: ReadonlySet<string>,
): boolean {
  if (pendingIds.has(node.id) || pendingIds.has(node.jobId)) {
    return true;
  }
  return node.attempts.some((attempt) => pendingIds.has(attempt.jobId));
}

const EMPTY_BUSY_SET: ReadonlySet<string> = new Set();

export function StarMapView({
  state: stateProp,
  adapter,
  compact = false,
  resetNonce = 0,
  pendingCompletions: pendingCompletionsProp,
  onOpenFull,
  onNotify,
  onReportPending,
  onDismissPending,
  onHoldPending,
  onOpenSettings,
  onActivateOrchestration,
  hostCanMessage = true,
}: StarMapViewProps): VNode {
  const lang = useLanguage();

  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const mountedRef = useRef(true);
  const measuredWidthRef = useRef(0);
  const pendingObservedWidthRef = useRef<number | undefined>(undefined);
  const layoutFrameRef = useRef(0);
  const hoverTimerRef = useRef<number | undefined>(undefined);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const haloTimersRef = useRef<Map<string, number>>(new Map());
  const prevTiersRef = useRef<Map<string, StarTier>>(new Map());
  const prevStatePropRef = useRef<CockpitState>(stateProp);
  const prevConvIdRef = useRef("");
  const prevSessionTokenRef = useRef("0:0");
  const timerAnchorRef = useRef(Date.now());
  const settledConvSeqRef = useRef(0);

  const [measuredWidth, setMeasuredWidth] = useState(0);
  const [settledExpandedState, setSettledExpandedState] = useState<{
    expanded: boolean;
    token: string;
  }>({ expanded: false, token: "0:0" });
  const [hoverPopover, setHoverPopover] = useState<{
    id: string;
    anchor: HTMLElement;
  } | null>(null);
  const [hoverHighlightId, setHoverHighlightId] = useState<string | null>(null);
  const [justSettledIds, setJustSettledIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingOpenState, setPendingOpenState] = useState<{
    open: boolean;
    token: string;
  }>({ open: false, token: "0:0" });
  const [pendingBusyState, setPendingBusyState] = useState<{
    busy: ReadonlySet<string>;
    token: string;
  }>({ busy: EMPTY_BUSY_SET, token: "0:0" });
  const [attentionBusyState, setAttentionBusyState] = useState<{
    askBrain: boolean;
    dismiss: boolean;
    login: boolean;
    retry: boolean;
    token: string;
  }>({ askBrain: false, dismiss: false, login: false, retry: false, token: "0:0" });
  const loginReprobeRef = useRef<{
    timer: ReturnType<typeof setTimeout> | undefined;
    onFocus: (() => void) | null;
    seq: number;
  }>({ timer: undefined, onFocus: null, seq: 0 });
  const statePropRef = useRef<CockpitState>(stateProp);
  statePropRef.current = stateProp;
  const [onboardingDismissedLocal, setOnboardingDismissedLocal] =
    useState(false);
  const [onboardingRecheckBusy, setOnboardingRecheckBusy] = useState(false);
  const [localExecutorsState, setLocalExecutorsState] = useState<{
    forState: CockpitState;
    executors: CockpitState["executors"];
  } | null>(null);
  const [timerNow, setTimerNow] = useState(() => Date.now());

  // Reset timer anchor synchronously when parent state prop changes.
  if (stateProp !== prevStatePropRef.current) {
    prevStatePropRef.current = stateProp;
    timerAnchorRef.current = Date.now();
  }

  const localExecutors =
    localExecutorsState && localExecutorsState.forState === stateProp
      ? localExecutorsState.executors
      : null;

  const effectivePendingCompletions: readonly CockpitPendingCompletion[] =
    stateProp.pendingCompletions.length === 0 && pendingCompletionsProp?.length
      ? pendingCompletionsProp
      : stateProp.pendingCompletions;

  const effectiveState: CockpitState = {
    ...stateProp,
    pendingCompletions: [...effectivePendingCompletions],
    ...(localExecutors ? { executors: localExecutors } : {}),
    ...(onboardingDismissedLocal && stateProp.onboarding
      ? { onboarding: { ...stateProp.onboarding, needed: false } }
      : {}),
  };

  // Detect conversation transition or explicit resetNonce synchronously so
  // settled expansion resets on the exact same render.
  const nextConvId = (
    effectiveState.session.conversationId ||
    effectiveState.context.conversationId ||
    ""
  ).trim();
  if (
    prevConvIdRef.current !== "" &&
    nextConvId !== "" &&
    nextConvId !== prevConvIdRef.current
  ) {
    settledConvSeqRef.current += 1;
  }
  if (nextConvId) prevConvIdRef.current = nextConvId;

  const settledToken = `${settledConvSeqRef.current}:${resetNonce}`;
  const settledExpanded =
    settledExpandedState.token === settledToken
      ? settledExpandedState.expanded
      : false;
  const pendingOpen =
    pendingOpenState.token === settledToken ? pendingOpenState.open : false;
  const pendingBusy =
    pendingBusyState.token === settledToken
      ? pendingBusyState.busy
      : EMPTY_BUSY_SET;
  const attentionBusy =
    attentionBusyState.token === settledToken
      ? {
          askBrain: attentionBusyState.askBrain,
          dismiss: attentionBusyState.dismiss,
          login: attentionBusyState.login,
          retry: attentionBusyState.retry,
        }
      : { askBrain: false, dismiss: false, login: false, retry: false };

  const pendingIds = pendingJobIds(effectivePendingCompletions);

  // Node partitioning & settled gem projection.
  const hostId = resolveHostId(effectiveState);
  const hostCaps = resolveHostCapabilities(effectiveState.hostCapabilities, hostId);
  const showContextTelemetry = hostCaps.supportsContextTelemetry !== false;
  const brainIdentity =
    effectiveState.brain.provider ||
    effectiveState.hostId ||
    effectiveState.hostAdapter;
  const allNodes: readonly CockpitNode[] = effectiveState.nodes.some(
    (node) => node.id === "brain",
  )
    ? effectiveState.nodes
    : [syntheticBrain(brainIdentity), ...effectiveState.nodes];
  const brain =
    allNodes.find((node) => node.id === "brain") ?? syntheticBrain(brainIdentity);
  const partition = starMapPartition(allNodes);
  const activeIds = new Set(partition.active.map((entry) => entry.id));
  const alertIds = new Set(partition.alerts.map((entry) => entry.id));
  const bridgeIds = new Set(partition.bridges.map((entry) => entry.id));
  const active = allNodes.filter((node) => activeIds.has(node.id));
  const alerts = allNodes.filter((node) => alertIds.has(node.id));
  const attentionNodes = activeAttentionNodes(allNodes);
  const bridged = allNodes.filter((node) => bridgeIds.has(node.id));
  const trayIds = new Set(partition.settled.map((entry) => entry.id));
  const allSettled = sortSettledNodes(
    allNodes.filter((node) => trayIds.has(node.id)),
  );
  const columns = starSettledGemColumns(measuredWidth);
  const settledSlice = selectVisibleSettledGems(allSettled, {
    expanded: settledExpanded,
    columns,
    pendingJobIds: pendingIds,
  });
  const {
    visible: visibleSettled,
    hiddenCount,
    totalCount,
    collapsible,
  } = settledSlice;

  const tierOf = (node: CockpitNode): StarTier =>
    bridgeIds.has(node.id) ? "bridge" : starTierFor(node);

  const primaryNodes = [...active, ...alerts, ...bridged];
  const isIdleOnly =
    active.length === 0 &&
    alerts.length === 0 &&
    partition.bridges.length === 0 &&
    totalCount === 0;

  // Compute pure layout whenever we have a real measured width > 0.
  const layout: StarMapLayout | null =
    measuredWidth > 0
      ? computeStarMapLayout({
          width: measuredWidth,
          brain: { id: brain.id, tier: "brain" },
          active: active.map((node) => ({
            id: node.id,
            tier: "active" as const,
            dependsOn: node.dependsOn,
          })),
          alerts: alerts.map((node) => ({
            id: node.id,
            tier: "alert" as const,
            dependsOn: node.dependsOn,
          })),
          bridges: partition.bridges.map((node) => ({
            id: node.id,
            tier: "bridge" as const,
            layer: node.layer,
            dependsOn: node.dependsOn,
          })),
          settled: visibleSettled.map((node) => ({
            id: node.id,
            tier: "settled" as const,
          })),
          settledTrailingSlot: collapsible,
        })
      : null;

  const placedById = new Map(
    (layout?.nodes ?? []).map((placed) => [placed.id, placed]),
  );
  const brainPlaced = layout?.nodes.find((node) => node.tier === "brain");

  // Hover connected-component highlight.
  const effectiveHighlightId =
    hoverHighlightId &&
    hoverHighlightId !== "brain" &&
    allNodes.some((node) => node.id === hoverHighlightId)
      ? hoverHighlightId
      : null;
  const hoverRelated: ReadonlySet<string> = effectiveHighlightId
    ? starConnectedComponent(allNodes, effectiveHighlightId)
    : new Set<string>();

  const tetherPaths = layout
    ? buildTetherPaths(layout, allNodes, hoverRelated)
    : [];

  // Brain Orb state & context arc.
  const palette = brainOrbPalette(effectiveState.brain.state);
  const orchestrationActive =
    effectiveState.session.orchestrationEnabled !== false;
  const canActivateBrain = Boolean(
    onActivateOrchestration &&
      effectiveState.session.unbound !== true &&
      effectiveState.session.conversationId?.trim() &&
      effectiveState.session.orchestrationEnabled === false,
  );
  const brainOrbState: OrbState =
    effectiveState.brain.state === "working"
      ? brain.tone === "run"
        ? "executing"
        : "thinking"
      : effectiveState.brain.state === "warning"
        ? "slow_warn"
        : effectiveState.brain.state === "error"
          ? "failed"
          : "queued";
  const pct = Math.max(0, Math.min(100, effectiveState.context.usedPct));
  const circumference = 2 * Math.PI * 31;
  const contextTone =
    pct >= effectiveState.context.criticalPct
      ? "critical"
      : pct >= effectiveState.context.warnPct
        ? "warn"
        : "calm";
  const brainBaseLabel = showContextTelemetry
    ? `${t("context.arc")} · ${Math.round(pct)}%`
    : brain.title;
  const brainLabel = canActivateBrain
    ? `${brainBaseLabel} · ${t("brain.standbyActivateHint")}`
    : brainBaseLabel;

  // Onboarding visibility.
  const onboardingView = resolveOnboardingView(effectiveState, {
    onboardingDismissedLocal,
    recheckBusy: onboardingRecheckBusy,
  });
  const showOnboarding = onboardingView.kind !== "none";

  // Keep fresh refs for callbacks & keyboard handler.
  const latestRef = useRef({
    canActivateBrain,
    pendingOpen,
    hoverPopover,
    primaryNodes,
    effectivePendingCompletions,
    onActivateOrchestration,
    onOpenFull,
    onNotify,
    onReportPending,
    onDismissPending,
    onHoldPending,
    onOpenSettings,
    adapter,
    pendingBusy,
    settledToken,
  });
  latestRef.current = {
    canActivateBrain,
    pendingOpen,
    hoverPopover,
    primaryNodes,
    effectivePendingCompletions,
    onActivateOrchestration,
    onOpenFull,
    onNotify,
    onReportPending,
    onDismissPending,
    onHoldPending,
    onOpenSettings,
    adapter,
    pendingBusy,
    settledToken,
  };

  const clearHoverTimers = useCallback(() => {
    if (hoverTimerRef.current !== undefined) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  }, []);

  const closePopover = useCallback(() => {
    clearHoverTimers();
    setHoverPopover(null);
    setHoverHighlightId(null);
  }, [clearHoverTimers]);

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      closePopover();
    }, 180);
  }, [closePopover]);

  // Reset transient state when `resetNonce` or active conversation changes.
  useLayoutEffect(() => {
    if (prevSessionTokenRef.current === settledToken) return;
    prevSessionTokenRef.current = settledToken;
    closePopover();
    for (const timer of haloTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    haloTimersRef.current.clear();
    setJustSettledIds(new Set());
    setPendingOpenState({ open: false, token: settledToken });
    setPendingBusyState({ busy: EMPTY_BUSY_SET, token: settledToken });
    setAttentionBusyState({
      askBrain: false,
      dismiss: false,
      login: false,
      retry: false,
      token: settledToken,
    });
  }, [settledToken, closePopover]);

  // Collapse pending dropdown automatically when <= 1 items remain.
  useLayoutEffect(() => {
    if (effectivePendingCompletions.length <= 1 && pendingOpen) {
      setPendingOpenState({ open: false, token: settledToken });
    }
    if (effectivePendingCompletions.length === 0 && pendingBusy.size > 0) {
      setPendingBusyState({ busy: EMPTY_BUSY_SET, token: settledToken });
    }
  }, [
    effectivePendingCompletions.length,
    pendingOpen,
    pendingBusy.size,
    settledToken,
  ]);

  // Track active->settled completion halo transitions.
  const transitionKey = [...primaryNodes, ...allSettled]
    .map((node) => `${node.id}:${tierOf(node)}`)
    .join(",");
  useLayoutEffect(() => {
    const nowTiers = new Map<string, StarTier>();
    const newlySettled: string[] = [];
    for (const node of [...primaryNodes, ...allSettled]) {
      const tier = tierOf(node);
      nowTiers.set(node.id, tier);
      const previous = prevTiersRef.current.get(node.id);
      if (tier === "settled" && previous !== undefined && previous !== "settled") {
        newlySettled.push(node.id);
      }
    }
    prevTiersRef.current = nowTiers;
    if (newlySettled.length === 0) return;

    setJustSettledIds((prev) => {
      const next = new Set(prev);
      for (const id of newlySettled) next.add(id);
      return next;
    });
    for (const id of newlySettled) {
      const existing = haloTimersRef.current.get(id);
      if (existing !== undefined) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        haloTimersRef.current.delete(id);
        if (!mountedRef.current) return;
        setJustSettledIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, COMPLETION_HALO_MS);
      haloTimersRef.current.set(id, timer);
    }
  }, [transitionKey]);

  // Live 1-second timer for running primary nodes only (zero idle timers).
  const hasLiveActive = active.some((node) => isLiveNode(node));
  useLayoutEffect(() => {
    if (!hasLiveActive) return;
    setTimerNow(Date.now());
    const interval = window.setInterval(() => {
      setTimerNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(interval);
    };
  }, [hasLiveActive]);

  // Measure real canvas width, subscribe to ResizeObserver & window resize, and
  // install Escape key dismissal + full unmount cleanup.
  useLayoutEffect(() => {
    mountedRef.current = true;
    const canvasEl = canvasRef.current;
    const rootEl = rootRef.current;

    const scheduleRelayout = (): void => {
      if (!mountedRef.current || layoutFrameRef.current !== 0) return;
      layoutFrameRef.current = window.requestAnimationFrame(() => {
        layoutFrameRef.current = 0;
        if (!mountedRef.current) return;
        const observed = pendingObservedWidthRef.current;
        pendingObservedWidthRef.current = undefined;
        const width = measureCanvasWidth(
          canvasRef.current,
          rootRef.current,
          observed,
          measuredWidthRef.current,
        );
        if (width > 0 && Math.abs(width - measuredWidthRef.current) >= 1) {
          measuredWidthRef.current = width;
          setMeasuredWidth(width);
        }
      });
    };

    const observeWidth = (observed?: number): void => {
      if (!mountedRef.current) return;
      pendingObservedWidthRef.current =
        typeof observed === "number" && Number.isFinite(observed) && observed > 0
          ? observed
          : undefined;
      const width = measureCanvasWidth(
        canvasRef.current,
        rootRef.current,
        observed,
        measuredWidthRef.current,
      );
      if (width <= 0) {
        scheduleRelayout();
        return;
      }
      if (Math.abs(width - measuredWidthRef.current) < 1) return;
      scheduleRelayout();
    };

    // Synchronous initial measurement so first paint gets the exact live width.
    const initial = measureCanvasWidth(canvasEl, rootEl, undefined, 0);
    if (initial > 0) {
      measuredWidthRef.current = initial;
      setMeasuredWidth(initial);
    } else {
      scheduleRelayout();
    }

    let resizeObserver: ResizeObserver | null = null;
    if (canvasEl && typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver((entries) => {
        const observed = entries[0]?.contentRect?.width;
        observeWidth(observed);
      });
      resizeObserver.observe(canvasEl);
    }
    const onWindowResize = (): void => observeWidth();
    window.addEventListener("resize", onWindowResize);

    const onGlobalKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (latestRef.current.pendingOpen) {
        event.preventDefault();
        setPendingOpenState({ open: false, token: latestRef.current.settledToken });
        return;
      }
      if (latestRef.current.hoverPopover) {
        event.preventDefault();
        closePopover();
      }
    };
    document.addEventListener("keydown", onGlobalKey);

    return () => {
      mountedRef.current = false;
      clearHoverTimers();
      for (const timer of haloTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      haloTimersRef.current.clear();
      const probe = loginReprobeRef.current;
      if (probe.timer !== undefined) {
        globalThis.clearTimeout(probe.timer);
        probe.timer = undefined;
      }
      probe.onFocus = null;
      if (layoutFrameRef.current !== 0) {
        window.cancelAnimationFrame(layoutFrameRef.current);
        layoutFrameRef.current = 0;
      }
      resizeObserver?.disconnect();
      window.removeEventListener("resize", onWindowResize);
      document.removeEventListener("keydown", onGlobalKey);
    };
  }, [clearHoverTimers, closePopover]);

  // Reposition popover after mount/update so viewport clamping stays exact.
  useLayoutEffect(() => {
    if (!hoverPopover) return;
    const rootEl = rootRef.current;
    const popEl = popoverRef.current;
    if (!rootEl || !popEl) return;
    positionPopoverElement(rootEl, popEl, hoverPopover.anchor, hoverPopover.id);
  }, [hoverPopover, effectiveState, lang]);

  // Handlers
  const handleHoverIn = (event: Event): void => {
    const target = canvasTarget(event.target);
    if (!target) return;
    setHoverHighlightId(target.id !== "brain" ? target.id : null);
    cancelClose();
    if (hoverTimerRef.current !== undefined) {
      window.clearTimeout(hoverTimerRef.current);
    }
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = undefined;
      if (!mountedRef.current) return;
      setHoverPopover({ id: target.id, anchor: target.el });
    }, HOVER_INTENT_MS);
  };

  const handleHoverOut = (event: Event): void => {
    const related = (event as MouseEvent | FocusEvent).relatedTarget;
    if (
      related instanceof HTMLElement &&
      related.closest("[data-star-popover]")
    ) {
      return;
    }
    if (hoverTimerRef.current !== undefined) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
    setHoverHighlightId(null);
    scheduleClose();
  };

  const handleNodeAreaClick = (event: Event): void => {
    if (
      event.target instanceof Element &&
      event.target.closest(
        "[data-star-settled-more], [data-star-settled-collapse]",
      )
    ) {
      event.preventDefault();
      event.stopPropagation();
      closePopover();
      setSettledExpandedState({
        expanded: !settledExpanded,
        token: settledToken,
      });
      return;
    }
    const target = canvasTarget(event.target);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    closePopover();
    if (target.id === "brain") {
      if (canActivateBrain) {
        onActivateOrchestration?.();
      }
      return;
    }
    onOpenFull?.(target.id);
  };

  const handleCanvasBlankClick = (event: Event): void => {
    if (canvasTarget(event.target)) return;
    if (
      event.target instanceof HTMLElement &&
      event.target.closest("[data-star-popover]")
    ) {
      return;
    }
    closePopover();
  };

  const handleCanvasKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      if (pendingOpen) {
        event.preventDefault();
        setPendingOpenState({ open: false, token: settledToken });
        return;
      }
      if (hoverPopover) {
        event.preventDefault();
        closePopover();
      }
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement.closest(
        "[data-star-settled-more], [data-star-settled-collapse]",
      )
    ) {
      return;
    }
    const focused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement.closest<HTMLElement>("[data-star-node]")
        : null;
    const id =
      focused?.dataset.starNode ?? hoverPopover?.id ?? primaryNodes[0]?.id;
    if (!id) return;
    if (id === "brain") {
      if (focused?.dataset.starNode === "brain" && canActivateBrain) {
        event.preventDefault();
        closePopover();
        onActivateOrchestration?.();
      }
      return;
    }
    event.preventDefault();
    closePopover();
    onOpenFull?.(id);
  };

  const handleAskBrainAttention = async (
    _nodes: readonly CockpitNode[],
    prompt: string,
  ): Promise<void> => {
    if (attentionBusy.askBrain || attentionBusy.dismiss) return;
    const actionToken = settledToken;
    setAttentionBusyState((prev) => ({
      askBrain: true,
      dismiss: prev.token === actionToken ? prev.dismiss : false,
      login: prev.token === actionToken ? prev.login : false,
      retry: prev.token === actionToken ? prev.retry : false,
      token: actionToken,
    }));
    try {
      if (
        !hostCanMessage ||
        typeof adapter?.prefillOrSendPrompt !== "function"
      ) {
        const copied = await copyText(prompt);
        onNotify?.(
          copied
            ? t("attention.banner.unavailableCopied")
            : t("attention.banner.unavailable"),
        );
        return;
      }
      await adapter.prefillOrSendPrompt(prompt);
    } catch {
      const copied = await copyText(prompt);
      onNotify?.(
        copied
          ? t("attention.banner.sendFailed")
          : t("attention.banner.unavailable"),
      );
    } finally {
      if (mountedRef.current && latestRef.current.settledToken === actionToken) {
        setAttentionBusyState((prev) => ({
          askBrain: false,
          dismiss: prev.token === actionToken ? prev.dismiss : false,
          login: prev.token === actionToken ? prev.login : false,
          retry: prev.token === actionToken ? prev.retry : false,
          token: actionToken,
        }));
      }
    }
  };

  const stopLoginReprobe = useCallback((): void => {
    const probe = loginReprobeRef.current;
    probe.seq += 1;
    if (probe.timer !== undefined) {
      globalThis.clearTimeout(probe.timer);
      probe.timer = undefined;
    }
    if (probe.onFocus && typeof window !== "undefined") {
      window.removeEventListener("focus", probe.onFocus);
    }
    probe.onFocus = null;
  }, []);

  /**
   * Bounded post-login re-probe: re-checks executors on window focus and a few
   * spaced ticks (within ~60s) after launching login, stopping as soon as the
   * target executor is ready again or the view unmounts.
   */
  const startLoginReprobe = useCallback(
    (executor: string): void => {
      stopLoginReprobe();
      if (typeof adapter?.probeExecutors !== "function") return;
      const probe = loginReprobeRef.current;
      const seq = probe.seq;
      const delaysMs = [2_500, 6_000, 12_000, 20_000, 20_000];
      const intervalOf = (elapsedMs: number): number => {
        if (elapsedMs >= 60_000) return 60_000;
        for (const delay of delaysMs) {
          if (elapsedMs <= delay) return delay;
        }
        return 60_000;
      };
      let elapsedMs = 0;
      let nextTickAt = 0;
      let stopped = false;
      const cleanup = (): void => {
        stopped = true;
        if (loginReprobeRef.current.seq !== seq) return;
        if (probe.timer !== undefined) {
          globalThis.clearTimeout(probe.timer);
          probe.timer = undefined;
        }
        if (probe.onFocus && typeof window !== "undefined") {
          window.removeEventListener("focus", probe.onFocus);
        }
        probe.onFocus = null;
      };
      const executorReady = (
        executors: readonly CockpitState["executors"][number][],
      ): boolean => {
        const match = executors.find((item) => item.name === executor);
        if (!match || !match.available) return false;
        return !(match.readiness === "needs_setup" && match.readinessReason === "auth_expired");
      };
      const run = async (): Promise<void> => {
        if (stopped || !mountedRef.current || loginReprobeRef.current.seq !== seq) return;
        try {
          const executors = await adapter.probeExecutors!();
          if (!mountedRef.current || loginReprobeRef.current.seq !== seq) return;
          setLocalExecutorsState({ forState: statePropRef.current, executors });
          if (executorReady(executors)) cleanup();
        } catch {
          // Transient probe failures are retried on the next tick.
        }
      };
      const tick = (): void => {
        probe.timer = undefined;
        if (stopped || !mountedRef.current || loginReprobeRef.current.seq !== seq) return;
        nextTickAt = elapsedMs + intervalOf(elapsedMs);
        probe.timer = globalThis.setTimeout(() => {
          elapsedMs = Math.min(60_000, nextTickAt);
          void run().finally(() => {
            if (stopped || !mountedRef.current || loginReprobeRef.current.seq !== seq) return;
            if (elapsedMs < 60_000) tick();
            else cleanup();
          });
        }, nextTickAt - elapsedMs);
      };
      const onFocus = (): void => {
        void run();
      };
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("focus", onFocus);
        probe.onFocus = onFocus;
      }
      tick();
    },
    [adapter, stopLoginReprobe],
  );

  const handleExecutorLoginAttention = async (
    executor: string,
    node: CockpitNode,
  ): Promise<void> => {
    if (
      attentionBusy.login ||
      attentionBusy.retry ||
      attentionBusy.dismiss ||
      attentionBusy.askBrain
    ) {
      return;
    }
    const agentLabel = executorDisplayName(executor);
    if (typeof adapter?.openExecutorLogin !== "function") {
      onNotify?.(t("toast.executorLoginFailed", { error: agentLabel }));
      return;
    }
    const actionToken = settledToken;
    setAttentionBusyState((prev) => ({
      askBrain: prev.token === actionToken ? prev.askBrain : false,
      dismiss: prev.token === actionToken ? prev.dismiss : false,
      login: true,
      retry: prev.token === actionToken ? prev.retry : false,
      token: actionToken,
    }));
    try {
      const result = await adapter.openExecutorLogin(executor);
      if (!result.launched) {
        if (result.command) {
          try {
            await copyText(result.command);
          } catch {
            // Clipboard may be unavailable; the toast still shows the command.
          }
        }
        onNotify?.(t("toast.executorLoginFallback", { command: result.command }));
      } else {
        onNotify?.(t("toast.executorLoginOpened", { executor: agentLabel }));
      }
      void node;
      if (mountedRef.current) startLoginReprobe(executor);
    } catch (error) {
      onNotify?.(
        t("toast.executorLoginFailed", {
          error: error instanceof Error && error.message ? error.message : agentLabel,
        }),
      );
    } finally {
      if (mountedRef.current && latestRef.current.settledToken === actionToken) {
        setAttentionBusyState((prev) => ({
          askBrain: prev.token === actionToken ? prev.askBrain : false,
          dismiss: prev.token === actionToken ? prev.dismiss : false,
          login: false,
          retry: prev.token === actionToken ? prev.retry : false,
          token: actionToken,
        }));
      }
    }
  };

  const handleRetryAttentionTask = async (
    node: CockpitNode,
  ): Promise<void> => {
    if (attentionBusy.retry || attentionBusy.login || attentionBusy.dismiss) {
      return;
    }
    if (typeof adapter?.retryTask !== "function") {
      onNotify?.(t("toast.retryFailed", { error: "" }).trim());
      return;
    }
    const targetJobId = (
      node.attention?.sourceJobId ||
      node.jobId ||
      node.id ||
      ""
    ).trim();
    if (!targetJobId) return;
    const actionToken = settledToken;
    setAttentionBusyState((prev) => ({
      askBrain: prev.token === actionToken ? prev.askBrain : false,
      dismiss: prev.token === actionToken ? prev.dismiss : false,
      login: prev.token === actionToken ? prev.login : false,
      retry: true,
      token: actionToken,
    }));
    try {
      await adapter.retryTask(targetJobId);
      onNotify?.(t("toast.retryingTask"));
    } catch (error) {
      onNotify?.(
        t("toast.retryFailed", {
          error: error instanceof Error && error.message ? error.message : "",
        }),
      );
    } finally {
      if (mountedRef.current && latestRef.current.settledToken === actionToken) {
        setAttentionBusyState((prev) => ({
          askBrain: prev.token === actionToken ? prev.askBrain : false,
          dismiss: prev.token === actionToken ? prev.dismiss : false,
          login: prev.token === actionToken ? prev.login : false,
          retry: false,
          token: actionToken,
        }));
      }
    }
  };

  const handleDismissAttentionBanner = async (
    nodes: readonly CockpitNode[],
  ): Promise<void> => {
    if (attentionBusy.dismiss || attentionBusy.askBrain) return;
    if (typeof adapter?.dismissAttention !== "function") {
      onNotify?.(t("attention.banner.dismissFailed"));
      return;
    }
    const targets = [
      ...new Set(
        nodes
          .map((node) => node.attention?.sourceJobId || node.jobId || node.id)
          .filter(Boolean),
      ),
    ];
    if (targets.length === 0) return;
    const actionToken = settledToken;
    setAttentionBusyState((prev) => ({
      askBrain: prev.token === actionToken ? prev.askBrain : false,
      dismiss: true,
      login: prev.token === actionToken ? prev.login : false,
      retry: prev.token === actionToken ? prev.retry : false,
      token: actionToken,
    }));
    try {
      let failed = false;
      for (const jobId of targets) {
        try {
          await adapter.dismissAttention(jobId);
        } catch {
          failed = true;
        }
      }
      onNotify?.(
        failed
          ? t("attention.banner.dismissFailed")
          : t("attention.banner.dismissed"),
      );
    } finally {
      if (mountedRef.current && latestRef.current.settledToken === actionToken) {
        setAttentionBusyState((prev) => ({
          askBrain: prev.token === actionToken ? prev.askBrain : false,
          dismiss: false,
          login: prev.token === actionToken ? prev.login : false,
          retry: prev.token === actionToken ? prev.retry : false,
          token: actionToken,
        }));
      }
    }
  };

  const handleOnboardingAction = async (
    action: OnboardingAction,
  ): Promise<void> => {
    if (action === "recheck") {
      if (
        onboardingRecheckBusy ||
        typeof adapter?.probeExecutors !== "function"
      ) {
        return;
      }
      setOnboardingRecheckBusy(true);
      try {
        const executors = await adapter.probeExecutors();
        if (mountedRef.current) {
          setLocalExecutorsState({ forState: stateProp, executors });
        }
        onNotify?.(t("settings.probed"));
      } catch {
        onNotify?.(t("settings.failed"));
      } finally {
        if (mountedRef.current) {
          setOnboardingRecheckBusy(false);
        }
      }
      return;
    }

    if (action === "copy-starter") {
      const copyKeys = onboardingCopyKeys(hostId);
      const copied = await copyText(t(copyKeys.starterPrompt));
      onNotify?.(
        copied
          ? t("onboarding.starterCopied")
          : t(copyKeys.starterCopyFailed),
      );
      return;
    }

    if (action === "open-settings") {
      onOpenSettings?.();
      return;
    }

    if (action === "dismiss-onboarding") {
      setOnboardingDismissedLocal(true);
      try {
        await adapter?.dismissOnboarding?.("onboarding");
      } catch {
        // Optimistic hide stays in place if the daemon is momentarily unreachable.
      }
    }
  };

  const handlePendingAction = async (
    payload: PendingCapsuleActionPayload,
  ): Promise<void> => {
    const { action, id = "", all, autoOnly } = payload;
    if (latestRef.current.pendingBusy.size > 0) return;
    const items = latestRef.current.effectivePendingCompletions;
    const targetItems = autoOnly
      ? items.filter((item) => pendingIsAuto(item))
      : items;
    const ids = all || !id ? targetItems.map((item) => item.id) : [id];
    if (ids.length === 0) return;
    const handler =
      action === "report"
        ? latestRef.current.onReportPending
        : action === "hold"
          ? latestRef.current.onHoldPending
          : latestRef.current.onDismissPending;
    if (!handler) {
      latestRef.current.onNotify?.(
        t(
          action === "report"
            ? "pending.failedReport"
            : action === "hold"
              ? "pending.failedHold"
              : "pending.failedDismiss",
        ),
      );
      return;
    }
    const actionToken = latestRef.current.settledToken;
    const key = `${all || !id ? "all" : id}:${action}`;
    setPendingBusyState({ busy: new Set([key]), token: actionToken });
    try {
      await handler(ids);
    } catch {
      latestRef.current.onNotify?.(
        t(
          action === "report"
            ? "pending.failedReport"
            : action === "hold"
              ? "pending.failedHold"
              : "pending.failedDismiss",
        ),
      );
    } finally {
      if (mountedRef.current && latestRef.current.settledToken === actionToken) {
        setPendingBusyState({ busy: EMPTY_BUSY_SET, token: actionToken });
        const remaining = latestRef.current.effectivePendingCompletions.length;
        if (all || !id || remaining <= 1) {
          setPendingOpenState({ open: false, token: actionToken });
        }
      }
    }
  };

  // Resolve active hover popover target.
  const hoveredNode =
    hoverPopover && hoverPopover.id !== "brain"
      ? allNodes.find((node) => node.id === hoverPopover.id) ?? null
      : null;
  const showPopover = Boolean(
    hoverPopover && (hoverPopover.id === "brain" || hoveredNode),
  );
  const hoveredAttempt = hoveredNode ? currentAttempt(hoveredNode) : null;
  const hoveredPending =
    hoveredNode && hoveredAttempt
      ? nodeNeedsPending(hoveredNode, pendingIds) ||
        nodeNeedsPending(hoveredAttempt.node, pendingIds)
      : false;

  const brainStyle: Record<string, string> = {
    "--brain-hue": palette.hue,
    "--brain-accent": palette.accent,
    "--brain-glow": palette.glow,
    "--brain-arc": palette.arc,
  };
  if (brainPlaced) {
    brainStyle.left = `${brainPlaced.x.toFixed(1)}px`;
    brainStyle.top = `${brainPlaced.y.toFixed(1)}px`;
    brainStyle.width = `${brainPlaced.size}px`;
    brainStyle.height = `${brainPlaced.size}px`;
  }

  const trailingSlot = layout?.settledTrailingOrb ?? null;

  return (
    <div
      ref={rootRef}
      class={`gi-star-map${compact ? " is-compact" : ""}`}
      data-ui-language={lang}
    >
      <div class="gi-star" data-star="">
        <div
          ref={canvasRef}
          class={`gi-star-canvas${isIdleOnly ? " is-idle" : ""}`}
          data-star-canvas=""
          data-brain-orchestration={orchestrationActive ? "active" : "standby"}
          data-safe-left={layout ? String(layout.safe.left) : undefined}
          data-safe-right={layout ? String(layout.safe.right) : undefined}
          data-safe-top={layout ? String(layout.safe.top) : undefined}
          data-safe-bottom={layout ? String(layout.safe.bottom) : undefined}
          style={layout ? { height: `${layout.height}px` } : undefined}
          tabIndex={0}
          role="group"
          aria-label={t("view.starMapShort")}
          onClick={handleCanvasBlankClick}
          onKeyDown={handleCanvasKeyDown}
        >
          <svg
            class="gi-star-svg"
            aria-hidden="true"
            width={layout ? String(layout.width) : undefined}
            height={layout ? String(Math.round(layout.height)) : undefined}
            viewBox={
              layout
                ? `0 0 ${layout.width} ${Math.round(layout.height)}`
                : undefined
            }
          >
            {tetherPaths.map((edge) => (
              <path
                key={edge.key}
                class={edge.className}
                data-edge-from={edge.from}
                data-edge-to={edge.to}
                d={edge.d}
              />
            ))}
          </svg>

          <div
            class="gi-star-primary"
            data-star-primary=""
            onClick={handleNodeAreaClick}
            onMouseOver={handleHoverIn}
            onMouseOut={handleHoverOut}
            onFocusIn={handleHoverIn}
            onFocusOut={handleHoverOut}
          >
            <button
              type="button"
              class="gi-star-brain"
              data-star-node="brain"
              data-brain-state={palette.state}
              data-orchestration={orchestrationActive ? "active" : "standby"}
              data-brain-activatable={canActivateBrain ? "true" : "false"}
              data-context-telemetry={showContextTelemetry ? "true" : "false"}
              data-context-tone={contextTone}
              data-safe-left={
                brainPlaced ? brainPlaced.bounds.left.toFixed(1) : undefined
              }
              data-safe-right={
                brainPlaced ? brainPlaced.bounds.right.toFixed(1) : undefined
              }
              data-safe-top={
                brainPlaced ? brainPlaced.bounds.top.toFixed(1) : undefined
              }
              data-safe-bottom={
                brainPlaced ? brainPlaced.bounds.bottom.toFixed(1) : undefined
              }
              style={brainStyle}
              title={brainLabel}
              aria-label={brainLabel}
            >
              <span class="gi-star-brain-ring" aria-hidden="true">
                {showContextTelemetry ? (
                  <svg viewBox="0 0 68 68" class="gi-context-arc-svg">
                    <circle
                      class="gi-context-arc-track"
                      cx="34"
                      cy="34"
                      r="31"
                    />
                    <circle
                      class="gi-context-arc"
                      data-brain-arc=""
                      cx="34"
                      cy="34"
                      r="31"
                      style={{
                        strokeDasharray: `${(circumference * pct) / 100} ${circumference}`,
                      }}
                    />
                  </svg>
                ) : null}
                <OrbCanvas
                  isBrain
                  size={58}
                  orbState={brainOrbState}
                  vendor={brain.vendor as OrbVendor}
                  modelProvider={brain.model || brain.provider}
                  brainState={palette.state}
                  orchestrationActive={orchestrationActive}
                />
                <span
                  class="gi-star-brain-power"
                  data-brain-power=""
                  aria-hidden="true"
                  hidden={!canActivateBrain}
                >
                  <svg
                    class="gi-star-brain-power-icon"
                    viewBox="0 0 24 24"
                    width="13"
                    height="13"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path d="M12 3v8" />
                    <path d="M6.34 6.64a8 8 0 1 0 11.32 0" />
                  </svg>
                </span>
              </span>
              {showContextTelemetry ? (
                <span class="gi-context-badge mono" data-context-badge="">
                  {t("context.badge", {
                    pct: Math.round(pct),
                    tokens: compactTokenText(
                      effectiveState.context.totalUsedTokens ||
                        effectiveState.context.tokens,
                    ),
                  })}
                </span>
              ) : null}
            </button>

            {primaryNodes.map((node) => {
              const tier = tierOf(node);
              const isBridge = tier === "bridge";
              const variant = isBridge ? "bridge" : tier;
              const orbSize = isBridge
                ? STAR_BRIDGE_SIZE
                : tier === "alert"
                  ? 42
                  : 58;
              const placed = placedById.get(node.id);
              const isHovered = effectiveHighlightId === node.id;
              const isRelated = !isHovered && hoverRelated.has(node.id);
              const hasPending = nodeNeedsPending(node, pendingIds);
              const isLive = isLiveNode(node);
              const elapsed = Math.max(
                0,
                node.elapsedSec +
                  (isLive ? (timerNow - timerAnchorRef.current) / 1000 : 0),
              );
              const nodeStyle: Record<string, string> = {};
              if (placed) {
                nodeStyle.left = `${placed.x.toFixed(1)}px`;
                nodeStyle.top = `${placed.y.toFixed(1)}px`;
                nodeStyle["--star-size"] = `${placed.size}px`;
              }
              const nodeClasses = [
                "gi-star-node",
                tier === "alert" ? "is-alert" : "",
                tier === "active" ? "is-active" : "",
                isBridge ? "is-bridge" : "",
                justSettledIds.has(node.id) ? "just-settled" : "",
                hasPending ? "has-pending" : "",
                isHovered ? "is-hovered" : "",
                isRelated ? "is-related" : "",
              ]
                .filter(Boolean)
                .join(" ");

              return (
                <button
                  key={node.id}
                  type="button"
                  class={nodeClasses}
                  data-star-node={node.id}
                  data-variant={variant}
                  data-tier={tier}
                  data-tone={toneFor(node.tone)}
                  data-safe-left={
                    placed ? placed.bounds.left.toFixed(1) : undefined
                  }
                  data-safe-right={
                    placed ? placed.bounds.right.toFixed(1) : undefined
                  }
                  data-safe-top={
                    placed ? placed.bounds.top.toFixed(1) : undefined
                  }
                  data-safe-bottom={
                    placed ? placed.bounds.bottom.toFixed(1) : undefined
                  }
                  style={nodeStyle}
                  title={
                    isBridge
                      ? `${node.title} · ${statusLabel(node)}`
                      : undefined
                  }
                  aria-label={
                    isBridge
                      ? `${node.title} · ${statusLabel(node)} · ${t("popover.dependsOn")}`
                      : `${node.title} · ${statusLabel(node)} · ${node.subtitle || modelDisplayName(node.provider)}`
                  }
                >
                  <OrbCanvas
                    orbKey={`star:${node.id}`}
                    size={orbSize}
                    orbState={
                      (isBridge ? "completed" : node.orbState ?? "queued") as OrbState
                    }
                    vendor={node.vendor as OrbVendor}
                    modelProvider={node.model || node.provider}
                  />
                  {isBridge ? (
                    <>
                      <span class="gi-star-bridge-ring" aria-hidden="true" />
                      <span class="gi-star-bridge-glow" aria-hidden="true" />
                    </>
                  ) : (
                    <>
                      <StarModelBadgeView
                        provider={node.provider}
                        model={node.model}
                      />
                      <span class="gi-star-caption">
                        <span
                          class="gi-star-title"
                          data-star-title=""
                          title={node.title}
                        >
                          {shortNodeTitle(node.title)}
                        </span>
                        <span
                          class={`gi-star-timer mono${isLive ? " is-live" : ""}`}
                          data-star-timer=""
                          hidden={!node.jobId}
                        >
                          {formatElapsed(elapsed)}
                        </span>
                      </span>
                    </>
                  )}
                </button>
              );
            })}
          </div>

          <div
            class="gi-star-settled"
            data-star-settled=""
            hidden={totalCount === 0}
            style={
              layout
                ? {
                    "--settled-header-y": `${Math.max(0, layout.settledHeaderY - 10).toFixed(1)}px`,
                  }
                : undefined
            }
            onClick={handleNodeAreaClick}
            onMouseOver={handleHoverIn}
            onMouseOut={handleHoverOut}
            onFocusIn={handleHoverIn}
            onFocusOut={handleHoverOut}
          >
            <div class="gi-star-settled-bar">
              <span
                class="gi-star-settled-label"
                data-star-settled-label=""
              >
                {totalCount > 0
                  ? t("star.settledCount", { n: totalCount })
                  : t("star.settled")}
              </span>
            </div>
            <div class="gi-star-gems" data-star-gems="">
              {visibleSettled.map((node) => {
                const placed = placedById.get(node.id);
                const isResolvedFailure =
                  node.attention.resolved === true &&
                  (node.attention.code === "failed" ||
                    node.attention.resolvedBy === "superseded" ||
                    node.tone === "fail" ||
                    /fail|error|cancel/.test((node.status || "").toLowerCase()));
                const isHovered = effectiveHighlightId === node.id;
                const isRelated = !isHovered && hoverRelated.has(node.id);
                const hasPending = nodeNeedsPending(node, pendingIds);
                const gemStyle: Record<string, string> = {
                  "--gem-color": isResolvedFailure
                    ? "#b45a5a"
                    : gemColor(node.provider),
                };
                if (placed) {
                  gemStyle.left = `${placed.x.toFixed(1)}px`;
                  gemStyle.top = `${placed.y.toFixed(1)}px`;
                  gemStyle["--star-size"] = `${placed.size}px`;
                }
                const gemClasses = [
                  "gi-star-gem",
                  isResolvedFailure ? "is-resolved-failure" : "",
                  justSettledIds.has(node.id) ? "just-settled" : "",
                  hasPending ? "has-pending" : "",
                  isHovered ? "is-hovered" : "",
                  isRelated ? "is-related" : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                const gemTitle = `${node.title} · ${statusLabel(node)}`;

                return (
                  <button
                    key={node.id}
                    type="button"
                    class={gemClasses}
                    data-star-node={node.id}
                    data-provider={node.provider}
                    data-resolved-by={node.attention.resolvedBy || ""}
                    data-resolved-failure={isResolvedFailure ? "1" : "0"}
                    data-safe-left={
                      placed ? placed.bounds.left.toFixed(1) : undefined
                    }
                    data-safe-right={
                      placed ? placed.bounds.right.toFixed(1) : undefined
                    }
                    data-safe-top={
                      placed ? placed.bounds.top.toFixed(1) : undefined
                    }
                    data-safe-bottom={
                      placed ? placed.bounds.bottom.toFixed(1) : undefined
                    }
                    style={gemStyle}
                    title={gemTitle}
                    aria-label={gemTitle}
                  >
                    <OrbCanvas
                      orbKey={`gem:${node.id}`}
                      size={14}
                      orbState="completed"
                      vendor={node.vendor as OrbVendor}
                      modelProvider={node.provider}
                    />
                    <span class="gi-star-gem-glow" aria-hidden="true" />
                  </button>
                );
              })}

              {collapsible ? (
                settledExpanded ? (
                  <button
                    key="__settled-action"
                    type="button"
                    class="gi-star-settled-orb is-collapse"
                    data-star-settled-collapse=""
                    data-orb-mode="collapse"
                    aria-expanded="true"
                    title={t("star.settledCollapse")}
                    aria-label={t("star.settledCollapse")}
                    data-grid-row={
                      trailingSlot ? String(trailingSlot.row) : undefined
                    }
                    data-grid-col={
                      trailingSlot ? String(trailingSlot.column) : undefined
                    }
                    data-safe-left={
                      trailingSlot
                        ? trailingSlot.bounds.left.toFixed(1)
                        : undefined
                    }
                    data-safe-right={
                      trailingSlot
                        ? trailingSlot.bounds.right.toFixed(1)
                        : undefined
                    }
                    data-safe-top={
                      trailingSlot
                        ? trailingSlot.bounds.top.toFixed(1)
                        : undefined
                    }
                    data-safe-bottom={
                      trailingSlot
                        ? trailingSlot.bounds.bottom.toFixed(1)
                        : undefined
                    }
                    style={
                      trailingSlot
                        ? {
                            left: `${trailingSlot.x.toFixed(1)}px`,
                            top: `${trailingSlot.y.toFixed(1)}px`,
                          }
                        : undefined
                    }
                  >
                    <svg
                      class="gi-star-settled-orb-icon"
                      viewBox="0 0 12 12"
                      aria-hidden="true"
                    >
                      <path
                        d="M2.75 7.5 6 4.25 9.25 7.5"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </button>
                ) : (
                  <button
                    key="__settled-action"
                    type="button"
                    class="gi-star-settled-orb is-more mono"
                    data-star-settled-more={String(hiddenCount)}
                    data-orb-mode="more"
                    aria-expanded="false"
                    title={t("star.settledExpandTitle", { n: hiddenCount })}
                    aria-label={t("star.settledExpandTitle", { n: hiddenCount })}
                    data-grid-row={
                      trailingSlot ? String(trailingSlot.row) : undefined
                    }
                    data-grid-col={
                      trailingSlot ? String(trailingSlot.column) : undefined
                    }
                    data-safe-left={
                      trailingSlot
                        ? trailingSlot.bounds.left.toFixed(1)
                        : undefined
                    }
                    data-safe-right={
                      trailingSlot
                        ? trailingSlot.bounds.right.toFixed(1)
                        : undefined
                    }
                    data-safe-top={
                      trailingSlot
                        ? trailingSlot.bounds.top.toFixed(1)
                        : undefined
                    }
                    data-safe-bottom={
                      trailingSlot
                        ? trailingSlot.bounds.bottom.toFixed(1)
                        : undefined
                    }
                    style={
                      trailingSlot
                        ? {
                            left: `${trailingSlot.x.toFixed(1)}px`,
                            top: `${trailingSlot.y.toFixed(1)}px`,
                          }
                        : undefined
                    }
                  >
                    {t("star.settledMore", { n: hiddenCount })}
                  </button>
                )
              ) : null}
            </div>
          </div>
        </div>

        <div
          class="gi-star-attention-host"
          data-star-attention=""
          hidden={attentionNodes.length === 0}
        >
          {attentionNodes.length > 0 ? (
            <AttentionBanner
              nodes={attentionNodes}
              askBrainBusy={attentionBusy.askBrain}
              dismissBusy={attentionBusy.dismiss}
              loginBusy={attentionBusy.login}
              retryBusy={attentionBusy.retry}
              hostCanMessage={hostCanMessage}
              canDismiss={typeof adapter?.dismissAttention === "function"}
              canRetry={typeof adapter?.retryTask === "function"}
              onAskBrain={(nodes, prompt) =>
                void handleAskBrainAttention(nodes, prompt)
              }
              onSignIn={(executor, node) =>
                void handleExecutorLoginAttention(executor, node)
              }
              onRetry={(node) => void handleRetryAttentionTask(node)}
              onLocateError={(nodeId) => {
                closePopover();
                onOpenFull?.(nodeId);
              }}
              onDismiss={(nodes) => void handleDismissAttentionBanner(nodes)}
            />
          ) : null}
        </div>

        <div
          class="gi-star-onboarding-host"
          data-star-onboarding=""
          hidden={!showOnboarding}
        >
          {showOnboarding ? (
            <OnboardingCard
              state={effectiveState}
              onboardingDismissedLocal={onboardingDismissedLocal}
              recheckBusy={onboardingRecheckBusy}
              onAction={(action) => void handleOnboardingAction(action)}
            />
          ) : null}
        </div>

        <div
          class="gi-star-pending-host"
          data-star-pending=""
          hidden={effectivePendingCompletions.length === 0}
        >
          {effectivePendingCompletions.length > 0 ? (
            <PendingCapsule
              key={settledToken}
              items={effectivePendingCompletions}
              expanded={pendingOpen}
              busy={pendingBusy}
              onToggle={() =>
                setPendingOpenState({
                  open: !pendingOpen,
                  token: settledToken,
                })
              }
              onAction={(payload) => void handlePendingAction(payload)}
            />
          ) : null}
        </div>

        <div
          ref={popoverRef}
          class="gi-star-popover"
          data-star-popover=""
          data-pop-id={showPopover ? hoverPopover?.id : undefined}
          hidden={!showPopover}
          role="dialog"
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          {showPopover && hoverPopover?.id === "brain" ? (
            <ContextPopover
              context={effectiveState.context}
              brainProvider={brainIdentity}
              supportsContextTelemetry={showContextTelemetry}
              standbyActivatable={canActivateBrain}
            />
          ) : showPopover && hoveredNode && hoveredAttempt ? (
            <NodePopover
              base={hoveredNode}
              node={hoveredAttempt.node}
              pending={hoveredPending}
              onLocateError={(nodeId) => {
                closePopover();
                onOpenFull?.(nodeId);
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
