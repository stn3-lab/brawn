/** @jsxImportSource preact */
/**
 * Pure Preact Execution Graph (谱系): left SVG commit-graph / swimlane track,
 * right compact task rows with inline accordions rendered by `GitGraphPanel`.
 *
 * The SVG is redrawn from measured row tops/heights after every layout/toggle
 * change so expanded accordions stretch lane segments cleanly.
 */

import type { VNode } from "preact";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import {
  formatNativeLaunchTarget,
  getLanguage,
  onLanguageChange,
  t,
} from "../i18n";
import type {
  CockpitAdapter,
  CockpitAttempt,
  CockpitState,
} from "../cockpit/cockpitContract";
import {
  assignGraphLanes,
  branchColor,
  buildEdgePaths,
  graphRowCenterY,
  graphSvgHeight,
  graphSvgHeightWithMerges,
  graphTrackWidth,
  laneX,
  resolveGraphTarget,
  toggleAccordion,
  type GraphLaneAssignment,
  type GraphRowMetrics,
} from "../cockpit/gitGraph";
import {
  brainGraphStatus,
  formatTaskTimestamp,
  formatTaskTimestampTitle,
  GitGraphPanel,
  taskTimestamp,
} from "./GitGraphPanel";

export const CANCEL_ARM_TIMEOUT_MS = 5000;

export {
  brainGraphStatus,
  buildEdgePaths,
  formatNativeLaunchTarget,
  formatTaskTimestamp,
  formatTaskTimestampTitle,
  taskTimestamp,
};
export type { CockpitAttempt };

export interface GitGraphRevealRequest {
  nodeId: string;
  nonce: number;
}

export interface GitGraphViewProps {
  state: CockpitState | null;
  adapter?: CockpitAdapter;
  onNotify?: (message: string) => void;
  /** Increment to clear transient accordion/attempt/cancel state on session switch. */
  resetKey?: number;
  /** Request to open, highlight, and scroll a task row into view. */
  revealRequest?: GitGraphRevealRequest | null;
  /** Explicit node or job id + nonce to focus, highlight, and scroll into view. */
  focusNodeId?: string | null;
  focusNonce?: number;
}

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true
    );
  } catch {
    return false;
  }
}

export function GitGraphView({
  state,
  adapter,
  onNotify,
  resetKey = 0,
  revealRequest = null,
  focusNodeId = null,
  focusNonce = 0,
}: GitGraphViewProps): VNode {
  const rootRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const frameRef = useRef(0);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const prevResetKeyRef = useRef(resetKey);
  const lastRevealNonceRef = useRef<number | null>(null);
  const lastFocusNonceRef = useRef<number | null>(null);
  const prevErrorKeyRef = useRef("");

  const [openIds, setOpenIds] = useState<Set<string>>(() => new Set());
  const [filesOpenIds, setFilesOpenIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [selectedAttempts, setSelectedAttempts] = useState<Map<string, number>>(
    () => new Map(),
  );
  const [busyActions, setBusyActions] = useState<Set<string>>(() => new Set());
  const [armedCancelJobId, setArmedCancelJobId] = useState<string | null>(null);
  const [revealedNodeId, setRevealedNodeId] = useState<string | null>(null);
  const [errorCycleIndex, setErrorCycleIndex] = useState(-1);
  const [lang, setLang] = useState(() => getLanguage());

  const stateRef = useRef(state);
  stateRef.current = state;

  const assignment: GraphLaneAssignment | null = useMemo(
    () => (state ? assignGraphLanes(state.nodes, state.edges) : null),
    [state],
  );
  const assignmentRef = useRef(assignment);
  assignmentRef.current = assignment;

  const errorNodeIds = useMemo(() => {
    if (assignment) {
      return assignment.nodes
        .filter((entry) => entry.id !== "brain" && entry.alert)
        .map((entry) => entry.id);
    }
    return (state?.nodes ?? [])
      .filter((node) => node.id !== "brain" && node.attention?.active === true)
      .map((node) => node.id);
  }, [assignment, state]);
  const errorNodeIdsRef = useRef(errorNodeIds);
  errorNodeIdsRef.current = errorNodeIds;
  const errorKey = errorNodeIds.join("\u0000");

  // Reset cycle pointer when the set of active error nodes changes.
  if (prevErrorKeyRef.current !== errorKey) {
    prevErrorKeyRef.current = errorKey;
    if (errorCycleIndex !== -1) {
      setErrorCycleIndex(-1);
    }
  }

  // Reset transient row/attempt/cancel state when displayed session changes.
  useLayoutEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    if (revealTimerRef.current !== undefined) {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = undefined;
    }
    setOpenIds(new Set());
    setFilesOpenIds(new Set());
    setSelectedAttempts(new Map());
    setBusyActions(new Set());
    setArmedCancelJobId(null);
    setRevealedNodeId(null);
    setErrorCycleIndex(-1);
  }, [resetKey]);

  // Subscribe to live language switches and clean up timers/rAF on unmount.
  useLayoutEffect(() => {
    mountedRef.current = true;
    const unsubscribe = onLanguageChange(() => {
      if (mountedRef.current) setLang(getLanguage());
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
      if (revealTimerRef.current !== undefined) {
        clearTimeout(revealTimerRef.current);
        revealTimerRef.current = undefined;
      }
      if (frameRef.current !== 0) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = 0;
      }
    };
  }, []);

  // Auto-disarm 2-step cancel after 5s or on global Escape.
  useLayoutEffect(() => {
    if (!armedCancelJobId) return;
    const timer = setTimeout(() => {
      if (mountedRef.current) setArmedCancelJobId(null);
    }, CANCEL_ARM_TIMEOUT_MS);
    const doc =
      rootRef.current?.ownerDocument ??
      (typeof document !== "undefined" ? document : null);
    const onDocKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (mountedRef.current) setArmedCancelJobId(null);
    };
    doc?.addEventListener("keydown", onDocKeyDown);
    return () => {
      clearTimeout(timer);
      doc?.removeEventListener("keydown", onDocKeyDown);
    };
  }, [armedCancelJobId]);

  const draw = useCallback(() => {
    if (!mountedRef.current) return;
    const root = rootRef.current;
    const currentAssignment = assignmentRef.current;
    if (!root || !currentAssignment) return;
    const body = root.querySelector<HTMLElement>("[data-graph-body]");
    const svg = root.querySelector<SVGSVGElement>("[data-graph-svg]");
    const rowsHost = root.querySelector<HTMLElement>("[data-graph-rows]");
    if (!body || !svg || !rowsHost) return;

    const bodyTop = rowsHost.getBoundingClientRect().top;
    const metrics: GraphRowMetrics[] = [
      ...rowsHost.querySelectorAll<HTMLElement>("[data-graph-row]"),
    ].map((row) => {
      const rect = row.getBoundingClientRect();
      const head = row.querySelector<HTMLElement>("[data-graph-row-head]");
      const headRect = head?.getBoundingClientRect();
      return {
        id: row.dataset.graphRow ?? "",
        top: rect.top - bodyTop,
        height: rect.height,
        headerHeight:
          headRect && headRect.height > 0 ? headRect.height : undefined,
      };
    });

    const rowById = new Map(metrics.map((row) => [row.id, row]));
    const height = Math.max(
      1,
      rowsHost.scrollHeight || rowsHost.clientHeight,
      graphSvgHeight(metrics),
      graphSvgHeightWithMerges(metrics),
    );
    const trackWidth = graphTrackWidth(currentAssignment.laneCount);
    body.style.setProperty("--graph-track-width", `${trackWidth}px`);
    svg.setAttribute("width", String(trackWidth));
    svg.setAttribute("height", String(height));
    svg.setAttribute("viewBox", `0 0 ${trackWidth} ${height}`);

    const laneColor = (
      lane: number,
      colorIndex?: number,
      colorOverride?: string,
    ): string => {
      if (lane === 0) return "var(--gi-accent, #60a5fa)";
      if (colorOverride) return colorOverride;
      return branchColor(colorIndex ?? lane - 1);
    };

    const parts: string[] = buildEdgePaths(
      currentAssignment,
      metrics,
      laneColor,
    );

    for (const node of currentAssignment.nodes) {
      const row = rowById.get(node.id);
      if (!row) continue;
      const y = graphRowCenterY(row);
      const x = laneX(node.lane);
      const r =
        node.id === "brain"
          ? 5.5
          : node.alert
            ? 4.5
            : node.settled
              ? 3.4
              : 4;
      const classes = [
        "gi-lane-node",
        node.id === "brain" ? "is-brain" : "",
        node.active ? "is-active" : "",
        node.alert ? "is-alert" : "",
        node.settled ? "is-settled" : "",
        node.resolvedFailure ? "is-resolved-failure" : "",
      ]
        .filter(Boolean)
        .join(" ");
      parts.push(
        `<circle class="${classes}" cx="${x}" cy="${y.toFixed(1)}" r="${r}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></circle>`,
      );
      if (node.active) {
        parts.push(
          `<circle class="gi-lane-pulse" cx="${x}" cy="${y.toFixed(1)}" r="${r + 3.5}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></circle>`,
        );
      }
      if (node.alert) {
        parts.push(
          `<circle class="gi-lane-alert-ring" cx="${x}" cy="${y.toFixed(1)}" r="${r + 3}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></circle>`,
        );
      }
    }

    svg.innerHTML = parts.join("");
  }, []);

  const scheduleDraw = useCallback(() => {
    if (!mountedRef.current || frameRef.current !== 0) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = 0;
      draw();
    });
  }, [draw]);

  // Observe row host size changes so SVG lanes track responsive reflows.
  useLayoutEffect(() => {
    const rowsHost = rootRef.current?.querySelector<HTMLElement>(
      "[data-graph-rows]",
    );
    if (!rowsHost || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => scheduleDraw());
    observer.observe(rowsHost);
    return () => observer.disconnect();
  }, [scheduleDraw]);

  // Redraw SVG lanes whenever graph data or row expansion state changes.
  useLayoutEffect(() => {
    scheduleDraw();
  }, [
    assignment,
    openIds,
    filesOpenIds,
    selectedAttempts,
    armedCancelJobId,
    busyActions,
    revealedNodeId,
    lang,
    scheduleDraw,
  ]);

  const revealTask = useCallback(
    (id: string) => {
      if (!mountedRef.current) return;
      const resolved = resolveGraphTarget(stateRef.current?.nodes ?? [], id);
      const rowId = resolved?.rowId ?? id;
      const attemptIndex = resolved?.attemptIndex ?? null;

      setOpenIds((prev) => {
        if (prev.has(rowId)) return prev;
        const next = new Set(prev);
        next.add(rowId);
        return next;
      });
      if (attemptIndex !== null && attemptIndex >= 0) {
        setSelectedAttempts((prev) => {
          if (prev.get(rowId) === attemptIndex) return prev;
          const next = new Map(prev);
          next.set(rowId, attemptIndex);
          return next;
        });
      }
      const errIdx = errorNodeIdsRef.current.indexOf(rowId);
      if (errIdx >= 0) {
        setErrorCycleIndex(errIdx);
      }

      setRevealedNodeId(rowId);
      if (revealTimerRef.current !== undefined) {
        clearTimeout(revealTimerRef.current);
      }
      revealTimerRef.current = setTimeout(() => {
        revealTimerRef.current = undefined;
        if (mountedRef.current) {
          setRevealedNodeId((current) => (current === rowId ? null : current));
        }
      }, 1600);

      const rowsHost = rootRef.current?.querySelector<HTMLElement>(
        "[data-graph-rows]",
      );
      const row = rowsHost?.querySelector<HTMLElement>(
        `[data-graph-row="${CSS.escape(rowId)}"]`,
      );
      scheduleDraw();
      if (!row) return;
      const scrollBehavior: ScrollBehavior = prefersReducedMotion()
        ? "auto"
        : "smooth";
      if (typeof row.scrollIntoView === "function") {
        row.scrollIntoView({ behavior: scrollBehavior, block: "center" });
      }
    },
    [scheduleDraw],
  );

  // Trigger reveal when parent requests a specific task row (e.g. Star Map / banner click).
  useLayoutEffect(() => {
    if (!revealRequest) return;
    if (lastRevealNonceRef.current === revealRequest.nonce) return;
    lastRevealNonceRef.current = revealRequest.nonce;
    revealTask(revealRequest.nodeId);
  }, [revealRequest, revealTask]);

  // Support explicit `focusNodeId` + `focusNonce` prop signal as well.
  useLayoutEffect(() => {
    if (!focusNodeId || !focusNonce) return;
    if (lastFocusNonceRef.current === focusNonce) return;
    lastFocusNonceRef.current = focusNonce;
    revealTask(focusNodeId);
  }, [focusNodeId, focusNonce, revealTask]);

  const handleJumpToError = useCallback(() => {
    const errors = errorNodeIdsRef.current;
    if (errors.length === 0) return;
    const nextIndex = (errorCycleIndex + 1) % errors.length;
    setErrorCycleIndex(nextIndex);
    const targetId = errors[nextIndex];
    if (targetId) revealTask(targetId);
  }, [errorCycleIndex, revealTask]);

  const handleToggleRow = useCallback((id: string) => {
    setOpenIds((prev) => toggleAccordion(prev, id));
  }, []);

  const handleToggleFiles = useCallback((id: string) => {
    setFilesOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setOpenIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const handleSelectAttempt = useCallback((id: string, index: number) => {
    if (!Number.isFinite(index)) return;
    setSelectedAttempts((prev) => {
      const next = new Map(prev);
      next.set(id, index);
      return next;
    });
    setOpenIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const handleOpenFile = useCallback(
    async (rowId: string, filePath: string) => {
      const current = stateRef.current;
      const node = current?.nodes.find((candidate) => candidate.id === rowId);
      const cwd =
        node?.effectiveCwd ||
        node?.projectRoot ||
        current?.context.activeProjectRoot ||
        current?.projectRoot ||
        null;
      try {
        if (adapter?.openFile) await adapter.openFile(filePath, cwd);
        else if (adapter?.openFileDiff) await adapter.openFileDiff(filePath);
      } catch {
        /* host may not expose an auxiliary pane */
      }
    },
    [adapter],
  );

  const runBusyAction = useCallback(
    async (busyKey: string, work: () => Promise<void>) => {
      let alreadyBusy = false;
      setBusyActions((prev) => {
        if (prev.has(busyKey)) {
          alreadyBusy = true;
          return prev;
        }
        const next = new Set(prev);
        next.add(busyKey);
        return next;
      });
      if (alreadyBusy) return;
      try {
        await work();
      } finally {
        if (mountedRef.current) {
          setBusyActions((prev) => {
            if (!prev.has(busyKey)) return prev;
            const next = new Set(prev);
            next.delete(busyKey);
            return next;
          });
        }
      }
    },
    [],
  );

  const handleCancelTask = useCallback(
    async (jobId: string) => {
      const busyKey = `cancel:${jobId}`;
      if (busyActions.has(busyKey)) return;
      if (armedCancelJobId !== jobId) {
        setArmedCancelJobId(jobId);
        return;
      }
      setArmedCancelJobId(null);
      if (!adapter?.cancelJob) return;
      await runBusyAction(busyKey, async () => {
        try {
          await adapter.cancelJob!(jobId);
        } catch (error) {
          onNotify?.(
            t("main.actionFailed", {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      });
    },
    [armedCancelJobId, busyActions, adapter, onNotify, runBusyAction],
  );

  const handleOpenNative = useCallback(
    async (jobId: string, mode: "open" | "command") => {
      if (!adapter?.openTaskNative) return;
      await runBusyAction(`native:${jobId}`, async () => {
        try {
          await adapter.openTaskNative!(jobId, mode);
        } catch {
          onNotify?.(t("toast.nativeOpenFailed"));
        }
      });
    },
    [adapter, onNotify, runBusyAction],
  );

  const handleDismissAttention = useCallback(
    async (jobId: string) => {
      if (!adapter?.dismissAttention) return;
      await runBusyAction(`dismiss:${jobId}`, async () => {
        try {
          await adapter.dismissAttention!(jobId);
          onNotify?.(t("popover.attentionResolved"));
        } catch {
          /* button re-enables in finally */
        }
      });
    },
    [adapter, onNotify, runBusyAction],
  );

  const handleRootKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (armedCancelJobId) {
        event.preventDefault();
        setArmedCancelJobId(null);
        return;
      }
      if (openIds.size > 0) {
        setOpenIds(new Set());
      }
    },
    [armedCancelJobId, openIds.size],
  );

  return (
    <div
      ref={rootRef}
      class="gi-git-graph"
      onKeyDown={handleRootKeyDown}
    >
      <GitGraphPanel
        nodes={state?.nodes ?? []}
        assignment={assignment}
        brainState={state?.brain.state ?? "idle"}
        activeSubagents={state?.brain.active_subagents ?? 0}
        state={state}
        lang={lang}
        openIds={openIds}
        filesOpenIds={filesOpenIds}
        selectedAttempts={selectedAttempts}
        armedCancelJobId={armedCancelJobId}
        busyActions={busyActions}
        revealedNodeId={revealedNodeId}
        errorCount={errorNodeIds.length}
        errorCycleIndex={errorCycleIndex}
        onJumpToError={handleJumpToError}
        onToggleRow={handleToggleRow}
        onToggleFiles={handleToggleFiles}
        onSelectAttempt={handleSelectAttempt}
        onOpenFile={(id, filePath) => void handleOpenFile(id, filePath)}
        onRevealTask={revealTask}
        onCancelTask={(_rowId, jobId) => void handleCancelTask(jobId)}
        onOpenNative={(_rowId, jobId) => void handleOpenNative(jobId, "open")}
        onCopyCommand={(_rowId, jobId) =>
          void handleOpenNative(jobId, "command")
        }
        onDismissAttention={(_rowId, jobId) =>
          void handleDismissAttention(jobId)
        }
        onDisarmCancel={() => {
          if (armedCancelJobId) setArmedCancelJobId(null);
        }}
      />
    </div>
  );
}
