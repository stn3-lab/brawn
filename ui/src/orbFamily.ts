/**
 * Brawn orb family.
 *
 * One visual grammar for every agent harness:
 *   - static 3D silhouette = harness identity
 *   - logo inside the core    = model identity
 *   - dust-shell motion       = lifecycle
 *   - colour + clock          = health
 *
 * Lifecycle motion is delegated to the MIT-licensed `thinking-orbs` 0.3.2
 * engine (https://libraries.dev/orbs, © Jakub Antalík). The harness mark is
 * deliberately static; only the dust shell carries the loop.
 */

import { MODE_FRAMES, resolvePreset } from "thinking-orbs";
import { paintFrame } from "thinking-orbs/engine";
import type { ModeOpts, OrbFrame, OrbSize, OrbState as EngineState } from "thinking-orbs/engine";

import { EXECUTORS, normalizeExecutor } from "./executorRegistry";
import { classifyModelProvider } from "../../shared/model_provider";

export type OrbLifecycle = "queued" | "thinking" | "executing" | "verifying" | "completed";
export type OrbHealth = "normal" | "slow" | "stalled" | "failed";
export type OrbHarness = "claude" | "codex" | "agy" | "dsh" | "generic";
export type OrbModel = "anthropic" | "openai" | "google" | "deepseek";

export const BRAIN_BOOT_DURATION_SEC = 0.95;
export const BRAIN_SHUTDOWN_DURATION_SEC = 0.55;
export const BRAIN_REDUCED_TRANSITION_SEC = 0.18;

export interface OrbOrchestrationTransition {
  kind: "boot" | "shutdown";
  /** Normalized progress in [0, 1]. */
  progress: number;
  /** When true, skip radial burst/swirl and use a simple opacity crossfade. */
  reducedMotion?: boolean;
}

export interface OrchestrationVisual {
  /** 0 = fully active, 1 = fully dormant standby. */
  dormantMix: number;
  /** Core scale multiplier (1 normal, dips to 0.94 during boot charge). */
  coreScale: number;
  /** Outer dust shell opacity multiplier in [0, 1]. 0 hides the dust shell. */
  dustAlpha: number;
  /** Outer dust radial scale relative to normal orbit (0.2 -> 1.0 on boot, 1.0 -> 0.2 on shutdown). */
  dustRadialScale: number;
  /** Tangential swirl angle in radians applied to dust dots during bloom/contraction. */
  dustSwirlRad: number;
  /** Mark layer opacity multiplier in [0, 1]. */
  markAlpha: number;
  /** Expanding ignition pulse ring progress in [0, 1]. */
  ignitionRingProgress: number;
  /** Expanding ignition pulse ring opacity in [0, 1]. */
  ignitionRingAlpha: number;
  /** Static dormant rim glow intensity in [0, 1]. */
  dormantRimAlpha: number;
}

export interface OrbFamilySpec {
  harness: OrbHarness;
  /** Empty when the model is unknown; the harness identity still renders. */
  model: OrbModel | "";
  lifecycle: OrbLifecycle;
  health: OrbHealth;
  /** True when rendering the host Brain Orb (drives standby/boot choreography). */
  isBrain?: boolean;
  /** Optional state-driven shell palette (used by the Brain Orb). */
  palette?: { hue: string; accent: string };
  /** Session orchestration state; defaults to true (non-brain orbs always active). */
  orchestrationActive?: boolean;
  /** Optional one-shot boot-up / shut-down animation state (Brain Orb only). */
  transition?: OrbOrchestrationTransition | null;
}

export type BrainOrbState = "idle" | "working" | "warning" | "error";

export interface BrainOrbPalette {
  state: BrainOrbState;
  /** Base shell hue — cool mist for idle, indigo for working, … */
  hue: string;
  /** Highlight / core accent paired with the shell hue. */
  accent: string;
  /** CSS glow used by the surrounding halo. */
  glow: string;
  /** Outer context-arc stroke. */
  arc: string;
}

/**
 * State-driven Brain Orb palettes. `idle` is deliberately star-silver /
 * mist-slate, never amber/gold.
 */
export const BRAIN_STATE_PALETTES: Record<BrainOrbState, BrainOrbPalette> = {
  idle: {
    state: "idle",
    hue: "#9fb0c4",
    accent: "#e4edf7",
    glow: "rgba(174, 192, 212, 0.34)",
    arc: "#9aafc5",
  },
  working: {
    state: "working",
    hue: "#5b5cf0",
    accent: "#a78bfa",
    glow: "rgba(99, 102, 241, 0.54)",
    arc: "#818cf8",
  },
  warning: {
    state: "warning",
    hue: "#d97706",
    accent: "#fbbf24",
    glow: "rgba(245, 158, 11, 0.48)",
    arc: "#f59e0b",
  },
  error: {
    state: "error",
    hue: "#dc2626",
    accent: "#fb7185",
    glow: "rgba(225, 29, 72, 0.5)",
    arc: "#f43f5e",
  },
};

export function brainOrbState(value: unknown): BrainOrbState {
  const state = typeof value === "string" ? value.trim().toLowerCase() : "";
  return state === "working" || state === "warning" || state === "error" ? state : "idle";
}

export function brainOrbPalette(value: unknown): BrainOrbPalette {
  return BRAIN_STATE_PALETTES[brainOrbState(value)];
}

export const ORB_FAMILY_HARNESS_COLORS: Record<OrbHarness, { hue: string; accent: string }> = {
  dsh: { hue: EXECUTORS.dsh.hue, accent: EXECUTORS.dsh.accent },
  claude: { hue: EXECUTORS.claude.hue, accent: EXECUTORS.claude.accent },
  codex: { hue: EXECUTORS.codex.hue, accent: EXECUTORS.codex.accent },
  agy: { hue: EXECUTORS.agy.hue, accent: EXECUTORS.agy.accent },
  generic: { hue: "#7C8BA1", accent: "#CBD5E1" },
};

export const ORB_FAMILY_MODEL_COLORS: Record<OrbModel, { hue: string; accent: string; short: string }> = {
  anthropic: { hue: EXECUTORS.claude.hue, accent: EXECUTORS.claude.accent, short: "C" },
  openai: { hue: EXECUTORS.codex.hue, accent: EXECUTORS.codex.accent, short: "O" },
  google: { hue: EXECUTORS.agy.hue, accent: EXECUTORS.agy.accent, short: "G" },
  deepseek: { hue: EXECUTORS.dsh.hue, accent: EXECUTORS.dsh.accent, short: "D" },
};

const STATUS_COLOR: Record<Exclude<OrbHealth, "normal">, string> = {
  slow: "#FFB020",
  stalled: "#9C936B",
  failed: "#FF453A",
};

interface LifeCycleProfile {
  dim: number;
  core: number;
}

const LIFECYCLES: Record<OrbLifecycle, LifeCycleProfile> = {
  queued: { dim: 0.5, core: 0.58 },
  thinking: { dim: 0.88, core: 0.82 },
  executing: { dim: 1, core: 1 },
  verifying: { dim: 0.94, core: 0.9 },
  completed: { dim: 0.82, core: 0.92 },
};

interface HealthProfile {
  mix: number;
  dim: number;
  core: number;
}

const STATUSES: Record<OrbHealth, HealthProfile> = {
  normal: { mix: 0, dim: 1, core: 1 },
  slow: { mix: 0.9, dim: 0.92, core: 0.9 },
  stalled: { mix: 0.95, dim: 0.62, core: 0.5 },
  failed: { mix: 1, dim: 0.85, core: 0.45 },
};

/** The eight orb states below remain the public contract. */
const LEGACY_STATE: Record<string, { lifecycle: OrbLifecycle; health: OrbHealth }> = {
  queued: { lifecycle: "queued", health: "normal" },
  thinking: { lifecycle: "thinking", health: "normal" },
  executing: { lifecycle: "executing", health: "normal" },
  verifying: { lifecycle: "verifying", health: "normal" },
  slow_warn: { lifecycle: "thinking", health: "slow" },
  stalled: { lifecycle: "thinking", health: "stalled" },
  failed: { lifecycle: "executing", health: "failed" },
  completed: { lifecycle: "completed", health: "normal" },
};

const LIFECYCLE_ENGINE_STATE: Record<Exclude<OrbLifecycle, "completed">, EngineState> = {
  queued: "weaving",
  thinking: "composing",
  executing: "solving",
  verifying: "searching",
};

const TAU = Math.PI * 2;
const CAM = 6.2;
const SHELL_R = 0.84;
const CORE_R = 0.29;
const CORE_LOGO_SCALE: Record<OrbModel, number> = {
  anthropic: 0.62,
  openai: 0.56,
  google: 0.55,
  deepseek: 0.58,
};

const clamp = (x: number, a: number, b: number): number => Math.max(a, Math.min(b, x));
const ease = (x: number): number => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};
const easeOutCubic = (x: number): number => {
  const t = clamp(x, 0, 1);
  return 1 - Math.pow(1 - t, 3);
};
const smoothStep = (a: number, b: number, x: number): number => ease((x - a) / (b - a));

/**
 * Pure choreography helper for the Brain Orb's Standby / Boot-Up / Shut-Down states.
 * Exported so animation curves can be verified deterministically without a GPU.
 */
export function computeOrchestrationVisual(
  isBrain: boolean,
  orchestrationActive = true,
  transition: OrbOrchestrationTransition | null = null,
): OrchestrationVisual {
  if (!isBrain) {
    return {
      dormantMix: 0,
      coreScale: 1,
      dustAlpha: 1,
      dustRadialScale: 1,
      dustSwirlRad: 0,
      markAlpha: 1,
      ignitionRingProgress: 0,
      ignitionRingAlpha: 0,
      dormantRimAlpha: 0,
    };
  }
  if (!transition) {
    if (orchestrationActive === false) {
      return {
        dormantMix: 1,
        coreScale: 1,
        dustAlpha: 0,
        dustRadialScale: 0.2,
        dustSwirlRad: 0,
        markAlpha: 0,
        ignitionRingProgress: 0,
        ignitionRingAlpha: 0,
        dormantRimAlpha: 1,
      };
    }
    return {
      dormantMix: 0,
      coreScale: 1,
      dustAlpha: 1,
      dustRadialScale: 1,
      dustSwirlRad: 0,
      markAlpha: 1,
      ignitionRingProgress: 0,
      ignitionRingAlpha: 0,
      dormantRimAlpha: 0,
    };
  }

  const p = clamp(transition.progress, 0, 1);
  if (transition.reducedMotion) {
    const e = easeOutCubic(p);
    const activeLevel = transition.kind === "boot" ? e : 1 - e;
    return {
      dormantMix: 1 - activeLevel,
      coreScale: 1,
      dustAlpha: activeLevel,
      dustRadialScale: 1,
      dustSwirlRad: 0,
      markAlpha: activeLevel,
      ignitionRingProgress: 0,
      ignitionRingAlpha: 0,
      dormantRimAlpha: 1 - activeLevel,
    };
  }

  if (transition.kind === "boot") {
    // 0-20%: core inward charge (scale 0.94 at peak) + soft radial ignition pulse ring.
    const coreScale = p < 0.2 ? 1 - 0.06 * Math.sin((p / 0.2) * Math.PI) : 1;
    const ringWindow = 0.42;
    const ignitionRingProgress = p < ringWindow ? p / ringWindow : 1;
    const ignitionRingAlpha =
      p < ringWindow
        ? (1 - ignitionRingProgress) *
          Math.sin(clamp(p / 0.12, 0, 1) * Math.PI * 0.5) *
          0.52
        : 0;
    // 20-85%: dust blooms radially outward (0.2R -> 1.0R) with tangential swirl & easeOutCubic opacity.
    // 85-100%: seamless lock-in (radialScale=1, swirl=0, dustAlpha=1) to normal thinking-orbs orbit.
    const bloomU = clamp((p - 0.2) / 0.65, 0, 1);
    const bloomEased = easeOutCubic(bloomU);
    return {
      dormantMix: 1 - easeOutCubic(clamp(p / 0.35, 0, 1)),
      coreScale,
      dustAlpha: p < 0.2 ? 0 : bloomEased,
      dustRadialScale: 0.2 + 0.8 * bloomEased,
      dustSwirlRad: (1 - bloomEased) * 0.9,
      markAlpha: p < 0.25 ? 0 : easeOutCubic(clamp((p - 0.25) / 0.65, 0, 1)),
      ignitionRingProgress,
      ignitionRingAlpha,
      dormantRimAlpha: 1 - easeOutCubic(clamp(p / 0.25, 0, 1)),
    };
  }

  // Shut-down (~0.55s): dust contracts softly back into core and fades out.
  const e = easeOutCubic(p);
  return {
    dormantMix: e,
    coreScale: 1,
    dustAlpha: 1 - e,
    dustRadialScale: 1 - 0.8 * e,
    dustSwirlRad: -0.45 * e,
    markAlpha: clamp(1 - e * 1.3, 0, 1),
    ignitionRingProgress: 0,
    ignitionRingAlpha: 0,
    dormantRimAlpha: smoothStep(0.35, 1, p),
  };
}
const rand = (n: number): number => {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};

/** Measured from the 256px Claude Code mark: [angle°, length, half-width]. */
const CLAUDE_RAY_SPEC: readonly (readonly [number, number, number])[] = [
  [8.5, 0.783, 0.07], [47.5, 0.812, 0.122], [80.3, 0.787, 0.076],
  [116.8, 0.9, 0.104], [146.3, 0.846, 0.087], [180.2, 0.827, 0.047],
  [213.8, 0.781, 0.076], [238, 0.814, 0.058], [266.2, 0.801, 0.058],
  [300, 0.783, 0.081], [318.5, 0.802, 0.058], [347.2, 0.795, 0.064],
];

type Rgb = readonly [number, number, number];

/** Neutral core tint used when the model behind a harness is unknown. */
const UNKNOWN_MODEL_CORE: Rgb = [198, 208, 222];
/** Cool-silver dormant palette for the Brain Orb in Standby mode. */
const DORMANT_SILVER: Rgb = [176, 190, 208];

function hexRgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [n >> 16 & 255, n >> 8 & 255, n & 255];
}

function mixRgb(a: Rgb, b: Rgb, x: number): Rgb {
  return [
    a[0] + (b[0] - a[0]) * x,
    a[1] + (b[1] - a[1]) * x,
    a[2] + (b[2] - a[2]) * x,
  ];
}

function mixWhite(rgb: Rgb, w: number, a: number): string {
  const f = (v: number): number => Math.round(v * (1 - w) + 255 * w);
  return `rgba(${f(rgb[0])},${f(rgb[1])},${f(rgb[2])},${a})`;
}

function harnessInk(harness: OrbHarness, x = 0): Rgb {
  const h = ORB_FAMILY_HARNESS_COLORS[harness];
  return mixRgb(hexRgb(h.hue), hexRgb(h.accent), clamp((x + 1) / 2, 0, 1));
}

function modelInk(model: OrbModel, x = 0): Rgb {
  const m = ORB_FAMILY_MODEL_COLORS[model];
  return mixRgb(hexRgb(m.hue), hexRgb(m.accent), clamp((x + 1) / 2, 0, 1));
}

function tintStatus(base: Rgb, health: OrbHealth): Rgb {
  if (health === "normal") return base;
  return mixRgb(base, hexRgb(STATUS_COLOR[health]), STATUSES[health].mix);
}

function shellHue(harness: OrbHarness, health: OrbHealth, x = 0): Rgb {
  return tintStatus(harnessInk(harness, x), health);
}

function coreHue(model: OrbModel, health: OrbHealth, x = 0): Rgb {
  return health === "normal" ? modelInk(model, x) : hexRgb(STATUS_COLOR[health]);
}

function modelTint(model: OrbModel, health: OrbHealth, x = 0): Rgb {
  return tintStatus(modelInk(model, x), health);
}

function slowClock(t: number): number {
  return t * 0.18;
}

/** A failing lamp, not a running engine: geometry freezes, luminance breathes. */
function failureFlicker(t: number): number {
  return 0.92 + 0.06 * Math.sin(t * 11.7) + 0.03 * Math.sin(t * 7.3 + 1.4);
}

function visualOf(lifecycle: OrbLifecycle, health: OrbHealth): {
  clock: (t: number) => number;
  dim: number;
  core: number;
  failed: boolean;
  stalled: boolean;
} {
  const L = LIFECYCLES[lifecycle];
  const S = STATUSES[health];
  const clock = health === "stalled" ? (): number => 2.8 : health === "slow" ? slowClock : (t: number): number => t;
  return {
    clock,
    dim: L.dim * S.dim,
    core: L.core * S.core,
    failed: health === "failed",
    stalled: health === "stalled",
  };
}

function normalizeVendor(vendor: string): OrbHarness {
  if (vendor.trim().toLowerCase() === "generic") return "generic";
  return normalizeExecutor(vendor);
}

function normalizeModel(provider: string): OrbModel | "" {
  return classifyModelProvider(provider);
}

/**
 * Resolve the public state/vendor/provider triple into the four independent
 * visual layers. Exported so mapping changes do not require a canvas.
 */
export function resolveOrbFamily(state: string, vendor: string, provider = ""): OrbFamilySpec {
  const key = state.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const harness = normalizeVendor(vendor);
  const mapped: { lifecycle: OrbLifecycle; health: OrbHealth } =
    LEGACY_STATE[key] ?? { lifecycle: "queued", health: "normal" };
  return {
    harness,
    model: normalizeModel(provider),
    lifecycle: mapped.lifecycle,
    health: mapped.health,
  };
}

/* ------------------------------------------------------------------ *
 * Harness silhouettes
 * ------------------------------------------------------------------ */

interface MarkPoint {
  x: number;
  y: number;
  z: number;
  tx: number;
  ty: number;
  tz: number;
  flow: number;
  arm: number;
  seed: number;
  spine: boolean;
  edgeGain?: number;
}

function rot3(x: number, y: number, z: number, yaw: number, tilt: number): { x: number; y: number; z: number } {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const x1 = x * cy + z * sy;
  const z1 = -x * sy + z * cy;
  const ct = Math.cos(tilt);
  const st = Math.sin(tilt);
  return { x: x1, y: y * ct - z1 * st, z: y * st + z1 * ct };
}

const persp = (z: number): number => CAM / (CAM - z);

function markPoint(
  x: number,
  y: number,
  z: number,
  tx: number,
  ty: number,
  tz: number,
  flow: number,
  arm: number,
  seed: number,
  spine: boolean,
): MarkPoint {
  const l = Math.hypot(tx, ty, tz) || 1;
  return {
    x,
    y,
    z,
    tx: tx / l,
    ty: ty / l,
    tz: tz / l,
    flow,
    arm,
    seed,
    spine,
  };
}

/** Sample a filled 24×24 vendor glyph and lift it onto the sphere. */
function sampleLogoMark(
  pathD: string,
  { count = 3000, scale = 0.96, seedBase = 1, edge = false, edgeGain = 1, fillRule = "nonzero" }:
    { count?: number; scale?: number; seedBase?: number; edge?: boolean; edgeGain?: number; fillRule?: CanvasFillRule } = {},
): MarkPoint[] {
  if (typeof document === "undefined") return [];
  const S = 192;
  const c = document.createElement("canvas");
  c.width = c.height = S;
  const g = c.getContext("2d");
  if (!g) return [];
  g.translate(S / 2, S / 2);
  g.scale(S / 24 * scale, S / 24 * scale);
  g.translate(-12, -12);
  g.fillStyle = "#fff";
  g.fill(new Path2D(pathD), fillRule);
  const data = g.getImageData(0, 0, S, S).data;

  const cand: [number, number][] = [];
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      const alphaAt = (x: number, y: number): number => data[(y * S + x) * 4 + 3] ?? 0;
      if (alphaAt(px, py) <= 110) continue;
      if (edge) {
        const boundary = alphaAt(px - 1, py) <= 110 || alphaAt(px + 1, py) <= 110
          || alphaAt(px, py - 1) <= 110 || alphaAt(px, py + 1) <= 110;
        if (!boundary) continue;
      }
      const x = (px + 0.5 - S / 2) / (S / 2);
      const y = -(py + 0.5 - S / 2) / (S / 2);
      if (x * x + y * y > 0.94 * 0.94) continue;
      cand.push([x, y]);
    }
  }
  if (!cand.length) return [];

  const out: MarkPoint[] = [];
  const n = Math.min(count, cand.length);
  const step = 7919;
  for (let i = 0; i < n; i++) {
    const [x, y] = cand[(i * step) % cand.length] as [number, number];
    const r = Math.hypot(x, y) || 1e-6;
    const z = Math.sqrt(Math.max(0, 1 - r * r));
    const seed = rand(seedBase * 131.7 + i * 7.13);
    const flow = clamp(r / 0.96, 0, 1);
    const p = markPoint(
      x, y, z,
      x / r, y / r, z / r,
      flow, i % 12, seed, r > 0.7 || i % 37 === 0,
    );
    if (edge) p.edgeGain = edgeGain;
    out.push(p);
  }
  return out;
}

function buildClaudeMark(): MarkPoint[] {
  const out: MarkPoint[] = [];
  CLAUDE_RAY_SPEC.forEach(([deg, len, halfW], ri) => {
    const a = deg * Math.PI / 180;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const r0 = 0.2 * len;
    const N = 430;
    for (let k = 0; k < N; k++) {
      const q = (k + rand(ri * 13.7 + k * 0.61)) / N;
      const u = Math.sqrt((r0 * r0 + q * (len * len - r0 * r0)) / (len * len));
      const taper = (0.62 + 0.38 * smoothStep(0.22, 0.34, u)) * (1 - 0.2 * smoothStep(0.8, 1, u));
      const lateral = rand(ri * 31.7 + k * 7.3) * 2 - 1;
      const jitter = (rand(ri * 53.1 + k * 11.9) - 0.5) * 0.004;
      const w = halfW * taper * lateral + jitter;
      const r = u * len;
      const x = ca * r - sa * w;
      const y = sa * r + ca * w;
      const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
      out.push(markPoint(
        x, y, z,
        -sa, ca, 0,
        u, ri, rand(ri * 71.3 + k * 17.1),
        Math.abs(lateral) > 0.88 || u > 0.94,
      ));
    }
  });
  return out;
}

const LOGO_PATHS = {
  anthropic: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
  openai: "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z",
  google: "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81",
  deepseek: "M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45",
} as const;

/**
 * DSH particle tuning. The whale keeps the shared dust language: a boundary
 * pass for the outline, a sparser body pass for texture, and a low-opacity
 * cobalt haze that binds them without turning into a solid badge.
 */
export const DSH_MARK_STYLE = {
  scale: 0.93,
  edgeCount: 1500,
  bodyCount: 2200,
  edgeGain: 1.4,
  bodyGain: 0.55,
  underlayAlpha: 0.27,
  underlayRadius: 0.8,
} as const;

/** Standalone SVG for the compact model badge; inherits `currentColor`. */
export function modelBadgeSvg(model: OrbModel): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${LOGO_PATHS[model]}" fill="currentColor" fill-rule="evenodd"/></svg>`;
}

export function modelDisplayName(model: OrbModel | ""): string {
  if (!model) return "";
  return { anthropic: "Claude", openai: "OpenAI", google: "Gemini", deepseek: "DeepSeek" }[model];
}

function buildCodexMark(): MarkPoint[] {
  return sampleLogoMark(LOGO_PATHS.openai, {
    count: 3200, scale: 0.97, seedBase: 7, edge: true, edgeGain: 1.55,
  });
}

/**
 * DSH combines a light boundary pass with a sparser interior fill. The edge
 * particles restore the whale outline that pure interior noise blurs away,
 * while the interior particles keep the mark from reading as a hollow ring.
 */
function buildDshMark(): MarkPoint[] {
  const edge = sampleLogoMark(LOGO_PATHS.deepseek, {
    count: DSH_MARK_STYLE.edgeCount,
    scale: DSH_MARK_STYLE.scale,
    seedBase: 11,
    edge: true,
    fillRule: "evenodd",
  });
  const body = sampleLogoMark(LOGO_PATHS.deepseek, {
    count: DSH_MARK_STYLE.bodyCount,
    scale: DSH_MARK_STYLE.scale,
    seedBase: 29,
    edge: false,
    fillRule: "evenodd",
  });
  for (const p of edge) p.edgeGain = DSH_MARK_STYLE.edgeGain;
  for (const p of body) p.edgeGain = DSH_MARK_STYLE.bodyGain;
  return [...edge, ...body];
}

/* ------------------------------------------------------------------ *
 * DeepSeek underlay
 * ------------------------------------------------------------------ */

/**
 * A barely-there tinted haze behind the DSH particle silhouette.
 *
 * Codex gets a fill because its knot is made of thin strokes. The whale is a
 * broad solid shape, so it only needs a whisper of cobalt-tinted body under the
 * particles: enough to bind the dots into one silhouette, never enough to read
 * as a solid sticker or a separate light source.
 */
function drawDshUnderlay(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  R: number,
  hue: Rgb,
  dim: number,
  lamp: number,
): void {
  const path = logoPath("deepseek");
  if (!path) return;
  // Match the projected particle footprint (glyph scale × SHELL_R), not an
  // oversized filled mark.
  const half = R * DSH_MARK_STYLE.underlayRadius;
  const scale = (half * 2) / 24;
  const alpha = clamp(DSH_MARK_STYLE.underlayAlpha * dim * lamp, 0, 1);
  if (alpha <= 0.005) return;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(scale, scale);
  ctx.translate(-12, -12);
  ctx.globalAlpha = alpha;
  const fill = ctx.createLinearGradient(3.5, 2.5, 20.5, 22);
  fill.addColorStop(0, mixWhite(hue, 0.22, 1));
  fill.addColorStop(0.62, mixWhite(hue, 0.12, 1));
  fill.addColorStop(1, mixWhite(hue, 0.06, 1));
  ctx.fillStyle = fill;
  ctx.fill(path, "evenodd");
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = mixWhite(hue, 0.34, 1);
  ctx.lineWidth = 0.65;
  ctx.stroke(path);
  ctx.restore();
}

function archPoint(s: number, yaw: number, tilt: number): { x: number; y: number; z: number } {
  const x = (s * 2 - 1) * 0.87;
  const y = 1.14 * Math.exp(-Math.pow((s * 2 - 1) / 0.56, 2)) - 0.56;
  const z = 0.16 * Math.sin(s * Math.PI * 2 + 0.6);
  return rot3(x, y, z, yaw, tilt);
}

function buildAgyMark(): MarkPoint[] {
  const out: MarkPoint[] = [];
  const N = 1600;
  for (let k = 0; k < N; k++) {
    const u = (k + 0.5) / N;
    const p = archPoint(u, 0, 0);
    const q = u < 0.998 ? archPoint(u + 0.002, 0, 0) : archPoint(u - 0.002, 0, 0);
    const seed = rand(k * 97.1);
    const thickness = 0.014 + 0.034 * rand(k * 7.3);
    out.push(markPoint(
      p.x + (rand(k * 23.1) * 2 - 1) * thickness,
      p.y + (rand(k * 41.9) * 2 - 1) * thickness,
      p.z + (rand(k * 61.7) * 2 - 1) * thickness,
      q.x - p.x, q.y - p.y, q.z - p.z,
      u, k < N / 2 ? 0 : 1, seed, k % 17 === 0,
    ));
  }
  return out;
}

const marks = new Map<OrbHarness, MarkPoint[]>();

function harnessMark(harness: OrbHarness): MarkPoint[] {
  let mark = marks.get(harness);
  if (!mark) {
    mark =
      harness === "claude"
        ? buildClaudeMark()
        : harness === "codex"
          ? buildCodexMark()
          : harness === "dsh"
            ? buildDshMark()
            : harness === "agy"
              ? buildAgyMark()
              : [];
    marks.set(harness, mark);
  }
  return mark;
}

/* ------------------------------------------------------------------ *
 * Drawing helpers
 * ------------------------------------------------------------------ */

let dotSprite: HTMLCanvasElement | null | undefined;

function getDotSprite(): HTMLCanvasElement | null {
  if (dotSprite !== undefined) return dotSprite;
  if (typeof document === "undefined") {
    dotSprite = null;
    return null;
  }
  const c = document.createElement("canvas");
  c.width = c.height = 32;
  const g = c.getContext("2d");
  if (!g) {
    dotSprite = null;
    return null;
  }
  const grd = g.createRadialGradient(16, 16, 0, 16, 16, 16);
  grd.addColorStop(0, "rgba(255,255,255,1)");
  grd.addColorStop(0.18, "rgba(255,255,255,.92)");
  grd.addColorStop(0.42, "rgba(255,255,255,.46)");
  grd.addColorStop(0.72, "rgba(255,255,255,.12)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 32, 32);
  dotSprite = c;
  return c;
}

function drawAmbient(
  ctx: CanvasRenderingContext2D,
  size: number,
  harness: OrbHarness,
  health: OrbHealth,
  paletteHue?: Rgb,
): void {
  const c = size / 2;
  const R = size * 0.47;
  const hue = paletteHue ?? shellHue(harness, health);
  const kx = c - R * 0.18;
  const ky = c - R * 0.2;
  const g = ctx.createRadialGradient(kx, ky, 0, kx, ky, R * 1.26);
  g.addColorStop(0, mixWhite(hue, 0, 0.03));
  g.addColorStop(0.46, mixWhite(hue, 0, 0.013));
  g.addColorStop(0.78, mixWhite(hue, 0, 0.004));
  g.addColorStop(1, mixWhite(hue, 0, 0));
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(kx, ky, R * 1.26, 0, TAU);
  ctx.fill();

  const fx = c + R * 0.24;
  const fy = c + R * 0.28;
  const fill = ctx.createRadialGradient(fx, fy, 0, fx, fy, R * 1.1);
  fill.addColorStop(0, mixWhite(hue, 0.1, 0.014));
  fill.addColorStop(0.64, mixWhite(hue, 0.1, 0.005));
  fill.addColorStop(1, mixWhite(hue, 0.1, 0));
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.arc(fx, fy, R * 1.1, 0, TAU);
  ctx.fill();
}

function scaleCounts(opts: ModeOpts, scale: number): ModeOpts {
  const out: ModeOpts = { ...opts };
  const done = new Set<string>();
  const rt = Math.sqrt(scale);
  const pairs: readonly (readonly [string, string])[] = [
    ["latRings", "lonDensity"],
    ["rings", "lonDensity"],
    ["lanes", "segs"],
  ];
  for (const [a, b] of pairs) {
    const va = out[a];
    const vb = out[b];
    if (va != null && vb != null && !done.has(a) && !done.has(b)) {
      out[a] = Math.max(2, Math.round(va * rt));
      out[b] = Math.max(2, Math.round(vb * rt));
      done.add(a);
      done.add(b);
    }
  }
  for (const k of ["orbitN", "ghostN", "nodeN", "strandN", "signals"]) {
    const v = out[k];
    if (v != null && v !== 0 && !done.has(k)) out[k] = Math.max(1, Math.round(v * scale));
  }
  for (const k of ["iconD"]) {
    const v = out[k];
    if (v != null) out[k] = Math.max(0.02, v * scale);
  }
  return out;
}

function scaleRadii(opts: ModeOpts, scale: number): ModeOpts {
  const out: ModeOpts = { ...opts };
  for (const k of ["rBase", "rDepth", "rActive", "rDot", "ghostR", "partR", "partRDepth", "nodeR", "nodeRDepth"]) {
    const v = out[k];
    if (v != null) out[k] = v * scale;
  }
  out.rSizeMul = (out.rSizeMul ?? 1) * scale;
  return out;
}

function engineOpts(size: number, opts: ModeOpts): ModeOpts {
  if (size <= 96) return opts;
  return scaleRadii(scaleCounts(opts, Math.pow(size / 96, 0.78)), 0.62);
}

function drawEngineShell(
  ctx: CanvasRenderingContext2D,
  size: number,
  hue: Rgb,
  st: { dim: number; failed: boolean; stalled: boolean },
  lifecycle: OrbLifecycle,
  tt: number,
  transform?: { alpha: number; radialScale: number; swirlRad: number },
): void {
  if (lifecycle === "completed") return;
  if (transform && transform.alpha <= 0.005) return;
  const baseSize: OrbSize = size >= 96 ? 64 : size >= 40 ? 32 : 20;
  const preset = resolvePreset(LIFECYCLE_ENGINE_STATE[lifecycle], baseSize);
  const opts = engineOpts(size, preset.opts);
  const engineT = st.failed ? 0.35 : tt * preset.speed;
  const frame = MODE_FRAMES[preset.mode](size, engineT, opts);

  let painted: OrbFrame = frame;
  if (st.failed) {
    const settle = ease(clamp(tt / 1.4, 0, 1));
    const collapse = 1 - 0.035 * settle;
    const dots = frame.dots.map((d) => {
      const dx = d.x - size / 2;
      const dy = d.y - size / 2;
      return {
        ...d,
        x: size / 2 + dx * collapse,
        y: size / 2 + dy * collapse,
        a: (d.a ?? 1) * (0.52 + 0.48 * settle),
      };
    });
    painted = { ...frame, dots };
  }

  if (transform && (transform.radialScale !== 1 || transform.swirlRad !== 0)) {
    const cx = size / 2;
    const cy = size / 2;
    const cos = Math.cos(transform.swirlRad);
    const sin = Math.sin(transform.swirlRad);
    const dots = painted.dots.map((d) => {
      const dx = d.x - cx;
      const dy = d.y - cy;
      return {
        ...d,
        x: cx + (dx * cos - dy * sin) * transform.radialScale,
        y: cy + (dx * sin + dy * cos) * transform.radialScale,
      };
    });
    painted = { ...painted, dots };
  }

  const tint = { r: Math.round(hue[0]), g: Math.round(hue[1]), b: Math.round(hue[2]) };
  ctx.save();
  const lamp = st.failed ? failureFlicker(tt) : 1;
  const alphaMul = transform ? clamp(transform.alpha, 0, 1) : 1;
  ctx.globalAlpha = clamp(st.dim * (st.failed ? 0.72 * lamp : 1) * alphaMul, 0, 1);
  paintFrame(ctx, painted, true, tint);
  ctx.restore();
}

function drawTerminalShell(
  ctx: CanvasRenderingContext2D,
  size: number,
  hue: Rgb,
  dim: number,
): void {
  const baseSize: OrbSize = size >= 96 ? 64 : size >= 40 ? 32 : 20;
  const preset = resolvePreset("searching", baseSize);
  const opts = engineOpts(size, { ...preset.opts, dimBase: 1, scanMul: 0, rBoost: 0 });
  const frame = MODE_FRAMES.globe(size, 0.35, opts);
  ctx.save();
  ctx.globalAlpha = clamp(0.62 * dim, 0, 1);
  paintFrame(ctx, frame, true, {
    r: Math.round(hue[0]),
    g: Math.round(hue[1]),
    b: Math.round(hue[2]),
  });
  ctx.restore();
}

function drawStaticMark(
  ctx: CanvasRenderingContext2D,
  size: number,
  harness: OrbHarness,
  health: OrbHealth,
  dim: number,
  lamp = 1,
  paletteHue?: Rgb,
): void {
  const cx = size / 2;
  const cy = size / 2;
  // Codex's knot has thin, interlocking strokes. Give it a slightly larger
  // watermark footprint at cockpit sizes so the harness stays recognizable.
  const R = size * (harness === "codex" && size < 80 ? 0.362 : 0.342);

  const hue = paletteHue ?? shellHue(harness, health);

  // DSH keeps the shared particle language. A faint cobalt body haze sits
  // under the dots so the filled-area sampling reads as one whale silhouette
  // instead of a loose cloud, while the dots remain the visible mark.
  if (harness === "dsh") drawDshUnderlay(ctx, cx, cy, R, hue, dim, lamp);

  const mark = harnessMark(harness);
  if (!mark.length) return;
  const baseStep = size >= 300 ? 4 : size >= 150 ? 5 : size >= 80 ? 6 : size >= 44 ? 9 : 15;
  const density = harness === "agy" ? 0.35 : harness === "codex" ? 0.6 : harness === "dsh" ? 0.78 : 1;
  const step = Math.max(1, Math.round(baseStep * density));
  const normal = health === "normal";

  // The Codex knot is drawn from boundary samples. At cockpit sizes those
  // samples collapse into a barely visible ring, so lay a translucent fill of
  // the same glyph underneath: the silhouette still reads at 40px, while the
  // dotted shell remains the shared family language.
  if (harness === "codex" && size < 80) {
    const path = logoPath("openai");
    if (path) {
      const half = R * SHELL_R;
      ctx.save();
      ctx.translate(cx, cy);
      const s = (half * 2) / 24;
      ctx.scale(s, s);
      ctx.translate(-12, -12);
      ctx.fillStyle = mixWhite(hue, 0.24, 0.38 * dim * lamp);
      ctx.fill(path);
      ctx.fillStyle = mixWhite(hue, 0.48, 0.16 * dim * lamp);
      ctx.fill(path);
      ctx.lineWidth = 0.7;
      ctx.strokeStyle = mixWhite(hue, 0.42, 0.34 * dim * lamp);
      ctx.stroke(path);
      ctx.restore();
    }
  }

  if (harness === "claude") {
    for (const [deg, len, halfW] of CLAUDE_RAY_SPEC) {
      const a = deg * Math.PI / 180;
      const pts: { x: number; y: number }[] = [];
      for (const u of [0.2, 0.52, 0.84, 1]) {
        const r = u * len;
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r;
        const z = Math.sqrt(Math.max(0, 1 - r * r));
        const q = rot3(x * 0.93, y * 0.93, z * 0.93, 0.035, 0.025);
        const pp = persp(q.z);
        pts.push({ x: cx + q.x * R * pp, y: cy - q.y * R * pp });
      }
      const w = Math.max(0.55, halfW * R * 0.12);
      const start = pts[0];
      const end = pts[3];
      if (!start || !end) continue;
      ctx.save();
      ctx.lineCap = "round";
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = mixWhite(hue, 0.42, 0.3 * dim * lamp);
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
      ctx.stroke();
      ctx.restore();
    }
  }

  const dots: { x: number; y: number; z: number; r: number; a: number; w: number }[] = [];
  for (let i = 0; i < mark.length; i += step) {
    const p = mark[i];
    if (!p) continue;
    const q = rot3(p.x * SHELL_R, p.y * SHELL_R, p.z * SHELL_R, 0.035, 0.025);
    const depth = clamp((q.z + 1) / 2, 0, 1);
    const pp = persp(q.z);
    dots.push({
      x: cx + q.x * R * pp,
      y: cy - q.y * R * pp,
      z: q.z,
      r: Math.max(0.42, size * (0.0014 + 0.0016 * depth)
        * (harness === "agy" ? 1.28 : harness === "codex" ? (size < 80 ? 1.5 : 1.16) : harness === "dsh" ? (size < 80 ? 1.4 : 1.12) : 1)),
      a: (0.12 + 0.29 * depth) * dim * (normal ? 1 : 0.96) * (p.edgeGain ?? 1) * lamp,
      w: normal ? 0.24 + 0.3 * depth : 0.1,
    });
  }
  dots.sort((a, b) => a.z - b.z);
  const sprite = size >= 120 ? getDotSprite() : null;
  for (const d of dots) {
    if (d.a <= 0.008) continue;
    ctx.fillStyle = mixWhite(hue, d.w, clamp(d.a, 0, 1));
    ctx.beginPath();
    ctx.arc(d.x, d.y, d.r, 0, TAU);
    ctx.fill();
    if (sprite && d.z > 0.55 && d.a > 0.17) {
      const g = d.r * 3;
      ctx.globalAlpha = clamp(d.a * 0.24, 0, 0.12);
      ctx.drawImage(sprite, d.x - g, d.y - g, g * 2, g * 2);
      ctx.globalAlpha = 1;
    }
  }
}

interface MarkLayer {
  canvas: HTMLCanvasElement;
  bytes: number;
}

const markLayers = new Map<string, MarkLayer>();
const MARK_LAYER_BYTES = 32 * 1024 * 1024;
let markLayerBytes = 0;

function staticMarkLayer(
  harness: OrbHarness,
  lifecycle: OrbLifecycle,
  health: OrbHealth,
  dim: number,
  size: number,
  dpr: number,
  paletteHue?: Rgb,
): MarkLayer | null {
  if (typeof document === "undefined") return null;
  const ratio = clamp(dpr, 1, 3);
  const px = Math.max(1, Math.round(size));
  const devicePx = Math.max(1, Math.round(px * ratio));
  // Very large canvases are rare; cache them by device pixels, not CSS size,
  // so a retina hero is never backed by a blurry 1x layer but still stays in
  // the same memory budget as a 1x canvas of the same physical resolution.
  const key = `${harness}|${lifecycle}|${health}|${devicePx}|${paletteHue?.join(",") ?? ""}`;
  const cached = markLayers.get(key);
  if (cached) {
    markLayers.delete(key);
    markLayers.set(key, cached);
    return cached;
  }

  const canvas = document.createElement("canvas");
  canvas.width = devicePx;
  canvas.height = devicePx;
  const g = canvas.getContext("2d");
  if (!g) return null;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  drawStaticMark(g, size, harness, health, dim, 1, paletteHue);
  const layer = { canvas, bytes: devicePx * devicePx * 4 };
  if (layer.bytes > MARK_LAYER_BYTES) return layer;

  while (markLayerBytes + layer.bytes > MARK_LAYER_BYTES) {
    const oldest = markLayers.keys().next().value;
    if (typeof oldest !== "string") break;
    const evicted = markLayers.get(oldest);
    markLayers.delete(oldest);
    if (evicted) markLayerBytes -= evicted.bytes;
  }
  markLayers.set(key, layer);
  markLayerBytes += layer.bytes;
  return layer;
}

function drawMarkLayer(
  ctx: CanvasRenderingContext2D,
  size: number,
  harness: OrbHarness,
  lifecycle: OrbLifecycle,
  health: OrbHealth,
  dim: number,
  tt: number,
  dpr: number,
  paletteHue?: Rgb,
): void {
  const layer = staticMarkLayer(harness, lifecycle, health, dim, size, dpr, paletteHue);
  const lamp = health === "failed" ? failureFlicker(tt) : 1;
  if (!layer) {
    drawStaticMark(ctx, size, harness, health, dim, lamp, paletteHue);
    return;
  }
  ctx.save();
  if (lamp !== 1) ctx.globalAlpha = lamp;
  ctx.drawImage(layer.canvas, 0, 0, size, size);
  ctx.restore();
}

/* ------------------------------------------------------------------ *
 * Model core
 * ------------------------------------------------------------------ */

const logoCache = new Map<OrbModel, Path2D | null>();

function logoPath(model: OrbModel): Path2D | null {
  let path = logoCache.get(model);
  if (path === undefined) {
    path = typeof document === "undefined" ? null : new Path2D(LOGO_PATHS[model]);
    logoCache.set(model, path);
  }
  return path;
}

function drawModelLogo(
  ctx: CanvasRenderingContext2D,
  model: OrbModel,
  cx: number,
  cy: number,
  half: number,
  alpha: number,
  health: OrbHealth,
  paletteHue?: Rgb,
): void {
  if (half <= 2.4 || alpha <= 0.02) return;
  const path = logoPath(model);
  const lit = paletteHue ?? modelTint(model, health, 0);
  const deep = paletteHue ? mixRgb(paletteHue, [255, 255, 255], 0.24) : modelTint(model, health, 1);
  ctx.save();
  ctx.translate(cx, cy);
  if (path) {
    const s = (half * 2) / 24;
    ctx.scale(s, s);
    ctx.translate(-12, -12);
    const g = ctx.createLinearGradient(3, 2, 21, 22);
    g.addColorStop(0, mixWhite(lit, 0.3, alpha));
    g.addColorStop(0.58, mixWhite(deep, 0.14, alpha * 0.92));
    g.addColorStop(1, mixWhite(lit, 0.2, alpha * 0.78));
    ctx.fillStyle = g;
    ctx.fill(path);
  } else {
    const short = ORB_FAMILY_MODEL_COLORS[model].short;
    ctx.fillStyle = mixWhite(lit, 0.36, alpha);
    ctx.font = `650 ${Math.max(7, Math.round(half * 1.35))}px ui-monospace, Menlo, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(short, 0, half * 0.04);
  }
  ctx.restore();
}

function drawIgnitionPulseRing(
  ctx: CanvasRenderingContext2D,
  size: number,
  hue: Rgb,
  progress: number,
  alpha: number,
): void {
  if (alpha <= 0.005) return;
  const cx = size / 2;
  const cy = size / 2;
  const R = size * 0.47;
  const Rc = R * CORE_R;
  const radius = Rc * 0.96 + (R * 1.02 - Rc * 0.96) * easeOutCubic(progress);
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  const ringGrad = ctx.createRadialGradient(
    cx,
    cy,
    Math.max(0, radius - Math.max(2, size * 0.06)),
    cx,
    cy,
    radius + Math.max(2, size * 0.05),
  );
  ringGrad.addColorStop(0, mixWhite(hue, 0.35, 0));
  ringGrad.addColorStop(0.55, mixWhite(hue, 0.45, alpha));
  ringGrad.addColorStop(1, mixWhite(hue, 0.35, 0));
  ctx.strokeStyle = ringGrad;
  ctx.lineWidth = Math.max(1.2, size * 0.038 * (1 - progress * 0.55));
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, TAU);
  ctx.stroke();
  ctx.restore();
}

function drawDormantRimGlow(
  ctx: CanvasRenderingContext2D,
  size: number,
  alpha: number,
): void {
  if (alpha <= 0.005) return;
  const cx = size / 2;
  const cy = size / 2;
  const Rc = size * 0.47 * CORE_R;
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  const aura = ctx.createRadialGradient(cx, cy, Rc * 0.75, cx, cy, Rc * 1.95);
  aura.addColorStop(0, mixWhite(DORMANT_SILVER, 0.35, 0.14 * alpha));
  aura.addColorStop(0.45, mixWhite(DORMANT_SILVER, 0.2, 0.065 * alpha));
  aura.addColorStop(1, mixWhite(DORMANT_SILVER, 0.1, 0));
  ctx.fillStyle = aura;
  ctx.beginPath();
  ctx.arc(cx, cy, Rc * 1.95, 0, TAU);
  ctx.fill();

  ctx.strokeStyle = mixWhite(DORMANT_SILVER, 0.65, 0.32 * alpha);
  ctx.lineWidth = Math.max(0.9, size * 0.018);
  ctx.beginPath();
  ctx.arc(cx, cy, Rc * 1.12, 0, TAU);
  ctx.stroke();
  ctx.restore();
}

function drawCore(
  ctx: CanvasRenderingContext2D,
  size: number,
  model: OrbModel | "",
  lifecycle: OrbLifecycle,
  health: OrbHealth,
  t: number,
  paletteHue?: Rgb,
  options?: { coreScale?: number; staticPulse?: boolean; dormantMix?: number },
): void {
  if (size < 22) return;
  const cx = size / 2;
  const cy = size / 2;
  const V = visualOf(lifecycle, health);
  const st = V;
  const tt = V.clock(t);
  const pulse = options?.staticPulse
    ? 0.94
    : health === "failed"
      ? 0.82
      : 0.9 + 0.1 * Math.sin(tt * (lifecycle === "executing" ? 2.6 : 1.25));
  const hue =
    paletteHue ??
    (model
      ? coreHue(model, health)
      : health === "normal"
        ? UNKNOWN_MODEL_CORE
        : hexRgb(STATUS_COLOR[health]));
  const Rc = size * 0.47 * CORE_R * (options?.coreScale ?? 1);
  const coreLamp = health === "failed" ? failureFlicker(tt) : 1;

  ctx.save();

  ctx.globalCompositeOperation = "source-over";
  const veil = ctx.createRadialGradient(cx - Rc * 0.1, cy - Rc * 0.12, 0, cx, cy, Rc);
  veil.addColorStop(0, "rgba(8,10,14,.72)");
  veil.addColorStop(0.52, "rgba(5,7,11,.58)");
  veil.addColorStop(0.86, "rgba(4,5,9,.34)");
  veil.addColorStop(1, "rgba(6,7,11,0)");
  ctx.fillStyle = veil;
  ctx.beginPath();
  ctx.arc(cx, cy, Rc, 0, TAU);
  ctx.fill();

  ctx.globalCompositeOperation = "lighter";
  const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, Rc * 1.42);
  halo.addColorStop(0, mixWhite(hue, 0.04, 0.034 * st.core * pulse * coreLamp));
  halo.addColorStop(0.32, mixWhite(hue, 0.04, 0.019 * st.core * pulse * coreLamp));
  halo.addColorStop(0.7, mixWhite(hue, 0.04, 0.008 * st.core * coreLamp));
  halo.addColorStop(1, mixWhite(hue, 0.04, 0));
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, Rc * 1.42, 0, TAU);
  ctx.fill();

  const inner = ctx.createRadialGradient(cx - Rc * 0.18, cy - Rc * 0.2, 0, cx, cy, Rc);
  inner.addColorStop(0, "rgba(185,205,225,.11)");
  inner.addColorStop(0.44, "rgba(70,80,100,.055)");
  inner.addColorStop(0.82, "rgba(20,24,34,.02)");
  inner.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = inner;
  ctx.beginPath();
  ctx.arc(cx, cy, Rc, 0, TAU);
  ctx.fill();

  const rim = ctx.createRadialGradient(cx, cy, Rc * 0.76, cx, cy, Rc * 1.06);
  rim.addColorStop(0, mixWhite(hue, 0.18, 0));
  rim.addColorStop(0.68, mixWhite(hue, 0.18, 0.005 * st.core * coreLamp));
  rim.addColorStop(0.9, mixWhite(hue, 0.34, 0.03 * st.core * pulse * coreLamp));
  rim.addColorStop(1, mixWhite(hue, 0.34, 0));
  ctx.fillStyle = rim;
  ctx.beginPath();
  ctx.arc(cx, cy, Rc * 1.06, 0, TAU);
  ctx.fill();

  ctx.strokeStyle = mixWhite(hue, 0.58, 0.13 * st.core * coreLamp);
  ctx.lineWidth = Math.max(0.8, size * 0.0018);
  ctx.beginPath();
  ctx.arc(cx, cy, Rc * 1.005, 0, TAU);
  ctx.stroke();
  ctx.globalCompositeOperation = "source-over";

  const logoFade = clamp(1 - (options?.dormantMix ?? 0), 0, 1);
  if (size >= 36 && model) {
    const half = Rc * CORE_LOGO_SCALE[model] * (size >= 120 ? 1 : 0.94);
    drawModelLogo(ctx, model, cx, cy, half, 0.6 * st.core * pulse * coreLamp * logoFade, health, paletteHue);
  } else if (logoFade > 0.02) {
    ctx.fillStyle = mixWhite(hue, 0.38, 0.78 * st.core * logoFade);
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(1.2, Rc * 0.22), 0, TAU);
    ctx.fill();
  }

  if (size >= 72) {
    ctx.globalCompositeOperation = "lighter";
    const caustic = ctx.createLinearGradient(cx - Rc * 0.72, cy - Rc * 0.78, cx + Rc * 0.24, cy + Rc * 0.34);
    caustic.addColorStop(0, "rgba(255,255,255,0)");
    caustic.addColorStop(0.55, "rgba(255,255,255,.055)");
    caustic.addColorStop(1, "rgba(255,255,255,0)");
    ctx.strokeStyle = caustic;
    ctx.lineWidth = Math.max(0.8, size * 0.0022);
    ctx.beginPath();
    ctx.arc(cx, cy, Rc * 0.91, Math.PI * 1.02, Math.PI * 1.48);
    ctx.stroke();
  }

  ctx.globalCompositeOperation = "source-over";
  ctx.restore();
}

/** Draw one complete orb in CSS pixels. `dpr` is only used by the mark cache. */
export function drawOrbFamily(
  ctx: CanvasRenderingContext2D,
  size: number,
  spec: OrbFamilySpec,
  timeSeconds: number,
  dpr = 1,
): void {
  if (size <= 0) return;
  const V = visualOf(spec.lifecycle, spec.health);
  const tt = V.clock(timeSeconds);
  const isBrain =
    spec.isBrain !== undefined
      ? spec.isBrain
      : Boolean(spec.palette) || spec.orchestrationActive === false || Boolean(spec.transition);
  const orch = computeOrchestrationVisual(
    isBrain,
    spec.orchestrationActive ?? true,
    spec.transition ?? null,
  );
  const activeHue = spec.palette
    ? mixRgb(hexRgb(spec.palette.hue), hexRgb(spec.palette.accent), 0.42)
    : shellHue(spec.harness, spec.health);
  const activePaletteHue = spec.palette ? activeHue : undefined;
  const effectivePaletteHue =
    orch.dormantMix > 0
      ? mixRgb(activePaletteHue ?? activeHue, DORMANT_SILVER, orch.dormantMix)
      : activePaletteHue;

  ctx.clearRect(0, 0, size, size);
  drawAmbient(ctx, size, spec.harness, spec.health, effectivePaletteHue);

  if (orch.dustAlpha > 0.005) {
    if (spec.lifecycle === "completed") {
      ctx.save();
      ctx.globalAlpha = orch.dustAlpha;
      drawTerminalShell(ctx, size, activeHue, V.dim);
      ctx.restore();
    }
    if (orch.markAlpha > 0.005) {
      ctx.save();
      if (orch.markAlpha < 0.999) ctx.globalAlpha = orch.markAlpha;
      drawMarkLayer(
        ctx,
        size,
        spec.harness,
        spec.lifecycle,
        spec.health,
        V.dim,
        tt,
        dpr,
        activePaletteHue,
      );
      ctx.restore();
    }
    drawEngineShell(ctx, size, activeHue, V, spec.lifecycle, tt, {
      alpha: orch.dustAlpha,
      radialScale: orch.dustRadialScale,
      swirlRad: orch.dustSwirlRad,
    });
  }

  if (orch.ignitionRingAlpha > 0.005) {
    drawIgnitionPulseRing(
      ctx,
      size,
      activeHue,
      orch.ignitionRingProgress,
      orch.ignitionRingAlpha,
    );
  }
  if (orch.dormantRimAlpha > 0.005) {
    drawDormantRimGlow(ctx, size, orch.dormantRimAlpha);
  }

  drawCore(
    ctx,
    size,
    spec.model,
    spec.lifecycle,
    spec.health,
    timeSeconds,
    effectivePaletteHue,
    {
      coreScale: orch.coreScale,
      staticPulse: orch.dormantMix >= 0.99,
      dormantMix: orch.dormantMix,
    },
  );
}
