/** @jsxImportSource preact */
/**
 * Declarative Preact bridge for the 3D Canvas orb engine (`orbs.ts`) and
 * bottom-right Star Map model badge.
 *
 * Mounts each `<canvas>` once via `mountOrb` and pushes state/vendor/model/
 * orchestration updates in place via `updateOrb` in `useLayoutEffect` so
 * polling never tears down or recreates 2D canvas contexts.
 */

import type { VNode } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { starModelBadge } from "../../cockpit/miniTopo";
import type { BrainOrbState, OrbModel } from "../../orbFamily";
import { mountOrb, updateOrb, type OrbState, type OrbVendor } from "../../orbs";

export interface OrbCanvasProps {
  orbState: OrbState;
  vendor: OrbVendor;
  modelProvider?: string;
  size: number;
  orbKey?: string;
  isBrain?: boolean;
  brainState?: BrainOrbState;
  orchestrationActive?: boolean;
}

export function OrbCanvas({
  orbState,
  vendor,
  modelProvider,
  size,
  orbKey,
  isBrain = false,
  brainState,
  orchestrationActive,
}: OrbCanvasProps): VNode {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mountedRef = useRef(false);
  const initialUpdateRef = useRef({
    orbState,
    vendor,
    modelProvider,
    brainState,
    orchestrationActive,
  });

  // Mount and unmount strictly this single `<canvas>` element once so adding or
  // removing a node never scans, reinitializes, or tears down sibling orbs.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Prime dataset attributes BEFORE `mountOrb` so ThinkingOrbCanvas reads the
    // true initial state without firing a spurious boot/shutdown transition.
    updateOrb(canvas, initialUpdateRef.current);
    mountedRef.current = true;
    const unmount = mountOrb(canvas);
    return () => {
      mountedRef.current = false;
      unmount();
    };
  }, []);

  // Push subsequent state/vendor/model/orchestration changes in place.
  useLayoutEffect(() => {
    if (!mountedRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    updateOrb(canvas, {
      orbState,
      vendor,
      modelProvider,
      brainState,
      orchestrationActive,
    });
  }, [orbState, vendor, modelProvider, brainState, orchestrationActive]);

  if (isBrain) {
    return (
      <canvas
        ref={canvasRef}
        class="gi-star-brain-canvas"
        width={size}
        height={size}
        data-orb=""
        data-brain-orb=""
        data-orb-size={String(size)}
      />
    );
  }

  return (
    <span class="orb" style={`--orb-size:${size}px`} aria-hidden="true">
      <canvas
        ref={canvasRef}
        class="orb-canvas"
        data-orb=""
        data-orb-key={orbKey}
        data-orb-size={String(size)}
      />
    </span>
  );
}

export interface StarModelBadgeProps {
  provider: OrbModel | "";
  model: string;
}

export function StarModelBadgeView({
  provider,
  model,
}: StarModelBadgeProps): VNode {
  const view = starModelBadge(provider, model);
  const pathD = view.hidden ? "" : view.svg.match(/\bd="([^"]+)"/)?.[1] ?? "";
  return (
    <span
      class="gi-star-model"
      data-star-model=""
      hidden={view.hidden}
      title={view.title}
    >
      {!view.hidden && pathD ? (
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d={pathD} fill="currentColor" fill-rule="evenodd" />
        </svg>
      ) : null}
    </span>
  );
}
