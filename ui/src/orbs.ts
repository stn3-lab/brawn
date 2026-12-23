/**
 * Public orb façade.
 *
 * The visual grammar lives in `orbFamily.ts`: harness silhouette, model core,
 * lifecycle dust motion, and health colour/clock. This module only owns the
 * DOM contract, keyed clocks, and the shared RAF manager. A single loop drives
 * every mounted canvas, pauses while the document is hidden, honours
 * `prefers-reduced-motion`, and drops detached canvases without leaking.
 *
 * Zero-flicker guarantee: canvases are keyed and updated in place. The
 * animation clock for a key is snapshotted across remounts, so polling never
 * resets an orb's animation phase.
 */

import { normalizeExecutor } from "./executorRegistry";
import { classifyModelProvider } from "../../shared/model_provider";
import {
  BRAIN_BOOT_DURATION_SEC,
  BRAIN_REDUCED_TRANSITION_SEC,
  BRAIN_SHUTDOWN_DURATION_SEC,
  brainOrbPalette,
  brainOrbState,
  drawOrbFamily,
  resolveOrbFamily,
  type BrainOrbState,
  type OrbModel,
  type OrbOrchestrationTransition,
} from "./orbFamily";

export type OrbState =
  | "queued"
  | "thinking"
  | "executing"
  | "verifying"
  | "slow_warn"
  | "stalled"
  | "failed"
  | "completed";

export type OrbVendor = "agy" | "dsh" | "claude" | "codex" | "generic";

const STATES: readonly OrbState[] = [
  "queued",
  "thinking",
  "executing",
  "verifying",
  "slow_warn",
  "stalled",
  "failed",
  "completed",
];

export function normalizeOrbState(value: string): OrbState | null {
  const state = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((STATES as readonly string[]).includes(state)) return state as OrbState;
  if (state === "running" || state === "working" || state === "active" || state === "edit") return "executing";
  if (state === "queued" || state === "pending" || state === "starting" || state === "idle") return "queued";
  if (state === "done" || state === "success" || state === "succeeded" || state === "complete") return "completed";
  if (state === "error" || state === "blocked" || state === "cancelled" || state === "canceled") return "failed";
  if (state === "timeout" || state === "timed_out" || state === "freeze") return "stalled";
  if (state === "warn" || state === "warning" || state === "slow") return "slow_warn";
  if (state === "verify" || state === "checking") return "verifying";
  if (state === "think" || state === "reasoning") return "thinking";
  return null;
}

export function vendorFrom(value: string): OrbVendor {
  if (value.trim().toLowerCase() === "generic") return "generic";
  return normalizeExecutor(value);
}

export function normalizeProvider(value: string): OrbModel | "" {
  return classifyModelProvider(value);
}

export interface OrbViewOptions {
  state: OrbState;
  vendor: OrbVendor;
  provider?: string;
  size?: number;
  key?: string;
  /** True when rendering the host Brain Orb. */
  isBrain?: boolean;
  /** State-driven Brain Orb palette; only meaningful on the Brain Orb. */
  brainState?: BrainOrbState;
  /** Session orchestration active state (defaults to true; false = dormant Brain Orb standby). */
  orchestrationActive?: boolean;
}

function escapeAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Markup for one orb; mount with `mountOrbs(root)` after injecting it. */
export function renderOrb(options: OrbViewOptions): string {
  const size = options.size ?? 38;
  const provider = options.provider ? normalizeProvider(options.provider) : "";
  const key = options.key ? ` data-orb-key="${escapeAttr(options.key)}"` : "";
  const providerAttr = provider ? ` data-orb-provider="${provider}"` : "";
  const brainFlagAttr = options.isBrain ? ` data-brain-orb=""` : "";
  const brainAttr = options.brainState ? ` data-orb-brain-state="${options.brainState}"` : "";
  const orchAttr =
    options.orchestrationActive === undefined
      ? ""
      : ` data-orb-orchestration="${options.orchestrationActive ? "active" : "standby"}"`;
  return `<span class="orb" style="--orb-size:${size}px" aria-hidden="true"><canvas class="orb-canvas" data-orb data-orb-state="${options.state}" data-orb-vendor="${options.vendor}"${providerAttr}${brainFlagAttr}${brainAttr}${orchAttr}${key} data-orb-size="${size}"></canvas></span>`;
}

export interface OrbUpdate {
  orbState?: OrbState;
  vendor?: OrbVendor;
  modelProvider?: string;
  brainState?: BrainOrbState;
  orchestrationActive?: boolean;
}

/**
 * Update a mounted orb in place. Only the target state/vendor/provider change;
 * the canvas, its animation clock, and the shared RAF loop are preserved, so
 * polling never resets or restarts the animation.
 */
export function updateOrb(canvas: HTMLCanvasElement, update: OrbUpdate): void {
  let changed = false;
  if (update.orbState && canvas.dataset.orbState !== update.orbState) {
    canvas.dataset.orbState = update.orbState;
    changed = true;
  }
  if (update.vendor && canvas.dataset.orbVendor !== update.vendor) {
    canvas.dataset.orbVendor = update.vendor;
    changed = true;
  }
  if (update.modelProvider !== undefined) {
    const provider = normalizeProvider(update.modelProvider);
    if (provider && canvas.dataset.orbProvider !== provider) {
      canvas.dataset.orbProvider = provider;
      changed = true;
    } else if (!provider && canvas.dataset.orbProvider) {
      delete canvas.dataset.orbProvider;
      changed = true;
    }
  }
  if (update.brainState) {
    const next = brainOrbState(update.brainState);
    if (canvas.dataset.orbBrainState !== next) {
      canvas.dataset.orbBrainState = next;
      changed = true;
    }
  }
  if (update.orchestrationActive !== undefined) {
    const next = update.orchestrationActive ? "active" : "standby";
    if (canvas.dataset.orbOrchestration !== next) {
      canvas.dataset.orbOrchestration = next;
      changed = true;
    }
  }
  if (!changed) return;
  // Repaint once from the existing clock so the new state is visible immediately
  // even when the shared RAF loop is paused (reduced motion / hidden tab).
  for (const instance of instances) {
    if (instance.canvas === canvas) {
      instance.redraw();
      break;
    }
  }
  schedule();
}

/* ------------------------------------------------------------------ *
 * Animation clocks, keyed by orb identity
 * ------------------------------------------------------------------ */

const clocks = new Map<string, number>();

function readClock(key: string): number | null {
  if (!key) return null;
  return clocks.get(key) ?? null;
}

function writeClock(key: string, value: number): void {
  if (!key) return;
  clocks.set(key, value);
  if (clocks.size > 240) {
    const oldest = clocks.keys().next().value;
    if (typeof oldest === "string" && oldest !== key) clocks.delete(oldest);
  }
}

/* ------------------------------------------------------------------ *
 * Per-canvas instance
 * ------------------------------------------------------------------ */

class ThinkingOrbCanvas {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly key: string;

  private state: OrbState;
  private vendor: OrbVendor;
  private provider = "";
  private isBrain = false;
  private brainState: BrainOrbState | null = null;
  private orchestrationActive = true;
  private transitionKind: "boot" | "shutdown" | null = null;
  private transitionElapsed = 0;
  private transitionDuration = BRAIN_BOOT_DURATION_SEC;

  private size = 38;
  private dpr = 0;
  private time = 0;

  constructor(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, reduced: boolean) {
    this.canvas = canvas;
    this.ctx = ctx;
    this.key = canvas.dataset.orbKey ?? "";
    this.state = normalizeOrbState(canvas.dataset.orbState ?? "") ?? "queued";
    this.vendor = vendorFrom(canvas.dataset.orbVendor ?? "dsh");
    this.provider = canvas.dataset.orbProvider ?? "";
    this.brainState = canvas.dataset.orbBrainState ? brainOrbState(canvas.dataset.orbBrainState) : null;
    this.isBrain = canvas.hasAttribute("data-brain-orb") || this.brainState !== null;
    this.orchestrationActive = this.isBrain ? canvas.dataset.orbOrchestration !== "standby" : true;
    this.time = readClock(this.key) ?? (reduced ? 0.6 : 0);
  }

  get hasTransition(): boolean {
    return this.transitionKind !== null;
  }

  private readState(): void {
    const state = normalizeOrbState(this.canvas.dataset.orbState ?? "");
    const vendor = vendorFrom(this.canvas.dataset.orbVendor ?? this.vendor);
    const provider = this.canvas.dataset.orbProvider ?? "";
    const brainState = this.canvas.dataset.orbBrainState ? brainOrbState(this.canvas.dataset.orbBrainState) : null;
    const isBrain = this.canvas.hasAttribute("data-brain-orb") || brainState !== null;
    const orchestrationActive = isBrain
      ? this.canvas.dataset.orbOrchestration !== "standby"
      : true;
    if (
      state === this.state &&
      vendor === this.vendor &&
      provider === this.provider &&
      isBrain === this.isBrain &&
      brainState === this.brainState &&
      orchestrationActive === this.orchestrationActive
    ) return;
    if (isBrain && orchestrationActive !== this.orchestrationActive) {
      const reduced = prefersReducedMotion();
      const nextDuration = reduced
        ? BRAIN_REDUCED_TRANSITION_SEC
        : orchestrationActive
          ? BRAIN_BOOT_DURATION_SEC
          : BRAIN_SHUTDOWN_DURATION_SEC;
      const reverseCarry =
        this.transitionKind !== null && this.transitionDuration > 0
          ? Math.max(0, Math.min(1, 1 - this.transitionElapsed / this.transitionDuration))
          : 0;
      this.transitionKind = orchestrationActive ? "boot" : "shutdown";
      this.transitionDuration = nextDuration;
      this.transitionElapsed = reverseCarry * nextDuration;
    } else if (!isBrain) {
      this.transitionKind = null;
      this.transitionElapsed = 0;
    }
    this.state = state ?? this.state;
    this.vendor = vendor;
    this.provider = provider;
    this.isBrain = isBrain;
    this.brainState = brainState;
    this.orchestrationActive = orchestrationActive;
  }

  private measure(): void {
    const rect = this.canvas.getBoundingClientRect();
    const fallback = Number(this.canvas.dataset.orbSize ?? 38);
    const size = Math.max(16, Math.min(512, Math.round(rect.width || fallback)));
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    if (size === this.size && dpr === this.dpr) return;
    this.size = size;
    this.dpr = dpr;
    this.canvas.width = Math.round(size * dpr);
    this.canvas.height = Math.round(size * dpr);
  }

  private draw(): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.size, this.size);
    const palette = this.brainState ? brainOrbPalette(this.brainState) : null;
    const transition: OrbOrchestrationTransition | null =
      this.transitionKind !== null
        ? {
            kind: this.transitionKind,
            progress: Math.min(1, Math.max(0, this.transitionElapsed / Math.max(0.001, this.transitionDuration))),
            reducedMotion: prefersReducedMotion(),
          }
        : null;
    drawOrbFamily(
      ctx,
      this.size,
      {
        ...resolveOrbFamily(this.state, this.vendor, this.provider),
        isBrain: this.isBrain,
        ...(palette ? { palette: { hue: palette.hue, accent: palette.accent } } : {}),
        orchestrationActive: this.orchestrationActive,
        transition,
      },
      this.time,
      this.dpr,
    );
  }

  prime(): void {
    this.measure();
    this.draw();
    writeClock(this.key, this.time);
  }

  step(dt: number, reduced = false): void {
    this.readState();
    this.measure();
    if (this.transitionKind !== null) {
      this.transitionElapsed += dt;
      if (this.transitionElapsed >= this.transitionDuration) {
        this.transitionKind = null;
        this.transitionElapsed = 0;
      }
    }
    // Pass wall time through; the health clock (slow/stalled) is applied once
    // inside the renderer so slowness cannot be squared.
    if (!reduced) this.time += dt;
    this.draw();
    writeClock(this.key, this.time);
  }

  redraw(): void {
    this.readState();
    this.measure();
    this.draw();
  }
}

/* ------------------------------------------------------------------ *
 * Shared RAF manager
 * ------------------------------------------------------------------ */

const instances = new Set<ThinkingOrbCanvas>();
const instanceByCanvas = new WeakMap<HTMLCanvasElement, ThinkingOrbCanvas>();
const mounted = new WeakSet<HTMLCanvasElement>();
let frameHandle = 0;
let lastTick = 0;
let listening = false;

const reducedMotion =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null;

function prefersReducedMotion(): boolean {
  if (reducedMotion) return reducedMotion.matches;
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true
  );
}

function hasActiveTransition(): boolean {
  for (const instance of instances) {
    if (instance.hasTransition) return true;
  }
  return false;
}

function schedule(): void {
  if (frameHandle !== 0 || (typeof document !== "undefined" && document.hidden)) return;
  if (prefersReducedMotion() && !hasActiveTransition()) return;
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return;
  frameHandle = window.requestAnimationFrame(tick);
}

function tick(now: number): void {
  frameHandle = 0;
  const dt = lastTick === 0 ? 1 / 60 : Math.min(0.05, (now - lastTick) / 1000);
  lastTick = now;
  const reduced = prefersReducedMotion();
  let alive = false;
  for (const instance of instances) {
    if (!instance.canvas.isConnected) {
      instances.delete(instance);
      mounted.delete(instance.canvas);
      instanceByCanvas.delete(instance.canvas);
      continue;
    }
    alive = true;
    instance.step(dt, reduced);
  }
  if (alive && (!reduced || hasActiveTransition())) schedule();
}

function ensureListeners(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener?.("resize", () => {
    for (const instance of instances) instance.redraw();
  });
  document?.addEventListener?.("visibilitychange", () => {
    if (document.hidden) {
      if (frameHandle !== 0) window.cancelAnimationFrame?.(frameHandle);
      frameHandle = 0;
      lastTick = 0;
    } else {
      lastTick = 0;
      schedule();
    }
  });
  reducedMotion?.addEventListener?.("change", () => {
    if (reducedMotion.matches) {
      if (frameHandle !== 0) window.cancelAnimationFrame?.(frameHandle);
      frameHandle = 0;
      for (const instance of instances) instance.redraw();
    } else {
      lastTick = 0;
      schedule();
    }
  });
}

/**
 * Mount one individual orb `<canvas>` and return a cleanup function that
 * unmounts strictly that canvas without scanning or touching siblings.
 */
export function mountOrb(canvas: HTMLCanvasElement): () => void {
  ensureListeners();
  let instance = instanceByCanvas.get(canvas);
  if (!mounted.has(canvas) || !instance) {
    const ctx = canvas.getContext("2d");
    if (!ctx) return () => undefined;
    mounted.add(canvas);
    instance = new ThinkingOrbCanvas(canvas, ctx, prefersReducedMotion());
    instanceByCanvas.set(canvas, instance);
    instances.add(instance);
    instance.prime();
  }
  schedule();
  const owned = instance;
  return () => {
    instances.delete(owned);
    mounted.delete(canvas);
    if (instanceByCanvas.get(canvas) === owned) {
      instanceByCanvas.delete(canvas);
    }
    if (instances.size === 0 && frameHandle !== 0) {
      window.cancelAnimationFrame?.(frameHandle);
      frameHandle = 0;
      lastTick = 0;
    }
  };
}

/** Mount every orb canvas below `rootNode`. Detached canvases self-prune. */
export function mountOrbs(rootNode: ParentNode): void {
  const canvases = rootNode.querySelectorAll<HTMLCanvasElement>("canvas[data-orb]");
  for (const canvas of canvases) {
    mountOrb(canvas);
  }
}
