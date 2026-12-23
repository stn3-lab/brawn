import { test } from "vitest";
import assert from "node:assert/strict";
import { h, render } from "preact";

import { installHappyDomGlobals } from "../../tests/helpers/happyDom";
import { OrbCanvas } from "./components/starmap/OrbCanvas";
import {
  BRAIN_BOOT_DURATION_SEC,
  BRAIN_SHUTDOWN_DURATION_SEC,
  computeOrchestrationVisual,
  drawOrbFamily,
} from "./orbFamily";
import { renderOrb, updateOrb } from "./orbs";

test("renderOrb serializes orchestrationActive and defaults to omitted for non-brain orbs", () => {
  const standby = renderOrb({
    state: "queued",
    vendor: "agy",
    brainState: "idle",
    orchestrationActive: false,
    key: "brain",
  });
  assert.match(standby, /data-orb-orchestration="standby"/);

  const active = renderOrb({
    state: "executing",
    vendor: "agy",
    brainState: "working",
    orchestrationActive: true,
    key: "brain",
  });
  assert.match(active, /data-orb-orchestration="active"/);

  const worker = renderOrb({ state: "executing", vendor: "dsh", key: "w1" });
  assert.doesNotMatch(worker, /data-orb-orchestration=/);
});

test("updateOrb toggles orchestrationActive in place on the same canvas", () => {
  const dataset: Record<string, string> = {
    orbState: "queued",
    orbVendor: "agy",
    orbBrainState: "idle",
    orbOrchestration: "standby",
  };
  const canvas = { dataset } as unknown as HTMLCanvasElement;

  updateOrb(canvas, { orchestrationActive: true });
  assert.equal(canvas.dataset.orbOrchestration, "active");
  assert.equal(canvas.dataset.orbVendor, "agy");

  updateOrb(canvas, { orchestrationActive: false });
  assert.equal(canvas.dataset.orbOrchestration, "standby");
});

test("computeOrchestrationVisual implements Standby, Boot-Up, Shut-Down, and reduced-motion curves", () => {
  assert.equal(BRAIN_BOOT_DURATION_SEC, 0.95);
  assert.equal(BRAIN_SHUTDOWN_DURATION_SEC, 0.55);

  // Non-brain orbs always stay active with full dust shell.
  const worker = computeOrchestrationVisual(false, false, null);
  assert.equal(worker.dustAlpha, 1);
  assert.equal(worker.dormantMix, 0);

  // Brain Orb Standby: no outer dust shell, cool-silver dormant core + subtle static rim glow.
  const standby = computeOrchestrationVisual(true, false, null);
  assert.equal(standby.dustAlpha, 0);
  assert.equal(standby.markAlpha, 0);
  assert.equal(standby.dormantMix, 1);
  assert.equal(standby.dormantRimAlpha, 1);

  // Boot-Up Phase 1 (0-20%): core inward charge (~0.94) + expanding ignition pulse ring, no dust yet.
  const bootCharge = computeOrchestrationVisual(true, true, { kind: "boot", progress: 0.1 });
  assert.ok(Math.abs(bootCharge.coreScale - 0.94) < 0.005);
  assert.ok(bootCharge.ignitionRingAlpha > 0.1);
  assert.equal(bootCharge.dustAlpha, 0);

  // Boot-Up Phase 2 (20-85%): dust blooms radially outward (0.2 -> 1.0) with tangential swirl.
  const bootStart = computeOrchestrationVisual(true, true, { kind: "boot", progress: 0.25 });
  const bootMid = computeOrchestrationVisual(true, true, { kind: "boot", progress: 0.55 });
  assert.ok(bootStart.dustRadialScale > 0.2 && bootStart.dustRadialScale < bootMid.dustRadialScale);
  assert.ok(bootMid.dustRadialScale < 1);
  assert.ok(bootStart.dustSwirlRad > bootMid.dustSwirlRad && bootMid.dustSwirlRad > 0);
  assert.ok(bootMid.dustAlpha > bootStart.dustAlpha);

  // Boot-Up Phase 3 (85-100%): locked into normal thinking-orbs orbit.
  const bootLock = computeOrchestrationVisual(true, true, { kind: "boot", progress: 0.9 });
  assert.equal(bootLock.dustRadialScale, 1);
  assert.equal(bootLock.dustSwirlRad, 0);
  assert.equal(bootLock.dustAlpha, 1);
  assert.equal(bootLock.coreScale, 1);

  // Shut-Down: dust contracts smoothly back into core and fades out.
  const shutMid = computeOrchestrationVisual(true, false, { kind: "shutdown", progress: 0.5 });
  const shutEnd = computeOrchestrationVisual(true, false, { kind: "shutdown", progress: 1 });
  assert.ok(shutMid.dustRadialScale < 1 && shutMid.dustRadialScale > 0.2);
  assert.ok(shutMid.dustAlpha > 0 && shutMid.dustAlpha < 1);
  assert.equal(shutEnd.dustAlpha, 0);
  assert.ok(Math.abs(shutEnd.dustRadialScale - 0.2) < 1e-6);
  assert.equal(shutEnd.dormantRimAlpha, 1);

  // Reduced motion: simple opacity crossfade with no radial burst, swirl, or core scale dip.
  const reduced = computeOrchestrationVisual(true, true, {
    kind: "boot",
    progress: 0.1,
    reducedMotion: true,
  });
  assert.equal(reduced.coreScale, 1);
  assert.equal(reduced.dustRadialScale, 1);
  assert.equal(reduced.dustSwirlRad, 0);
  assert.equal(reduced.ignitionRingAlpha, 0);
  assert.ok(reduced.dustAlpha > 0 && reduced.dustAlpha < 1);
});

test("drawOrbFamily fades the core model logo out in dormant Standby and renders it when Active", () => {
  const makeMockCtx = () => {
    const textCalls: string[] = [];
    const grad = { addColorStop: () => {} };
    const ctx = {
      clearRect: () => {},
      save: () => {},
      restore: () => {},
      translate: () => {},
      scale: () => {},
      beginPath: () => {},
      arc: () => {},
      fill: () => {},
      stroke: () => {},
      moveTo: () => {},
      lineTo: () => {},
      drawImage: () => {},
      createRadialGradient: () => grad,
      createLinearGradient: () => grad,
      fillText: (text: string) => {
        textCalls.push(text);
      },
      globalCompositeOperation: "source-over",
      globalAlpha: 1,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      font: "",
      textAlign: "center",
      textBaseline: "middle",
    } as unknown as CanvasRenderingContext2D;
    return { ctx, textCalls };
  };

  // In Node (no document/Path2D), drawModelLogo uses fillText with model short code.
  const dormant = makeMockCtx();
  drawOrbFamily(
    dormant.ctx,
    58,
    {
      harness: "agy",
      model: "google",
      lifecycle: "queued",
      health: "normal",
      orchestrationActive: false,
      transition: null,
    },
    0,
    1,
  );
  assert.deepEqual(dormant.textCalls, [], "dormant Standby must fade model logo to 0 opacity");

  const active = makeMockCtx();
  drawOrbFamily(
    active.ctx,
    58,
    {
      harness: "agy",
      model: "google",
      lifecycle: "queued",
      health: "normal",
      orchestrationActive: true,
      transition: null,
    },
    0,
    1,
  );
  assert.deepEqual(active.textCalls, ["G"], "active Brain Orb must render the model logo");
});

test("OrbCanvas mounts and unmounts strictly its own canvas without reinitializing or breaking siblings", () => {
  const dom = installHappyDomGlobals({ stubCanvas2d: true, noopRaf: true });
  const globals = globalThis as unknown as { Path2D?: unknown };
  const origPath2D = globals.Path2D;
  if (typeof globals.Path2D === "undefined") {
    globals.Path2D = class MockPath2D {
      constructor(public readonly d?: string) {}
    };
  }
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(host as unknown as Node);

  const canvasProto = dom.window.HTMLCanvasElement.prototype as unknown as {
    getContext: (type: string) => unknown;
  };
  const origGetContext = canvasProto.getContext;
  const contextCalls = new Map<string, number>();
  const clearCalls = new Map<string, number>();

  canvasProto.getContext = function (this: HTMLCanvasElement, type: string) {
    const key = this.dataset?.orbKey || (this.hasAttribute("data-brain-orb") ? "brain" : "unknown");
    contextCalls.set(key, (contextCalls.get(key) ?? 0) + 1);
    const ctx = origGetContext.call(this, type) as Record<string, unknown> | null;
    if (!ctx) return null;
    const origClear = ctx.clearRect as (...args: unknown[]) => void;
    ctx.clearRect = (...args: unknown[]) => {
      clearCalls.set(key, (clearCalls.get(key) ?? 0) + 1);
      origClear?.(...args);
    };
    ctx.fillText = () => undefined;
    return ctx;
  };

  try {
    // 1. Mount first sibling orb.
    render(
      h("div", { class: "orb-group" }, [
        h(OrbCanvas, {
          key: "a",
          orbKey: "orb-a",
          size: 42,
          orbState: "executing",
          vendor: "dsh",
          modelProvider: "deepseek",
        }),
      ]),
      host,
    );
    const canvasA = host.querySelector<HTMLCanvasElement>('canvas[data-orb-key="orb-a"]')!;
    assert.ok(canvasA);
    assert.equal(contextCalls.get("orb-a"), 1);

    // 2. Add a second sibling orb under the same parent: orb-a must NOT be reinitialized.
    render(
      h("div", { class: "orb-group" }, [
        h(OrbCanvas, {
          key: "a",
          orbKey: "orb-a",
          size: 42,
          orbState: "executing",
          vendor: "dsh",
          modelProvider: "deepseek",
        }),
        h(OrbCanvas, {
          key: "b",
          orbKey: "orb-b",
          size: 42,
          orbState: "thinking",
          vendor: "claude",
          modelProvider: "anthropic",
        }),
      ]),
      host,
    );
    assert.equal(host.querySelector('canvas[data-orb-key="orb-a"]'), canvasA);
    assert.equal(contextCalls.get("orb-a"), 1, "adding sibling orb-b must not reinitialize orb-a");
    assert.equal(contextCalls.get("orb-b"), 1);

    // 3. Remove orb-b: orb-a stays mounted and continues repainting on updateOrb.
    render(
      h("div", { class: "orb-group" }, [
        h(OrbCanvas, {
          key: "a",
          orbKey: "orb-a",
          size: 42,
          orbState: "executing",
          vendor: "dsh",
          modelProvider: "deepseek",
        }),
      ]),
      host,
    );
    assert.equal(host.querySelector('canvas[data-orb-key="orb-b"]'), null);
    assert.equal(host.querySelector('canvas[data-orb-key="orb-a"]'), canvasA);
    const drawsBefore = clearCalls.get("orb-a") ?? 0;
    render(
      h("div", { class: "orb-group" }, [
        h(OrbCanvas, {
          key: "a",
          orbKey: "orb-a",
          size: 42,
          orbState: "completed",
          vendor: "dsh",
          modelProvider: "deepseek",
        }),
      ]),
      host,
    );
    assert.equal(canvasA.dataset.orbState, "completed");
    assert.ok(
      (clearCalls.get("orb-a") ?? 0) > drawsBefore,
      "removing sibling orb-b must not break orb-a redraws",
    );
    assert.equal(contextCalls.get("orb-a"), 1);
  } finally {
    render(null, host);
    if (origPath2D === undefined) delete globals.Path2D;
    else globals.Path2D = origPath2D;
    dom.restore();
  }
});
