/**
 * Interactive Star Map controller (`MiniTopology`).
 *
 * Manages live DOM orb refs, layout/ResizeObserver synchronization, Brain Orb
 * orchestration toggle and two-step pause confirmation, hover-intent popovers,
 * pending-capsule actions, onboarding actions, timers, and keyboard controls.
 */

import { copyText } from "../httpClient";
import { mountOrbs, updateOrb } from "../../orbs";
import type { OrbState, OrbVendor } from "../../orbs";
import { brainOrbPalette, modelDisplayName } from "../../orbFamily";
import { t } from "../../i18n";
import {
  computeStarMapLayout,
  starConnectedComponent,
  starMapPartition,
  starTierFor,
  type StarMapLayout,
  type StarTier,
} from "../topoLayout";
import type {
  CockpitAdapter,
  CockpitContext,
  CockpitNode,
  CockpitPendingCompletion,
  CockpitState,
} from "../cockpitContract";
import {
  applyStarModelBadge,
  brainButtonMarkup,
  buildTetherPathsMarkup,
  compactTokenText,
  COMPLETION_HALO_MS,
  formatElapsed,
  gemButtonMarkup,
  gemColor,
  HOVER_INTENT_MS,
  isLiveNode,
  primaryNodeMarkup,
  shortNodeTitle,
  starMapShellMarkup,
  statusLabel,
  syntheticBrain,
  toneFor,
  TTL_HEAVY_CONTEXT_TOKENS,
  TTL_WARNING_MAX_SEC,
  TTL_WARNING_RATIO,
  type MiniTopoOptions,
} from "./markup";
import {
  pendingCapsuleMarkup,
  PendingCountdownTicker,
  pendingIsAuto,
  pendingJobIds,
} from "./capsule";
import { renderOnboardingMarkup } from "./onboarding";
import {
  contextPopoverHtml,
  currentAttempt,
  nodePopoverHtml,
  positionPopoverElement,
} from "./popover";

interface NodeRefs {
  button: HTMLButtonElement;
  canvas: HTMLCanvasElement;
  badge: HTMLElement;
  title: HTMLElement;
  timer: HTMLElement;
  signature: string;
}

export class MiniTopology {
  private readonly root: HTMLElement;
  private readonly adapter: CockpitAdapter | undefined;
  private readonly onOpenFull: ((nodeId?: string) => void) | undefined;
  private readonly compact: boolean;
  private readonly onReportPending:
    | ((ids: readonly string[]) => Promise<void> | void)
    | undefined;
  private readonly onDismissPending:
    | ((ids: readonly string[]) => Promise<void> | void)
    | undefined;
  private readonly onHoldPending:
    | ((ids: readonly string[]) => Promise<void> | void)
    | undefined;
  private readonly onOpenSettings: (() => void) | undefined;
  private readonly onNotify: ((message: string) => void) | undefined;
  private readonly pendingCompletionsOption:
    | readonly CockpitPendingCompletion[]
    | undefined;

  private readonly canvasEl: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly primaryEl: HTMLElement;
  private readonly settledEl: HTMLElement;
  private readonly gemsEl: HTMLElement;
  private readonly settledLabel: HTMLElement;
  private readonly settledHint: HTMLElement;
  private readonly onboardingEl: HTMLElement;
  private readonly pendingEl: HTMLElement;
  private readonly brainButton: HTMLButtonElement;
  private readonly brainCanvas: HTMLCanvasElement;
  private readonly brainArc: SVGCircleElement;
  private readonly brainBadge: HTMLElement;
  private readonly brainTtl: HTMLElement;
  private readonly brainArmRing: SVGCircleElement;
  private readonly popover: HTMLElement;

  private state: CockpitState | null = null;
  private layout: StarMapLayout | null = null;
  private brainPauseArmed = false;
  private brainPauseArmedAt = 0;
  private brainPauseArmTimer: ReturnType<typeof setTimeout> | undefined;
  private brainPauseRewindTimer: ReturnType<typeof setTimeout> | undefined;
  private orchestrationBusy = false;
  private readonly nodeRefs = new Map<string, NodeRefs>();
  private readonly gemRefs = new Map<string, HTMLButtonElement>();
  private pendingJobIds = new Set<string>();
  private pendingSignature = "";
  private pendingOpen = false;
  private readonly pendingBusy = new Set<string>();
  private readonly pendingCountdown: PendingCountdownTicker;
  private onboardingSignature = "";
  private onboardingDismissedLocal = false;
  private legacyBannerDismissedLocal = false;
  private onboardingRecheckBusy = false;
  private readonly tiers = new Map<string, StarTier>();
  /** Tier override for settled ancestors promoted to in-stage bridge micro-orbs. */
  private readonly stageTiers = new Map<string, StarTier>();
  private readonly justSettled = new Set<string>();
  private hoverId: string | null = null;
  private hoverHighlightId: string | null = null;
  private hoverRelated = new Set<string>();
  private hoverTimer: number | undefined;
  private closeTimer: number | undefined;
  private haloTimers = new Map<string, number>();
  private timerInterval: number | undefined;
  private timerAnchor = 0;
  private frame = 0;
  private layoutFrame = 0;
  private disposed = false;
  /** Last width used for BOTH the layout and the SVG viewBox (one system). */
  private measuredWidth = 0;
  private lastLayoutWidth = 0;
  private readonly resizeObserver: ResizeObserver | null = null;

  private readonly onWindowResize = (): void => {
    this.observeWidth();
  };

  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && this.brainPauseArmed) {
      event.preventDefault();
      this.disarmBrainPause({ rewind: true });
      return;
    }
    if (event.key === "Escape" && this.pendingOpen) {
      event.preventDefault();
      this.pendingOpen = false;
      this.syncPendingHud();
      return;
    }
    if (event.key === "Escape" && this.hoverId) {
      event.preventDefault();
      this.closePopover();
    }
  };
  private readonly onDocumentClick = (event: Event): void => {
    if (!this.brainPauseArmed) return;
    if (event.target instanceof Node && this.brainButton.contains(event.target)) return;
    this.disarmBrainPause({ rewind: true });
  };
  private readonly onStarClick = (event: Event): void => this.onCanvasClick(event);
  private readonly onPendingClick = (event: Event): void => {
    void this.handlePendingClick(event);
  };
  private readonly onOnboardingClick = (event: Event): void => {
    void this.handleOnboardingClick(event);
  };
  private readonly onStarHoverIn = (event: Event): void => this.onHoverIn(event);
  private readonly onStarHoverOut = (event: Event): void => this.onHoverOut(event);
  private readonly onPopoverEnter = (): void => this.cancelClose();
  private readonly onPopoverLeave = (): void => this.scheduleClose();
  private readonly onCanvasBlankClick = (event: Event): void => this.onBlankClick(event);
  private readonly onCanvasKeyDown = (event: KeyboardEvent): void => {
    this.handleKey(event);
  };

  constructor(root: HTMLElement, options: MiniTopoOptions = {}) {
    this.root = root;
    this.adapter = options.adapter;
    this.onOpenFull = options.onOpenFull;
    this.compact = Boolean(options.compact);
    this.onReportPending = options.onReportPending;
    this.onDismissPending = options.onDismissPending;
    this.onHoldPending = options.onHoldPending;
    this.onOpenSettings = options.onOpenSettings;
    this.onNotify = options.onNotify;
    this.pendingCompletionsOption = options.pendingCompletions;
    root.classList.add("gi-star-map");
    if (this.compact) root.classList.add("is-compact");
    root.innerHTML = starMapShellMarkup();

    this.canvasEl = root.querySelector<HTMLElement>("[data-star-canvas]")!;
    this.svg = root.querySelector<SVGSVGElement>(".gi-star-svg")!;
    this.primaryEl = root.querySelector<HTMLElement>("[data-star-primary]")!;
    this.settledEl = root.querySelector<HTMLElement>("[data-star-settled]")!;
    this.gemsEl = root.querySelector<HTMLElement>("[data-star-gems]")!;
    this.settledLabel = root.querySelector<HTMLElement>("[data-star-settled-label]")!;
    this.settledHint = root.querySelector<HTMLElement>("[data-star-settled-hint]")!;
    this.onboardingEl = root.querySelector<HTMLElement>("[data-star-onboarding]")!;
    this.pendingEl = root.querySelector<HTMLElement>("[data-star-pending]")!;
    this.popover = root.querySelector<HTMLElement>("[data-star-popover]")!;
    this.pendingCountdown = new PendingCountdownTicker(
      () => this.pendingEl,
      () => this.state?.pendingCompletions ?? [],
    );

    const brain = document.createElement("button");
    brain.type = "button";
    brain.className = "gi-star-brain";
    brain.dataset.starNode = "brain";
    brain.setAttribute("aria-label", t("context.arc"));
    brain.innerHTML = brainButtonMarkup();
    this.primaryEl.appendChild(brain);
    this.brainButton = brain;
    this.brainCanvas = brain.querySelector<HTMLCanvasElement>("[data-brain-orb]")!;
    this.brainArc = brain.querySelector<SVGCircleElement>("[data-brain-arc]")!;
    this.brainArmRing = brain.querySelector<SVGCircleElement>("[data-brain-arm-ring]")!;
    this.brainBadge = brain.querySelector<HTMLElement>("[data-context-badge]")!;
    this.brainTtl = brain.querySelector<HTMLElement>("[data-context-ttl]")!;

    this.primaryEl.addEventListener("click", this.onStarClick);
    this.settledEl.addEventListener("click", this.onStarClick);
    this.primaryEl.addEventListener("mouseover", this.onStarHoverIn);
    this.settledEl.addEventListener("mouseover", this.onStarHoverIn);
    this.primaryEl.addEventListener("mouseout", this.onStarHoverOut);
    this.settledEl.addEventListener("mouseout", this.onStarHoverOut);
    this.primaryEl.addEventListener("focusin", this.onStarHoverIn);
    this.settledEl.addEventListener("focusin", this.onStarHoverIn);
    this.primaryEl.addEventListener("focusout", this.onStarHoverOut);
    this.settledEl.addEventListener("focusout", this.onStarHoverOut);
    this.popover.addEventListener("mouseenter", this.onPopoverEnter);
    this.popover.addEventListener("mouseleave", this.onPopoverLeave);
    this.canvasEl.addEventListener("click", this.onCanvasBlankClick);
    this.canvasEl.addEventListener("keydown", this.onCanvasKeyDown);
    this.root.addEventListener("keydown", this.onKey);
    document.addEventListener("keydown", this.onKey);
    document.addEventListener("click", this.onDocumentClick);
    this.onboardingEl.addEventListener("click", this.onOnboardingClick);
    this.root.addEventListener("click", this.onPendingClick);

    mountOrbs(brain);
    updateOrb(this.brainCanvas, { orbState: "queued", vendor: "agy", brainState: "idle" });

    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver((entries) => {
        const observed = entries[0]?.contentRect?.width;
        this.observeWidth(observed);
      });
      this.resizeObserver.observe(this.canvasEl);
    }
    window.addEventListener("resize", this.onWindowResize);
  }

  dispose(): void {
    this.disposed = true;
    if (this.hoverTimer !== undefined) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = undefined;
    }
    if (this.closeTimer !== undefined) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
    if (this.timerInterval !== undefined) {
      window.clearInterval(this.timerInterval);
      this.timerInterval = undefined;
    }
    this.stopPendingCountdown();
    this.disarmBrainPause();
    for (const timer of this.haloTimers.values()) window.clearTimeout(timer);
    this.haloTimers.clear();
    if (this.frame !== 0) {
      window.cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    if (this.layoutFrame !== 0) {
      window.cancelAnimationFrame(this.layoutFrame);
      this.layoutFrame = 0;
    }
    this.resizeObserver?.disconnect();
    window.removeEventListener("resize", this.onWindowResize);
    this.root.removeEventListener("keydown", this.onKey);
    document.removeEventListener("keydown", this.onKey);
    document.removeEventListener("click", this.onDocumentClick);
    this.primaryEl.removeEventListener("click", this.onStarClick);
    this.settledEl.removeEventListener("click", this.onStarClick);
    this.primaryEl.removeEventListener("mouseover", this.onStarHoverIn);
    this.settledEl.removeEventListener("mouseover", this.onStarHoverIn);
    this.primaryEl.removeEventListener("mouseout", this.onStarHoverOut);
    this.settledEl.removeEventListener("mouseout", this.onStarHoverOut);
    this.primaryEl.removeEventListener("focusin", this.onStarHoverIn);
    this.settledEl.removeEventListener("focusin", this.onStarHoverIn);
    this.primaryEl.removeEventListener("focusout", this.onStarHoverOut);
    this.settledEl.removeEventListener("focusout", this.onStarHoverOut);
    this.popover.removeEventListener("mouseenter", this.onPopoverEnter);
    this.popover.removeEventListener("mouseleave", this.onPopoverLeave);
    this.canvasEl.removeEventListener("click", this.onCanvasBlankClick);
    this.canvasEl.removeEventListener("keydown", this.onCanvasKeyDown);
    this.onboardingEl.removeEventListener("click", this.onOnboardingClick);
    this.root.removeEventListener("click", this.onPendingClick);
  }

  /* ---------------------------- update ---------------------------- */

  update(state: CockpitState): void {
    if (this.disposed) return;
    // The cockpit passes the full polled state; standalone embedders may pass
    // an inbox snapshot via options instead.
    this.state =
      state.pendingCompletions.length === 0 && this.pendingCompletionsOption?.length
        ? { ...state, pendingCompletions: [...this.pendingCompletionsOption] }
        : state;
    const all = this.activeNodes(state.nodes);
    const brain = all.find((node) => node.id === "brain") ?? syntheticBrain();
    const partition = starMapPartition(all);
    const activeIds = new Set(partition.active.map((entry) => entry.id));
    const alertIds = new Set(partition.alerts.map((entry) => entry.id));
    const bridgeIds = new Set(partition.bridges.map((entry) => entry.id));
    const trayIds = new Set(partition.settled.map((entry) => entry.id));
    const active = all.filter((node) => activeIds.has(node.id));
    const alerts = all.filter((node) => alertIds.has(node.id));
    const bridged = all.filter((node) => bridgeIds.has(node.id));
    const settled = all
      .filter((node) => trayIds.has(node.id))
      .sort((left, right) => {
        const finish = (right.finishedAt ?? 0) - (left.finishedAt ?? 0);
        if (finish !== 0) return finish;
        return right.elapsedSec - left.elapsedSec;
      });

    this.stageTiers.clear();
    for (const id of bridgeIds) this.stageTiers.set(id, "bridge");
    this.syncBrain(brain, state.context, state.brain.state);
    // Mark tier transitions before painting so a chain that just settled gets
    // its completion halo on the very first tray frame.
    this.markTransitions([...active, ...alerts, ...bridged, ...settled]);
    this.syncPrimaryNodes([...active, ...alerts, ...bridged]);
    this.syncGems(settled);
    this.pendingJobIds = pendingJobIds(this.state.pendingCompletions);
    this.applyPendingHighlights();
    this.syncOnboarding();
    this.syncPendingHud();
    this.updateContextBadge(state.context);
    this.layoutCanvas(state, brain, active, alerts, partition.bridges, settled);
    const isIdleOnly =
      active.length === 0 &&
      alerts.length === 0 &&
      partition.bridges.length === 0 &&
      settled.length === 0;
    this.canvasEl.classList.toggle("is-idle", isIdleOnly);
    this.settledEl.hidden = settled.length === 0;
    this.settledLabel.textContent = settled.length > 0
      ? t("star.settledCount", { n: settled.length })
      : t("star.settled");
    this.settledHint.textContent = t("star.openGraph");
    this.syncTimers(active);
    if (this.hoverId) this.renderPopover(this.hoverId);
    this.timerAnchor = Date.now();
  }

  /**
   * Effective Star Map tier. The pure partition owns the active/alert/settled
   * decision; a settled upstream ancestor promoted to the primary stage is
   * reported as `bridge` so the view can render the compact micro-orb without
   * duplicating it in the bottom tray.
   */
  private tierOf(node: CockpitNode): StarTier {
    const override = this.stageTiers.get(node.id);
    if (override) return override;
    return starTierFor(node);
  }

  private activeNodes(nodes: readonly CockpitNode[]): readonly CockpitNode[] {
    if (nodes.some((node) => node.id === "brain")) return nodes;
    return [syntheticBrain(), ...nodes];
  }

  private nodeById(id: string | null): CockpitNode | null {
    if (!id || !this.state) return null;
    return this.activeNodes(this.state.nodes).find((node) => node.id === id) ?? null;
  }

  /* ------------------------ brain & context ----------------------- */

  private syncBrain(
    brain: CockpitNode,
    context: CockpitContext,
    brainState: CockpitState["brain"]["state"],
  ): void {
    const palette = brainOrbPalette(brainState);
    const orchestrationActive = this.state?.session.orchestrationEnabled !== false;
    const orbState: OrbState =
      brainState === "working"
        ? brain.tone === "run"
          ? "executing"
          : "thinking"
        : brainState === "warning"
          ? "slow_warn"
          : brainState === "error"
            ? "failed"
            : "queued";
    this.brainButton.dataset.brainState = palette.state;
    this.brainButton.dataset.orchestration = orchestrationActive ? "active" : "standby";
    this.canvasEl.dataset.brainOrchestration = orchestrationActive ? "active" : "standby";
    this.brainButton.style.setProperty("--brain-hue", palette.hue);
    this.brainButton.style.setProperty("--brain-accent", palette.accent);
    this.brainButton.style.setProperty("--brain-glow", palette.glow);
    this.brainButton.style.setProperty("--brain-arc", palette.arc);
    updateOrb(this.brainCanvas, {
      orbState,
      vendor: brain.vendor as OrbVendor,
      modelProvider: brain.model || brain.provider,
      brainState: palette.state,
      orchestrationActive,
    });
    const pct = Math.max(0, Math.min(100, context.usedPct));
    const circumference = 2 * Math.PI * 31;
    this.brainArc.style.strokeDasharray = `${(circumference * pct) / 100} ${circumference}`;
    const tone =
      pct >= context.criticalPct ? "critical" : pct >= context.warnPct ? "warn" : "calm";
    this.brainButton.dataset.contextTone = tone;
    const modeHint = orchestrationActive
      ? t("session.mode.activeHint")
      : t("session.mode.standbyHint");
    const brainHint = this.brainPauseArmed
      ? t("session.mode.pauseArmedHint")
      : modeHint;
    this.brainButton.title = `${t("context.arc")} · ${Math.round(pct)}% · ${brainHint}`;
    this.brainButton.setAttribute("aria-label", `${t("context.arc")} · ${brainHint}`);
    this.brainButton.dataset.starNode = "brain";
    if (!orchestrationActive) {
      this.disarmBrainPause();
      this.brainBadge.classList.add("is-standby");
    } else {
      this.brainBadge.classList.remove("is-standby");
    }
  }

  private updateContextBadge(
    context: CockpitContext,
    orchestrationOverride?: boolean,
  ): void {
    // Keep the armed pause prompt pinned while polling ticks roll in.
    if (this.brainPauseArmed) return;
    const orchestrationActive =
      orchestrationOverride ?? this.state?.session.orchestrationEnabled !== false;
    if (!orchestrationActive) {
      this.brainBadge.textContent = t("session.mode.standbyBadge");
      this.brainBadge.classList.add("is-standby");
      this.brainTtl.hidden = true;
      return;
    }
    this.brainBadge.classList.remove("is-standby");
    const pct = Math.max(0, Math.min(100, Math.round(context.usedPct)));
    this.brainBadge.textContent = t("context.badge", {
      pct,
      tokens: compactTokenText(context.totalUsedTokens || context.tokens),
    });
    const heavy = (context.totalUsedTokens || context.tokens) >= TTL_HEAVY_CONTEXT_TOKENS;
    const warningWindow = Math.min(
      TTL_WARNING_MAX_SEC,
      context.ttlWindowSec * TTL_WARNING_RATIO,
    );
    const ttlRisk =
      context.ttlRisk ||
      (context.ttlWarningEnabled && heavy && context.ttlRemainingSec <= warningWindow);
    this.brainTtl.hidden = !(context.ttlWarningEnabled && ttlRisk);
    if (!this.brainTtl.hidden) {
      const minutes = Math.max(0, Math.round(context.ttlRemainingSec / 60));
      this.brainTtl.textContent = t("context.ttlPill", { n: minutes });
    }
  }

  /* ----------------------------- nodes ---------------------------- */

  private syncPrimaryNodes(nodes: readonly CockpitNode[]): void {
    const want = new Set(nodes.map((node) => node.id));
    for (const [id, refs] of this.nodeRefs) {
      if (want.has(id)) continue;
      refs.button.remove();
      this.nodeRefs.delete(id);
    }
    for (const node of nodes) {
      const tier = this.tierOf(node);
      const isBridge = tier === "bridge";
      const variant = isBridge ? "bridge" : tier;
      const signature = [
        node.tone,
        node.orbState,
        node.vendor,
        node.provider,
        node.model,
        node.title,
        node.attention.active ? "a" : "",
        node.attention.resolvedBy,
        String(node.attemptCount),
      ].join("|");
      let refs = this.nodeRefs.get(node.id);
      if (!refs) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "gi-star-node";
        button.dataset.starNode = node.id;
        this.primaryEl.appendChild(button);
        refs = {
          button,
          canvas: button as unknown as HTMLCanvasElement,
          badge: button,
          title: button,
          timer: button,
          signature: "",
        };
        this.nodeRefs.set(node.id, refs);
      }
      // A live orb can settle into a bridge while its descendant still runs, so
      // the markup variant (caption stack vs. micro-orb ring) must be rebuilt.
      if (refs.button.dataset.variant !== variant) {
        refs.button.dataset.variant = variant;
        refs.button.innerHTML = primaryNodeMarkup(node, tier);
        refs.canvas = refs.button.querySelector<HTMLCanvasElement>("canvas[data-orb]")!;
        refs.badge = refs.button.querySelector<HTMLElement>("[data-star-model]") ?? refs.button;
        refs.title = refs.button.querySelector<HTMLElement>("[data-star-title]") ?? refs.button;
        refs.timer = refs.button.querySelector<HTMLElement>("[data-star-timer]") ?? refs.button;
        refs.signature = "";
        mountOrbs(refs.button);
      }
      refs.button.dataset.tier = tier;
      refs.button.dataset.tone = toneFor(node.tone);
      refs.button.classList.toggle("is-alert", tier === "alert");
      refs.button.classList.toggle("is-active", tier === "active");
      refs.button.classList.toggle("is-bridge", isBridge);
      refs.button.classList.toggle("just-settled", this.justSettled.has(node.id));
      if (isBridge) {
        refs.button.title = `${node.title} · ${statusLabel(node)}`;
      } else {
        refs.button.removeAttribute("title");
        refs.title.textContent = shortNodeTitle(node.title);
        refs.title.title = node.title;
        refs.timer.hidden = !node.jobId;
        refs.timer.textContent = formatElapsed(node.elapsedSec);
        applyStarModelBadge(refs.badge, node.provider, node.model);
      }
      refs.button.setAttribute(
        "aria-label",
        isBridge
          ? `${node.title} · ${statusLabel(node)} · ${t("popover.dependsOn")}`
          : `${node.title} · ${statusLabel(node)} · ${node.subtitle || modelDisplayName(node.provider)}`,
      );
      if (refs.signature !== signature) {
        refs.signature = signature;
        updateOrb(refs.canvas, {
          orbState: isBridge ? "completed" : node.orbState,
          vendor: node.vendor,
          modelProvider: node.model || node.provider,
        });
      }
    }
  }

  private syncGems(settled: readonly CockpitNode[]): void {
    this.settledEl.hidden = settled.length === 0;
    const want = new Set(settled.map((node) => node.id));
    for (const [id, button] of this.gemRefs) {
      if (want.has(id)) continue;
      button.remove();
      this.gemRefs.delete(id);
    }
    for (const node of settled) {
      let button = this.gemRefs.get(node.id);
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.className = "gi-star-gem";
        button.dataset.starNode = node.id;
        button.innerHTML = gemButtonMarkup(node);
        this.gemsEl.appendChild(button);
        this.gemRefs.set(node.id, button);
        mountOrbs(button);
      }
      const isResolvedFailure =
        node.attention.resolved === true &&
        (node.attention.code === "failed" ||
          node.attention.resolvedBy === "superseded" ||
          node.tone === "fail" ||
          /fail|error|cancel/.test((node.status || "").toLowerCase()));
      button.dataset.provider = node.provider;
      button.dataset.resolvedBy = node.attention.resolvedBy || "";
      button.dataset.resolvedFailure = isResolvedFailure ? "1" : "0";
      button.classList.toggle("is-resolved-failure", isResolvedFailure);
      button.classList.toggle("just-settled", this.justSettled.has(node.id));
      button.style.setProperty("--gem-color", isResolvedFailure ? "#b45a5a" : gemColor(node.provider));
      button.title = `${node.title} · ${statusLabel(node)}`;
      button.setAttribute("aria-label", `${node.title} · ${statusLabel(node)}`);
    }
  }

  /* ------------------------- onboarding cards --------------------- */

  private syncOnboarding(force = false): void {
    const state = this.state;
    if (!state) {
      this.onboardingEl.hidden = true;
      if (this.onboardingEl.innerHTML !== "") this.onboardingEl.innerHTML = "";
      this.onboardingSignature = "";
      return;
    }

    const html = renderOnboardingMarkup(state, {
      onboardingDismissedLocal: this.onboardingDismissedLocal,
      legacyBannerDismissedLocal: this.legacyBannerDismissedLocal,
      recheckBusy: this.onboardingRecheckBusy,
    });
    if (!html) {
      this.onboardingEl.hidden = true;
      if (this.onboardingEl.innerHTML !== "") this.onboardingEl.innerHTML = "";
      this.onboardingSignature = "";
      return;
    }
    this.onboardingEl.hidden = false;
    if (force || html !== this.onboardingSignature) {
      this.onboardingSignature = html;
      this.onboardingEl.innerHTML = html;
    }
  }

  private async handleOnboardingClick(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const button = target.closest<HTMLElement>("[data-onboarding-act]");
    if (!button) return;
    const action = button.dataset.onboardingAct;
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();

    if (action === "recheck") {
      if (this.onboardingRecheckBusy || typeof this.adapter?.probeExecutors !== "function") {
        return;
      }
      this.onboardingRecheckBusy = true;
      this.syncOnboarding(true);
      try {
        const executors = await this.adapter.probeExecutors();
        if (this.state) {
          this.state = { ...this.state, executors };
        }
        this.onNotify?.(t("settings.probed"));
      } catch {
        this.onNotify?.(t("settings.failed"));
      } finally {
        this.onboardingRecheckBusy = false;
        this.syncOnboarding(true);
      }
      return;
    }

    if (action === "copy-starter") {
      const copied = await copyText(t("onboarding.starterPrompt"));
      this.onNotify?.(
        copied ? t("onboarding.starterCopied") : t("onboarding.starterCopyFailed"),
      );
      return;
    }

    if (action === "open-settings") {
      this.onOpenSettings?.();
      return;
    }

    if (action === "dismiss-onboarding") {
      this.onboardingDismissedLocal = true;
      if (this.state?.onboarding) {
        this.state = {
          ...this.state,
          onboarding: { ...this.state.onboarding, needed: false },
        };
      }
      this.syncOnboarding(true);
      try {
        await this.adapter?.dismissOnboarding?.("onboarding");
      } catch {
        // Optimistic hide stays in place if the daemon is momentarily unreachable.
      }
      return;
    }

    if (action === "dismiss-legacy") {
      this.legacyBannerDismissedLocal = true;
      if (this.state?.onboarding) {
        this.state = {
          ...this.state,
          onboarding: {
            ...this.state.onboarding,
            legacyGeminironDetected: false,
          },
        };
      }
      this.syncOnboarding(true);
      try {
        await this.adapter?.dismissOnboarding?.("legacy_geminiron");
      } catch {
        // Optimistic hide stays in place if the daemon is momentarily unreachable.
      }
    }
  }

  /* ------------------------- pending completions ------------------ */

  private nodeNeedsPending(node: CockpitNode): boolean {
    if (this.pendingJobIds.has(node.id) || this.pendingJobIds.has(node.jobId)) {
      return true;
    }
    return node.attempts.some((attempt) => this.pendingJobIds.has(attempt.jobId));
  }

  /**
   * Distinct pulsing amber halo/dot on every orb (primary stage, bridge, or
   * settled gem) whose job is waiting for Report/Dismiss.
   */
  private applyPendingHighlights(): void {
    for (const [id, refs] of this.nodeRefs) {
      const node = this.nodeById(id);
      refs.button.classList.toggle("has-pending", Boolean(node && this.nodeNeedsPending(node)));
    }
    for (const [id, button] of this.gemRefs) {
      const node = this.nodeById(id);
      button.classList.toggle("has-pending", Boolean(node && this.nodeNeedsPending(node)));
    }
  }

  private syncPendingHud(force = false): void {
    const items = this.state?.pendingCompletions ?? [];
    if (items.length === 0) {
      this.pendingOpen = false;
      this.pendingBusy.clear();
      this.pendingSignature = "";
      this.stopPendingCountdown();
      this.pendingEl.hidden = true;
      if (this.pendingEl.innerHTML !== "") this.pendingEl.innerHTML = "";
      return;
    }
    if (items.length <= 1) this.pendingOpen = false;
    const now = Date.now();
    const html = pendingCapsuleMarkup(items, {
      expanded: this.pendingOpen,
      busy: this.pendingBusy,
      now,
    });
    // Keep live seconds out of the identity: a poll that only changes the
    // countdown must not replace the buttons under the user's pointer.
    const signature = pendingCapsuleMarkup(items, {
      expanded: this.pendingOpen,
      busy: this.pendingBusy,
      now,
      countdownPlaceholder: true,
    });
    this.pendingEl.hidden = false;
    if (force || signature !== this.pendingSignature) {
      this.pendingSignature = signature;
      this.pendingEl.innerHTML = html;
    }
    const counting = items.some(
      (item) =>
        item.autoReturnStatus === "counting_down" &&
        typeof item.autoReturnAt === "number",
    );
    this.syncPendingCountdown(counting);
  }

  private syncPendingCountdown(active: boolean): void {
    if (this.disposed) {
      this.stopPendingCountdown();
      return;
    }
    this.pendingCountdown.sync(active);
  }

  private stopPendingCountdown(): void {
    this.pendingCountdown.stop();
  }

  private async handlePendingClick(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const toggle = target.closest<HTMLElement>("[data-pending-toggle]");
    if (toggle) {
      event.preventDefault();
      event.stopPropagation();
      this.pendingOpen = !this.pendingOpen;
      this.syncPendingHud(true);
      return;
    }
    const button = target.closest<HTMLElement>("[data-pending-act]");
    if (!button) return;
    const action = button.dataset.pendingAct;
    if (action !== "report" && action !== "dismiss" && action !== "hold") return;
    event.preventDefault();
    event.stopPropagation();
    if (this.pendingBusy.size > 0) return;
    const items = this.state?.pendingCompletions ?? [];
    const id = button.dataset.pendingId ?? "";
    const all = button.dataset.pendingAll === "1" || !id;
    const autoOnly = button.dataset.pendingAutoOnly === "1";
    const targetItems = autoOnly ? items.filter((item) => pendingIsAuto(item)) : items;
    const ids = all ? targetItems.map((item) => item.id) : [id];
    if (ids.length === 0) return;
    const handler =
      action === "report"
        ? this.onReportPending
        : action === "hold"
          ? this.onHoldPending
          : this.onDismissPending;
    if (!handler) {
      this.onNotify?.(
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
    const key = `${all ? "all" : id}:${action}`;
    this.pendingBusy.add(key);
    this.syncPendingHud(true);
    try {
      await handler(ids);
    } catch {
      // The capsule stays actionable; surface the shared pending-action failure toast.
      this.onNotify?.(
        t(
          action === "report"
            ? "pending.failedReport"
            : action === "hold"
              ? "pending.failedHold"
              : "pending.failedDismiss",
        ),
      );
    } finally {
      this.pendingBusy.delete(key);
      const remaining = this.state?.pendingCompletions.length ?? 0;
      if (all || remaining <= 1) {
        this.pendingOpen = false;
      }
      this.syncPendingHud(true);
    }
  }

  private markTransitions(nodes: readonly CockpitNode[]): void {
    const now = new Map<string, StarTier>();
    for (const node of nodes) {
      const tier = this.tierOf(node);
      now.set(node.id, tier);
      const previous = this.tiers.get(node.id);
      if (tier === "settled" && previous !== undefined && previous !== "settled") {
        this.justSettled.add(node.id);
        const existing = this.haloTimers.get(node.id);
        if (existing !== undefined) window.clearTimeout(existing);
        const timer = window.setTimeout(() => {
          this.justSettled.delete(node.id);
          this.haloTimers.delete(node.id);
          this.nodeRefs.get(node.id)?.button.classList.remove("just-settled");
          this.gemRefs.get(node.id)?.classList.remove("just-settled");
        }, COMPLETION_HALO_MS);
        this.haloTimers.set(node.id, timer);
      }
    }
    this.tiers.clear();
    for (const [id, tier] of now) this.tiers.set(id, tier);
  }

  /* ---------------------------- layout ---------------------------- */

  /**
   * Resolve the canvas width from live layout, never a baked fallback.
   *
   * Never use a baked width fallback: a fixed 440 puts `cx = 220px` inside a
   * ~360px aux pane and shifts every orb right while the SVG uses the real
   * rect. Height is real, width must be real too.
   */
  private measureWidth(observed?: number): number {
    const valid = (value: unknown): value is number =>
      typeof value === "number" && Number.isFinite(value) && value > 0;
    // 1. `ResizeObserver` contentRect: exactly the box absolutely-positioned
    //    orbs and the SVG are laid out in.
    if (valid(observed)) return observed;
    // 2. Live client width (content + padding, no border): matches contentRect.
    if (valid(this.canvasEl.clientWidth)) return this.canvasEl.clientWidth;
    // 3. getBoundingClientRect includes the 1px border, which is NOT part of the
    //    positioned children's coordinate space; subtract it to stay exact.
    const rect = this.canvasEl.getBoundingClientRect();
    if (valid(rect.width)) {
      const style = window.getComputedStyle(this.canvasEl);
      const border =
        (Number.parseFloat(style.borderLeftWidth) || 0) +
        (Number.parseFloat(style.borderRightWidth) || 0);
      return Math.max(0, rect.width - border);
    }
    // 4. Root fallback for a canvas that has not been laid out yet.
    const rootRect = this.root.getBoundingClientRect();
    if (valid(rootRect.width)) return rootRect.width;
    // Hidden first paint (0 width): keep the previous measurement if any, else
    // defer. Returning a fake 440 here is exactly the horizontal-shift bug.
    return this.measuredWidth > 0 ? this.measuredWidth : 0;
  }

  private observeWidth(observed?: number): void {
    if (this.disposed) return;
    const width = this.measureWidth(observed);
    if (width <= 0) {
      // Initial hidden render: schedule a frame so a later layout pass measures
      // for real instead of locking in a wrong width.
      this.scheduleRelayout();
      return;
    }
    this.measuredWidth = width;
    if (Math.abs(width - this.lastLayoutWidth) < 1 && this.layout !== null) return;
    this.scheduleRelayout();
  }

  private scheduleRelayout(): void {
    if (this.disposed || this.layoutFrame !== 0) return;
    this.layoutFrame = window.requestAnimationFrame(() => {
      this.layoutFrame = 0;
      // Re-measure inside the frame: the element may have gained width since
      // the schedule call.
      const width = this.measureWidth();
      if (width > 0) this.measuredWidth = width;
      this.relayout();
    });
  }

  private layoutCanvas(
    state: CockpitState,
    brain: CockpitNode,
    active: readonly CockpitNode[],
    alerts: readonly CockpitNode[],
    bridges: readonly { id: string; layer?: number; dependsOn?: readonly string[] }[],
    settled: readonly CockpitNode[],
  ): void {
    const measured = this.measureWidth();
    if (measured > 0) this.measuredWidth = measured;
    // One measured width feeds BOTH the layout and the SVG viewBox, so DOM orbs
    // and SVG tethers share an identical coordinate system.
    const width = this.measuredWidth;
    if (width <= 0) {
      // Still hidden. Do not compute (or cache) a guessed layout; retry next frame.
      this.scheduleRelayout();
      return;
    }
    this.lastLayoutWidth = width;
    const settledInput = settled.map((node) => ({ id: node.id, tier: "settled" as const }));
    this.layout = computeStarMapLayout({
      width,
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
      bridges: bridges.map((node) => ({
        id: node.id,
        tier: "bridge" as const,
        layer: node.layer,
        dependsOn: node.dependsOn,
      })),
      settled: settledInput,
    });
    const layout = this.layout;
    this.canvasEl.style.height = `${layout.height}px`;
    this.canvasEl.dataset.safeLeft = String(layout.safe.left);
    this.canvasEl.dataset.safeRight = String(layout.safe.right);
    this.canvasEl.dataset.safeTop = String(layout.safe.top);
    this.canvasEl.dataset.safeBottom = String(layout.safe.bottom);

    const brainPlaced = layout.nodes.find((node) => node.tier === "brain");
    if (brainPlaced) {
      this.brainButton.style.left = `${brainPlaced.x.toFixed(1)}px`;
      this.brainButton.style.top = `${brainPlaced.y.toFixed(1)}px`;
      this.brainButton.dataset.safeLeft = brainPlaced.bounds.left.toFixed(1);
      this.brainButton.dataset.safeRight = brainPlaced.bounds.right.toFixed(1);
      this.brainButton.dataset.safeTop = brainPlaced.bounds.top.toFixed(1);
      this.brainButton.dataset.safeBottom = brainPlaced.bounds.bottom.toFixed(1);
      this.brainButton.style.width = `${brainPlaced.size}px`;
      this.brainButton.style.height = `${brainPlaced.size}px`;
    }
    for (const placed of layout.nodes) {
      if (placed.tier === "brain") continue;
      const refs = this.nodeRefs.get(placed.id);
      const gem = this.gemRefs.get(placed.id);
      const button = refs?.button ?? gem;
      if (!button) continue;
      button.style.left = `${placed.x.toFixed(1)}px`;
      button.style.top = `${placed.y.toFixed(1)}px`;
      button.style.setProperty("--star-size", `${placed.size}px`);
      button.dataset.safeLeft = placed.bounds.left.toFixed(1);
      button.dataset.safeRight = placed.bounds.right.toFixed(1);
      button.dataset.safeTop = placed.bounds.top.toFixed(1);
      button.dataset.safeBottom = placed.bounds.bottom.toFixed(1);
    }
    this.settledEl.style.setProperty(
      "--settled-header-y",
      `${Math.max(0, layout.settledHeaderY - 10).toFixed(1)}px`,
    );
    void state;
    this.scheduleEdges();
  }

  private relayout(): void {
    if (this.disposed || !this.state) return;
    const all = this.activeNodes(this.state.nodes);
    const brain = all.find((node) => node.id === "brain") ?? syntheticBrain();
    const partition = starMapPartition(all);
    const activeIds = new Set(partition.active.map((entry) => entry.id));
    const alertIds = new Set(partition.alerts.map((entry) => entry.id));
    const trayIds = new Set(partition.settled.map((entry) => entry.id));
    const active = all.filter((node) => activeIds.has(node.id));
    const alerts = all.filter((node) => alertIds.has(node.id));
    const settled = all
      .filter((node) => trayIds.has(node.id))
      .sort((left, right) => (right.finishedAt ?? 0) - (left.finishedAt ?? 0));
    this.layoutCanvas(this.state, brain, active, alerts, partition.bridges, settled);
  }

  private scheduleEdges(): void {
    if (this.disposed || this.frame !== 0) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = 0;
      this.drawTethers();
    });
  }

  private drawTethers(): void {
    const layout = this.layout;
    if (!layout || !this.state) return;
    const hostRect = this.canvasEl.getBoundingClientRect();
    if (!hostRect.height) return;
    // Exactly the layout width — never a re-measured or rounded rect. The
    // layout is the single source of truth even below 220px, so DOM orbs and
    // SVG tethers always share one coordinate system.
    const width = layout.width;
    if (!width) return;
    const height = hostRect.height;
    this.svg.setAttribute("width", String(width));
    this.svg.setAttribute("height", String(Math.round(height)));
    this.svg.setAttribute("viewBox", `0 0 ${width} ${Math.round(height)}`);
    this.svg.innerHTML = buildTetherPathsMarkup(
      layout,
      this.activeNodes(this.state.nodes),
      this.hoverRelated,
    );
  }

  /* --------------------------- interaction ------------------------ */

  private canvasTarget(target: EventTarget | null): { id: string; el: HTMLElement } | null {
    if (!(target instanceof Element)) return null;
    const node = target.closest<HTMLElement>("[data-star-node]");
    if (!node?.dataset.starNode) return null;
    return { id: node.dataset.starNode, el: node };
  }

  private onHoverIn(event: Event): void {
    const target = this.canvasTarget(event.target);
    if (!target) return;
    if (target.id === "brain" && this.brainPauseArmed) return;
    this.setHoverHighlight(target.id);
    this.cancelClose();
    if (this.hoverTimer !== undefined) window.clearTimeout(this.hoverTimer);
    this.hoverTimer = window.setTimeout(() => {
      this.hoverId = target.id;
      this.renderPopover(target.id);
      this.positionPopover(target.el);
    }, HOVER_INTENT_MS);
  }

  private onHoverOut(event: Event): void {
    const related = (event as MouseEvent | FocusEvent).relatedTarget;
    if (related instanceof HTMLElement && related.closest("[data-star-popover]")) return;
    if (this.hoverTimer !== undefined) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = undefined;
    }
    this.setHoverHighlight(null);
    this.scheduleClose();
  }

  private scheduleClose(): void {
    if (this.closeTimer !== undefined) window.clearTimeout(this.closeTimer);
    this.closeTimer = window.setTimeout(() => this.closePopover(), 180);
  }

  private cancelClose(): void {
    if (this.closeTimer !== undefined) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
  }

  private onCanvasClick(event: Event): void {
    const target = this.canvasTarget(event.target);
    if (!target) {
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-star-settled-open]")
      ) {
        event.preventDefault();
        event.stopPropagation();
        this.closePopover();
        // No node id: toggle the inline graph accordion.
        this.onOpenFull?.();
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.closePopover();
    if (target.id === "brain") {
      void this.handleBrainClick();
      return;
    }
    this.disarmBrainPause({ rewind: true });
    // Subagent orbs and settled micro-gems open the inline graph and reveal
    // that exact task row; Brain Orb owns the session orchestration switch.
    this.onOpenFull?.(target.id);
  }

  private hasEnabledAvailableAgent(state: CockpitState): boolean {
    const disabled = new Set<string>(state.settings.disabledExecutors ?? []);
    if (state.executors.length > 0) {
      return state.executors.some(
        (executor) => executor.available && !disabled.has(executor.name),
      );
    }
    // When executor probe data hasn't arrived yet, only block locally if all 4
    // known executors are explicitly disabled; otherwise let the backend decide.
    return !(["dsh", "claude", "codex", "agy"] as const).every((name) =>
      disabled.has(name),
    );
  }

  private async handleBrainClick(): Promise<void> {
    const state = this.state;
    const conversationId = state?.session.conversationId?.trim() || "";
    if (
      this.orchestrationBusy ||
      !state ||
      state.session.unbound === true ||
      !conversationId ||
      typeof this.adapter?.setSessionOrchestrationMode !== "function"
    ) {
      return;
    }
    const active = state.session.orchestrationEnabled !== false;
    if (!active) {
      this.disarmBrainPause();
      if (!this.hasEnabledAvailableAgent(state)) {
        this.onNotify?.(t("session.mode.noEnabledAgentsToast"));
        return;
      }
      await this.applyOrchestrationMode(conversationId, true);
      return;
    }
    if (this.brainPauseArmed) {
      this.disarmBrainPause();
      await this.applyOrchestrationMode(conversationId, false);
      return;
    }
    this.armBrainPause();
  }

  private armBrainPause(): void {
    if (this.brainPauseArmTimer !== undefined) clearTimeout(this.brainPauseArmTimer);
    this.clearBrainPauseRewind();
    this.brainPauseArmed = true;
    this.brainPauseArmedAt = Date.now();
    this.brainButton.dataset.pauseArmed = "true";
    // Kill any open (or 150ms-delayed) hover popover before it can occlude us.
    this.closePopover();
    const runningCount = this.activeNodes(this.state?.nodes ?? []).filter(
      (node) => node.id !== "brain" && isLiveNode(node),
    ).length;
    this.brainBadge.textContent =
      runningCount > 0
        ? t("session.mode.pauseArmedBadgeRunning", { n: runningCount })
        : t("session.mode.pauseArmedBadge");
    this.brainBadge.classList.remove("is-standby");
    this.brainBadge.classList.add("is-pause-armed");
    this.brainButton.title = `${t("context.arc")} · ${t("session.mode.pauseArmedHint")}`;
    this.brainButton.setAttribute("aria-label", `${t("context.arc")} · ${t("session.mode.pauseArmedHint")}`);
    // Restart the drain animation cleanly even if the attribute was just set.
    this.brainArmRing.style.animation = "none";
    this.brainArmRing.getBoundingClientRect?.();
    this.brainArmRing.style.animation = "";
    this.brainPauseArmTimer = setTimeout(
      () => this.disarmBrainPause({ rewind: true, fromEmpty: true }),
      3500,
    );
  }

  private disarmBrainPause(options: { rewind?: boolean; fromEmpty?: boolean } = {}): void {
    if (this.brainPauseArmTimer !== undefined) {
      clearTimeout(this.brainPauseArmTimer);
      this.brainPauseArmTimer = undefined;
    }
    // A confirmed shutdown/reset must never replay a "still active" rewind.
    if (!options.rewind) this.clearBrainPauseRewind();
    if (!this.brainPauseArmed) return;
    // Sample the drain position while the armed attribute still drives it.
    const fromOffset = options.rewind
      ? options.fromEmpty
        ? 194.78
        : this.sampleBrainArmOffset()
      : 0;
    this.brainPauseArmed = false;
    delete this.brainButton.dataset.pauseArmed;
    this.brainArmRing.style.animation = "";
    this.restoreBrainBadgeAndLabel();
    if (options.rewind) this.startBrainPauseRewind(fromOffset);
  }

  /** Rewind ring position: computed style when available, else elapsed time. */
  private sampleBrainArmOffset(): number {
    const raw =
      typeof getComputedStyle === "function"
        ? getComputedStyle(this.brainArmRing).strokeDashoffset
        : "";
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed)) {
      return Math.min(194.78, Math.max(0, parsed));
    }
    const elapsed = Math.max(0, Date.now() - this.brainPauseArmedAt);
    return Math.min(194.78, (elapsed / 3500) * 194.78);
  }

  private startBrainPauseRewind(fromOffset: number): void {
    this.brainArmRing.style.setProperty("--arm-rewind-from", fromOffset.toFixed(2));
    this.brainButton.dataset.pauseRewinding = "true";
    this.brainArmRing.style.animation = "none";
    this.brainArmRing.getBoundingClientRect?.();
    this.brainArmRing.style.animation = "";
    this.brainPauseRewindTimer = setTimeout(() => this.clearBrainPauseRewind(), 380);
  }

  private clearBrainPauseRewind(): void {
    if (this.brainPauseRewindTimer !== undefined) {
      clearTimeout(this.brainPauseRewindTimer);
      this.brainPauseRewindTimer = undefined;
    }
    delete this.brainButton.dataset.pauseRewinding;
    this.brainArmRing.style.removeProperty("--arm-rewind-from");
  }

  private restoreBrainBadgeAndLabel(): void {
    this.brainBadge.classList.remove("is-pause-armed");
    if (!this.state) return;
    this.updateContextBadge(this.state.context);
    const pct = Math.max(0, Math.min(100, Math.round(this.state.context.usedPct)));
    const active = this.state.session.orchestrationEnabled !== false;
    const modeHint = active ? t("session.mode.activeHint") : t("session.mode.standbyHint");
    this.brainButton.title = `${t("context.arc")} · ${pct}% · ${modeHint}`;
    this.brainButton.setAttribute("aria-label", `${t("context.arc")} · ${modeHint}`);
  }

  private async applyOrchestrationMode(
    conversationId: string,
    nextEnabled: boolean,
  ): Promise<void> {
    if (
      this.orchestrationBusy ||
      typeof this.adapter?.setSessionOrchestrationMode !== "function"
    ) {
      return;
    }
    this.orchestrationBusy = true;
    this.brainButton.dataset.orchestration = nextEnabled ? "active" : "standby";
    this.canvasEl.dataset.brainOrchestration = nextEnabled ? "active" : "standby";
    updateOrb(this.brainCanvas, { orchestrationActive: nextEnabled });
    if (this.state) this.updateContextBadge(this.state.context, nextEnabled);
    try {
      await this.adapter.setSessionOrchestrationMode(conversationId, nextEnabled);
      if (this.state) {
        this.state = {
          ...this.state,
          session: { ...this.state.session, orchestrationEnabled: nextEnabled },
        };
        this.restoreBrainBadgeAndLabel();
      }
    } catch (error) {
      const rollback = !nextEnabled;
      this.brainButton.dataset.orchestration = rollback ? "active" : "standby";
      this.canvasEl.dataset.brainOrchestration = rollback ? "active" : "standby";
      updateOrb(this.brainCanvas, { orchestrationActive: rollback });
      if (this.state) this.updateContextBadge(this.state.context, rollback);
      const errObj = error as { notified?: boolean; code?: string; message?: string } | null;
      if (
        nextEnabled &&
        errObj?.notified !== true &&
        (errObj?.code === "no_enabled_agents" ||
          String(errObj?.message ?? error ?? "").includes("no_enabled_agents"))
      ) {
        this.onNotify?.(t("session.mode.noEnabledAgentsToast"));
      }
    } finally {
      this.orchestrationBusy = false;
    }
  }

  private onBlankClick(event: Event): void {
    if (this.canvasTarget(event.target)) return;
    if (event.target instanceof HTMLElement && event.target.closest("[data-star-popover]")) return;
    this.closePopover();
    this.disarmBrainPause({ rewind: true });
  }

  private closePopover(): void {
    // A queued 150ms hover-intent timer must never resurrect the tooltip after
    // a Brain click or an outside/interaction close.
    if (this.hoverTimer !== undefined) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = undefined;
    }
    this.cancelClose();
    this.hoverId = null;
    this.hoverHighlightId = null;
    this.hoverRelated = new Set<string>();
    this.popover.hidden = true;
    this.popover.innerHTML = "";
    for (const refs of this.nodeRefs.values()) {
      refs.button.classList.remove("is-hovered", "is-related");
    }
    for (const button of this.gemRefs.values()) {
      button.classList.remove("is-hovered", "is-related");
    }
    this.scheduleEdges();
  }

  /** Clear hover/popover and transient highlight state on session changes. */
  resetTransient(): void {
    if (this.hoverTimer !== undefined) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = undefined;
    }
    this.closePopover();
    this.disarmBrainPause();
    this.justSettled.clear();
  }

  /**
   * Symmetric, undirected connected-component highlight: hovering any node in
   * a causal chain rings the exact same group. Isolated nodes ring only
   * themselves.
   */
  private setHoverHighlight(id: string | null): void {
    for (const refs of this.nodeRefs.values()) {
      refs.button.classList.remove("is-hovered", "is-related");
    }
    for (const button of this.gemRefs.values()) {
      button.classList.remove("is-hovered", "is-related");
    }
    this.hoverHighlightId = id && id !== "brain" ? id : null;
    this.hoverRelated = new Set<string>();
    if (!this.hoverHighlightId || !this.state) {
      this.scheduleEdges();
      return;
    }
    const nodes = this.activeNodes(this.state.nodes);
    if (!nodes.some((node) => node.id === this.hoverHighlightId)) {
      this.hoverHighlightId = null;
      this.scheduleEdges();
      return;
    }
    const component = starConnectedComponent(nodes, this.hoverHighlightId);
    this.hoverRelated = component;
    for (const componentId of component) {
      if (componentId === this.hoverHighlightId) {
        this.nodeRefs.get(componentId)?.button.classList.add("is-hovered");
        this.gemRefs.get(componentId)?.classList.add("is-hovered");
      } else {
        this.nodeRefs.get(componentId)?.button.classList.add("is-related");
        this.gemRefs.get(componentId)?.classList.add("is-related");
      }
    }
    this.scheduleEdges();
  }

  /* ---------------------------- popover --------------------------- */

  private renderPopover(id: string): void {
    const state = this.state;
    if (!state) return;
    if (id === "brain") {
      this.popover.innerHTML = contextPopoverHtml(state.context);
    } else {
      const base = this.nodeById(id);
      if (!base) {
        this.popover.hidden = true;
        return;
      }
      const view = currentAttempt(base);
      const pending = this.nodeNeedsPending(base) || this.nodeNeedsPending(view.node);
      this.popover.innerHTML = nodePopoverHtml(
        base,
        view.node,
        this.activeNodes(state.nodes),
        pending,
      );
    }
    this.popover.hidden = false;
    this.popover.dataset.popId = id;
  }

  private positionPopover(anchor: HTMLElement): void {
    positionPopoverElement(this.root, this.popover, anchor);
  }

  /* --------------------------- timers ----------------------------- */

  private syncTimers(active: readonly CockpitNode[]): void {
    if (this.disposed) return;
    const hasLive = active.some((node) => isLiveNode(node));
    if (hasLive && this.timerInterval === undefined) {
      this.timerInterval = window.setInterval(() => this.tickTimers(), 1000);
    } else if (!hasLive && this.timerInterval !== undefined) {
      window.clearInterval(this.timerInterval);
      this.timerInterval = undefined;
    }
    this.tickTimers();
  }

  private tickTimers(): void {
    if (this.disposed) return;
    const now = Date.now();
    const nodes = this.activeNodes(this.state?.nodes ?? []);
    for (const [id, refs] of this.nodeRefs) {
      const node = nodes.find((candidate) => candidate.id === id);
      // Bridge micro-orbs render no timer/caption; their refs alias the button.
      if (!node || this.tierOf(node) === "bridge" || refs.timer.hidden) continue;
      const elapsed = Math.max(0, node.elapsedSec + (isLiveNode(node) ? (now - this.timerAnchor) / 1000 : 0));
      const text = formatElapsed(elapsed);
      if (refs.timer.textContent !== text) refs.timer.textContent = text;
      refs.timer.classList.toggle("is-live", isLiveNode(node));
    }
  }

  /* --------------------------- keyboard --------------------------- */

  handleKey(event: KeyboardEvent): boolean {
    if (event.key === "Escape") {
      if (this.brainPauseArmed) {
        this.disarmBrainPause({ rewind: true });
        return true;
      }
      if (this.pendingOpen) {
        this.pendingOpen = false;
        this.syncPendingHud();
        return true;
      }
      if (this.hoverId) {
        this.closePopover();
        return true;
      }
      return false;
    }
    if (event.key !== "Enter" && event.key !== " ") return false;
    const focused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement.closest<HTMLElement>("[data-star-node]")
        : null;
    const id = focused?.dataset.starNode ?? this.hoverId ?? ["brain", ...this.nodeRefs.keys()][0];
    if (!id) return false;
    event.preventDefault();
    this.closePopover();
    if (id === "brain") {
      void this.handleBrainClick();
      return true;
    }
    this.onOpenFull?.(id);
    return true;
  }

  focusCanvas(): void {
    this.canvasEl.focus({ preventScroll: true });
  }
}
