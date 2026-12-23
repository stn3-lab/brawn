/**
 * Shared `happy-dom` test harness.
 *
 * Each helper creates an isolated `happy-dom` `Window` / `Document` with its
 * own element constructors so tests never share mutable prototypes or leak
 * globals across cases.
 */

import { Window } from "happy-dom";

import { h, render, type ComponentChild } from "../../ui/src/components/CockpitView";
import { DualBarScorecard } from "../../ui/src/components/DualBarScorecard";
import { SettingsPanel } from "../../ui/src/components/settings/SettingsPanel";
import type { EnvironmentCardState } from "../../ui/src/components/settings/shared";
import { PendingCapsule } from "../../ui/src/components/starmap/PendingCapsule";

export { h, render };
import { getUiBuildInfo } from "../../ui/src/cockpit/buildInfo";
import type {
  CockpitBuildInfo,
  CockpitPendingCompletion,
  CockpitState,
} from "../../ui/src/cockpit/cockpitContract";
import type { CockpitSessionComparison } from "../../ui/src/cockpit/scorecardMath";

export interface HappyDomLayoutBox {
  width: number;
  height: number;
  top?: number;
  left?: number;
  clientHeight?: number;
  scrollHeight?: number;
}

export interface HappyDomOptions {
  url?: string;
  width?: number;
  height?: number;
  /** Optional synthetic layout metrics for headless geometry tests. */
  layoutBox?: HappyDomLayoutBox;
  /** Install a minimal no-op 2D canvas context stub instead of returning null. */
  stubCanvas2d?: boolean;
  /** When true, requestAnimationFrame is a no-op (avoids extra fake timers). */
  noopRaf?: boolean;
}

export interface HappyDomEnv {
  window: Window;
  document: Document;
  host: HTMLElement;
  cleanup: () => Promise<void>;
}

export interface InstalledHappyDom {
  window: Window;
  document: Document;
  restore: () => void;
}

function createNoopCanvas2DContext(): Record<string, unknown> {
  const noop = (): void => undefined;
  const gradient = { addColorStop: noop };
  return {
    save: noop,
    restore: noop,
    scale: noop,
    rotate: noop,
    translate: noop,
    transform: noop,
    setTransform: noop,
    resetTransform: noop,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    ellipse: noop,
    rect: noop,
    fill: noop,
    stroke: noop,
    clip: noop,
    drawImage: noop,
    createLinearGradient: () => gradient,
    createRadialGradient: () => gradient,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(Math.max(0, w * h * 4)),
    }),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
  };
}

function configureWindow(win: Window, options: HappyDomOptions): void {
  const canvasProto = win.HTMLCanvasElement?.prototype as unknown as {
    getContext?: (type: string) => unknown;
  } | undefined;
  if (canvasProto) {
    canvasProto.getContext = options.stubCanvas2d
      ? (type: string) => (type === "2d" ? createNoopCanvas2DContext() : null)
      : () => null;
  }

  const box = options.layoutBox;
  if (box) {
    const top = box.top ?? 0;
    const left = box.left ?? 0;
    const width = box.width;
    const height = box.height;
    const clientHeight = box.clientHeight ?? height;
    const scrollHeight = box.scrollHeight ?? height;
    const elProto = win.HTMLElement.prototype as unknown as Record<string, unknown>;
    elProto.getBoundingClientRect = () => ({
      top,
      left,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({ top, left, right: left + width, bottom: top + height, width, height }),
    });
    elProto.scrollIntoView = () => undefined;
    Object.defineProperty(elProto, "clientWidth", { configurable: true, get: () => width });
    Object.defineProperty(elProto, "clientHeight", { configurable: true, get: () => clientHeight });
    Object.defineProperty(elProto, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(elProto, "offsetWidth", { configurable: true, get: () => width });
    Object.defineProperty(elProto, "offsetHeight", { configurable: true, get: () => height });
  }
}

/** Create an isolated `happy-dom` window, document, and mounted host `<div>`. */
export function createHappyDom(options: HappyDomOptions = {}): HappyDomEnv {
  const win = new Window({
    url: options.url ?? "http://127.0.0.1:7777/",
    width: options.width ?? 440,
    height: options.height ?? 720,
  });
  configureWindow(win, options);
  const document = win.document as unknown as Document;
  const host = document.createElement("div");
  document.body.appendChild(host);
  return {
    window: win,
    document,
    host,
    cleanup: () => win.happyDOM.close(),
  };
}

/**
 * Install an isolated `happy-dom` `Window` onto `globalThis` for tests that
 * exercise code reading global `window`/`document`/`HTMLElement`. Always call
 * `restore()` in a `finally` block.
 */
export function installHappyDomGlobals(options: HappyDomOptions = {}): InstalledHappyDom {
  const win = new Window({
    url: options.url ?? "http://127.0.0.1:7777/",
    width: options.width ?? 440,
    height: options.height ?? 720,
  });
  configureWindow(win, options);

  const pendingRafs = new Set<ReturnType<typeof setTimeout>>();
  const raf = options.noopRaf
    ? (): number => 1
    : (cb: FrameRequestCallback): number => {
        const id = globalThis.setTimeout(() => {
          pendingRafs.delete(id);
          cb(Date.now());
        }, 0);
        pendingRafs.add(id);
        return id as unknown as number;
      };
  const caf = options.noopRaf
    ? (): void => undefined
    : (id: number): void => {
        pendingRafs.delete(id as unknown as ReturnType<typeof setTimeout>);
        globalThis.clearTimeout(id);
      };
  const winAny = win as unknown as Record<string, unknown>;
  // Delegate window timers to globalThis dynamically so vi.useFakeTimers() controls both.
  winAny.setTimeout = (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args);
  winAny.clearTimeout = (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args);
  winAny.setInterval = (...args: Parameters<typeof setInterval>) => globalThis.setInterval(...args);
  winAny.clearInterval = (...args: Parameters<typeof clearInterval>) => globalThis.clearInterval(...args);
  winAny.requestAnimationFrame = raf;
  winAny.cancelAnimationFrame = caf;

  const globals = globalThis as unknown as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "Element",
    "Node",
    "SVGElement",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "CustomEvent",
    "CSS",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const;

  const original = new Map<string, unknown>();
  for (const key of keys) {
    original.set(key, globals[key]);
  }

  globals.window = win;
  globals.document = win.document;
  globals.HTMLElement = win.HTMLElement;
  globals.HTMLInputElement = win.HTMLInputElement;
  globals.HTMLButtonElement = win.HTMLButtonElement;
  globals.Element = win.Element;
  globals.Node = win.Node;
  globals.SVGElement = win.SVGElement;
  globals.Event = win.Event;
  globals.MouseEvent = win.MouseEvent;
  globals.KeyboardEvent = win.KeyboardEvent;
  globals.CustomEvent = win.CustomEvent;
  globals.CSS = winAny.CSS ?? { escape: (value: string) => value };
  globals.requestAnimationFrame = raf;
  globals.cancelAnimationFrame = caf;

  return {
    window: win,
    document: win.document as unknown as Document,
    restore: () => {
      for (const id of pendingRafs) globalThis.clearTimeout(id);
      pendingRafs.clear();
      for (const [key, value] of original) {
        if (value === undefined) delete globals[key];
        else globals[key] = value;
      }
      void win.happyDOM.close();
    },
  };
}

/** Mount the app-root shape: `<div ...attrs><div id="settings-host"></div></div>`. */
export function createAppRoot(
  document: Document,
  attrs: Record<string, string>,
): { root: HTMLElement; host: HTMLElement } {
  const root = document.createElement("div");
  for (const [name, value] of Object.entries(attrs)) {
    root.setAttribute(name, value);
  }
  const host = document.createElement("div");
  host.setAttribute("id", "settings-host");
  root.appendChild(host);
  document.body.appendChild(root);
  return { root, host };
}

/** Mount a Preact VNode into a live DOM container and return an unmount hook. */
export function mountPreact(
  vnode: ComponentChild,
  container: HTMLElement,
): () => void {
  render(vnode, container);
  return () => render(null, container);
}

/** Render a Preact VNode into an isolated `happy-dom` container and return its HTML. */
export function renderVNodeHtml(vnode: ComponentChild): string {
  const win = new Window();
  const el = win.document.createElement("div");
  win.document.body.appendChild(el);
  const container = el as unknown as HTMLElement;
  render(vnode, container);
  try {
    return container.innerHTML;
  } finally {
    render(null, container);
    void win.happyDOM.close();
  }
}

/** Render `PendingCapsule` through live Preact + `happy-dom` and return its HTML string. */
export function renderPendingCapsuleHtml(
  items: readonly CockpitPendingCompletion[],
  options: {
    expanded?: boolean;
    busy?: ReadonlySet<string>;
    now?: number;
    countdownPlaceholder?: boolean;
  } = {},
): string {
  if (items.length === 0) return "";
  return renderVNodeHtml(
    h(PendingCapsule, {
      items,
      expanded: options.expanded,
      busy: options.busy,
      now: options.now,
      countdownPlaceholder: options.countdownPlaceholder,
    }),
  );
}

/** Render `SettingsPanel` through live Preact + `happy-dom` and return its HTML string. */
export function renderSettingsHtml(
  state: CockpitState | null,
  errorMessage = "",
  uiBuildInfo: CockpitBuildInfo | null = getUiBuildInfo(),
  environment: EnvironmentCardState = {},
  advancedOpen = false,
): string {
  return renderVNodeHtml(
    h(SettingsPanel, {
      state,
      errorMessage,
      uiBuildInfo,
      environment,
      advancedOpen,
    }),
  );
}

/** Render `DualBarScorecard` through live Preact + `happy-dom` and return its HTML string. */
export function renderScorecardHtml(comparison: CockpitSessionComparison): string {
  return renderVNodeHtml(h(DualBarScorecard, { comparison }));
}

/** Let queued async event handlers settle. */
export async function flush(turns = 6): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
