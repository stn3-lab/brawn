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

import { EXECUTORS, normalizeExecutor } from "./executorRegistry";
import { classifyModelProvider } from "../../shared/model_provider";
import { brainOrbState, brainOrbPalette, drawOrbFamily, resolveOrbFamily, type BrainOrbState, type OrbModel } from "./orbFamily";

export type OrbStage =
  | "idle"
  | "preparing"
  | "thinking"
  | "working"
  | "verifying"
  | "done"
  | "blocked";

export type OrbState =
  | "queued"
  | "thinking"
  | "executing"
  | "verifying"
  | "slow_warn"
  | "stalled"
  | "failed"
  | "completed";

export type OrbVendor = "agy" | "dsh" | "claude" | "codex";

export const VENDOR_COLORS: Record<OrbVendor, string> = {
  agy: EXECUTORS.agy.hue,
  dsh: EXECUTORS.dsh.hue,
  claude: EXECUTORS.claude.hue,
  codex: EXECUTORS.codex.hue,
};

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


export function normalizeStage(value: string): OrbStage {
  const stage = value.trim().toLowerCase();
  if (stage === "preparing" || stage === "thinking" || stage === "working" || stage === "verifying") {
    return stage;
  }
  if (stage === "done" || stage === "completed" || stage === "success") return "done";
  if (stage === "blocked" || stage === "failed" || stage === "error") return "blocked";
  return "idle";
}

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
  return normalizeExecutor(value);
}

export function normalizeProvider(value: string): OrbModel | "" {
  return classifyModelProvider(value);
}

export function vendorColor(vendor: OrbVendor): string {
  return VENDOR_COLORS[vendor];
}

export interface OrbViewOptions {
  state: OrbState;
  vendor: OrbVendor;
  provider?: string;
  size?: number;
  key?: string;
  /** State-driven Brain Orb palette; only meaningful on the Brain Orb. */
  brainState?: BrainOrbState;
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
  const brainAttr = options.brainState ? ` data-orb-brain-state="${options.brainState}"` : "";
  return `<span class="orb" style="--orb-size:${size}px" aria-hidden="true"><canvas class="orb-canvas" data-orb data-orb-state="${options.state}" data-orb-vendor="${options.vendor}"${providerAttr}${brainAttr}${key} data-orb-size="${size}"></canvas></span>`;
}

export interface OrbUpdate {
  orbState?: OrbState;
  vendor?: OrbVendor;
  modelProvider?: string;
  brainState?: BrainOrbState;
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
  private brainState: BrainOrbState | null = null;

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
    this.time = readClock(this.key) ?? (reduced ? 0.6 : 0);
  }

  private readState(): void {
    const state = normalizeOrbState(this.canvas.dataset.orbState ?? "");
    const vendor = vendorFrom(this.canvas.dataset.orbVendor ?? this.vendor);
    const provider = this.canvas.dataset.orbProvider ?? "";
    const brainState = this.canvas.dataset.orbBrainState ? brainOrbState(this.canvas.dataset.orbBrainState) : null;
    if (
      state === this.state &&
      vendor === this.vendor &&
      provider === this.provider &&
      brainState === this.brainState
    ) return;
    this.state = state ?? this.state;
    this.vendor = vendor;
    this.provider = provider;
    this.brainState = brainState;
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
    drawOrbFamily(
      ctx,
      this.size,
      {
        ...resolveOrbFamily(this.state, this.vendor, this.provider),
        ...(palette ? { palette: { hue: palette.hue, accent: palette.accent } } : {}),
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

  step(dt: number): void {
    this.readState();
    this.measure();
    // Pass wall time through; the health clock (slow/stalled) is applied once
    // inside the renderer so slowness cannot be squared.
    this.time += dt;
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
const mounted = new WeakSet<HTMLCanvasElement>();
let frameHandle = 0;
let lastTick = 0;
let listening = false;

const reducedMotion =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null;

function schedule(): void {
  if (frameHandle !== 0 || document.hidden || reducedMotion?.matches) return;
  frameHandle = window.requestAnimationFrame(tick);
}

function tick(now: number): void {
  frameHandle = 0;
  const dt = lastTick === 0 ? 1 / 60 : Math.min(0.05, (now - lastTick) / 1000);
  lastTick = now;
  let alive = false;
  for (const instance of instances) {
    if (!instance.canvas.isConnected) {
      instances.delete(instance);
      continue;
    }
    alive = true;
    instance.step(dt);
  }
  if (alive) schedule();
}

function ensureListeners(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("resize", () => {
    for (const instance of instances) instance.redraw();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (frameHandle !== 0) window.cancelAnimationFrame(frameHandle);
      frameHandle = 0;
      lastTick = 0;
    } else {
      lastTick = 0;
      schedule();
    }
  });
  reducedMotion?.addEventListener("change", () => {
    if (reducedMotion.matches) {
      if (frameHandle !== 0) window.cancelAnimationFrame(frameHandle);
      frameHandle = 0;
      for (const instance of instances) instance.redraw();
    } else {
      lastTick = 0;
      schedule();
    }
  });
}

/** Mount every orb canvas below `rootNode`. Detached canvases self-prune. */
export function mountOrbs(rootNode: ParentNode): void {
  ensureListeners();
  const canvases = rootNode.querySelectorAll<HTMLCanvasElement>("canvas[data-orb]");
  for (const canvas of canvases) {
    if (mounted.has(canvas)) continue;
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;
    mounted.add(canvas);
    const instance = new ThinkingOrbCanvas(canvas, ctx, reducedMotion?.matches ?? false);
    instances.add(instance);
    instance.prime();
  }
  schedule();
}

export function orbCount(): number {
  return instances.size;
}
