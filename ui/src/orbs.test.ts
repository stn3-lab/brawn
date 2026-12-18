import { test } from "vitest";
import assert from "node:assert/strict";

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
