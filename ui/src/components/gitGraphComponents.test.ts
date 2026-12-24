import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { h, render } from "preact";

import { setLanguage } from "../i18n";
import {
  emptyState,
  type CockpitAdapter,
  type CockpitNode,
  type CockpitRecentSession,
} from "../cockpit/cockpitContract";
import { assignGraphLanes } from "../cockpit/gitGraph";
import {
  CANCEL_ARM_TIMEOUT_MS,
  GitGraphView,
} from "./GitGraphView";
import { CockpitView } from "./CockpitView";
import {
  CockpitShell,
  GraphSectionHeader,
  SessionSwitcher,
  SessionSwitcherMenu,
  UnboundSessionPicker,
} from "./CockpitChrome";
import { GitGraphPanel } from "./GitGraphPanel";
import {
  createHappyDom,
  flush,
  installHappyDomGlobals,
  mountPreact as mountComponent,
} from "../../../tests/helpers/happyDom";

function makeNode(
  id: string,
  overrides: Partial<CockpitNode> = {},
): CockpitNode {
  return {
    id,
    title: id,
    subtitle: "DSH",
    vendor: "dsh",
    provider: "deepseek",
    model: "deepseek-reasoner",
    orbState: "completed",
    tone: "pass",
    pill: "done",
    col: 1,
    row: 0,
    jobId: id,
    status: "completed",
    diffStat: "+5 -1",
    elapsedSec: 42,
    tokens: 1200,
    cacheHit: 50,
    attemptCount: 1,
    attempts: [],
    activity: "Finished",
    note: "",
    review: null,
    files: [{ path: "src/app.ts", additions: 5, deletions: 1, outside: false }],
    logTail: [],
    summary: "Implemented change cleanly",
    effectiveCwd: "/workspace/brawn/worktree-1",
    projectRoot: "/workspace/brawn",
    attention: {
      active: false,
      code: "",
      sourceJobId: "",
      resolved: false,
      resolvedBy: "",
      resolvedByJobId: "",
      resolvedAt: 0,
    },
    dependsOn: [],
    createdAt: 1_700_000_000,
    startedAt: 1_700_000_000,
    finishedAt: 1_700_000_042,
    endedAt: 1_700_000_042,
    batchId: "batch-1",
    sessionId: "dsh-sess-1",
    failure_code: null,
    failure_duration_sec: null,
    failure_touched_files: false,
    failure_detail: null,
    ...overrides,
  };
}

function makeBrainNode(): CockpitNode {
  return makeNode("brain", {
    title: "AGY",
    subtitle: "AGY",
    vendor: "agy",
    provider: "google",
    model: "",
    jobId: "",
    status: "idle",
    tone: "queued",
    orbState: "queued",
    files: [],
    sessionId: undefined,
    createdAt: 1_699_999_900,
    startedAt: 1_699_999_900,
    finishedAt: 1_699_999_900,
    endedAt: 1_699_999_900,
  });
}

afterEach(() => {
  vi.useRealTimers();
  setLanguage("auto");
});

test("GitGraphPanel mounts live, escapes untrusted text, preserves SVG host across updates, and dispatches interactions", async () => {
  const { window, host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const xssTitle = `<img src=x onerror="window.__xss=1"> Fix parser`;
    const xssPath = `src/<script>alert(1)</script>.ts`;
    const xssDetail = `<b>AssertionError</b>: <svg onload=alert(2)>`;

    const failedNode = makeNode("job-fail", {
      title: xssTitle,
      status: "failed",
      tone: "fail",
      orbState: "failed",
      failure_code: "failed",
      failure_detail: xssDetail,
      failure_touched_files: true,
      files: [{ path: xssPath, additions: 12, deletions: 3, outside: false }],
      attemptCount: 2,
      attempts: [
        {
          jobId: "job-fail-1",
          attemptIndex: 0,
          status: "failed",
          tone: "fail",
          pill: "failed",
          orbState: "failed",
          vendor: "dsh",
          provider: "deepseek",
          model: "deepseek-reasoner",
          elapsedSec: 30,
          startedAt: 1_700_000_000,
          finishedAt: 1_700_000_030,
          activity: "Try 1",
          review: null,
          files: [{ path: xssPath, additions: 12, deletions: 3, outside: false }],
          logTail: [],
          tokens: 600,
          cacheHit: null,
          diffStat: "+12 -3",
          summary: "First try failed",
          sessionId: "sess-1",
          failure_code: "failed",
          failure_duration_sec: 30,
          failure_detail: xssDetail,
          failure_touched_files: true,
        },
        {
          jobId: "job-fail-2",
          attemptIndex: 1,
          status: "failed",
          tone: "fail",
          pill: "failed",
          orbState: "failed",
          vendor: "dsh",
          provider: "deepseek",
          model: "deepseek-reasoner",
          elapsedSec: 45,
          startedAt: 1_700_000_030,
          finishedAt: 1_700_000_045,
          activity: "Try 2",
          review: null,
          files: [{ path: xssPath, additions: 12, deletions: 3, outside: false }],
          logTail: [],
          tokens: 900,
          cacheHit: null,
          diffStat: "+12 -3",
          summary: "Second try failed",
          sessionId: "sess-2",
          failure_code: "failed",
          failure_duration_sec: 45,
          failure_detail: xssDetail,
          failure_touched_files: true,
        },
      ],
      attention: {
        active: true,
        code: "failed",
        sourceJobId: "job-fail",
        resolved: false,
        resolvedBy: "",
        resolvedByJobId: "",
        resolvedAt: 0,
      },
    });
    const resolvedNode = makeNode("job-resolved", {
      title: "Superseded task",
      status: "failed",
      tone: "fail",
      attention: {
        active: false,
        code: "failed",
        sourceJobId: "job-resolved",
        resolved: true,
        resolvedBy: "superseded",
        resolvedByJobId: "job-fail",
        resolvedAt: 1_700_000_050,
      },
    });
    const nodes = [makeBrainNode(), failedNode, resolvedNode];
    const assignment = assignGraphLanes(nodes, [
      { from: "brain", to: "job-fail", tone: "fail" },
      { from: "brain", to: "job-resolved", tone: "pass" },
    ]);

    const events: string[] = [];
    const renderPanel = (openIds: ReadonlySet<string>, filesOpenIds: ReadonlySet<string>) =>
      mountComponent(
        h(GitGraphPanel, {
          nodes,
          assignment,
          brainState: "idle",
          activeSubagents: 0,
          lang: "en",
          nowSec: 1_700_000_100,
          openIds,
          filesOpenIds,
          selectedAttempts: new Map([["job-fail", 1]]),
          armedCancelJobId: null,
          busyActions: new Set<string>(),
          onToggleRow: (id) => events.push(`toggle:${id}`),
          onToggleFiles: (id) => events.push(`files:${id}`),
          onSelectAttempt: (id, index) => events.push(`attempt:${id}:${index}`),
          onOpenFile: (id, path) => events.push(`openFile:${id}:${path}`),
          onRevealTask: (id) => events.push(`reveal:${id}`),
          onOpenNative: (_id, jobId) => events.push(`native:${jobId}`),
          onCopyCommand: (_id, jobId) => events.push(`copy:${jobId}`),
          onDismissAttention: (_id, jobId) => events.push(`dismiss:${jobId}`),
        }),
        host,
      );

    const unmount = renderPanel(new Set(["job-fail", "job-resolved"]), new Set(["job-fail"]));

    const bodyEl = host.querySelector<HTMLElement>("[data-graph-body]")!;
    const svgEl = host.querySelector<SVGSVGElement>("[data-graph-svg]")!;
    const rowsEl = host.querySelector<HTMLElement>("[data-graph-rows]")!;
    const failRowEl = host.querySelector<HTMLElement>('[data-graph-row="job-fail"]')!;
    assert.ok(bodyEl && svgEl && rowsEl && failRowEl);

    // No raw HTML injection for untrusted title, file path, or failure detail.
    assert.equal(host.querySelector("img"), null);
    assert.equal(host.querySelector("script"), null);
    assert.equal(host.querySelector(".gi-failure-detail b"), null);
    assert.equal(
      failRowEl.querySelector(".gi-graph-title")?.textContent,
      xssTitle,
    );
    assert.equal(
      failRowEl.querySelector(".gi-graph-fpath")?.textContent,
      xssPath,
    );
    assert.equal(
      failRowEl.querySelector(".gi-failure-detail")?.textContent,
      xssDetail,
    );

    // Simulate imperative SVG geometry painted by GitGraphView.draw(), then re-render:
    // Preact reconciles in place and leaves SVG geometry + DOM identities intact.
    svgEl.setAttribute("viewBox", "0 0 44 180");
    svgEl.innerHTML = `<line class="gi-lane-line is-trunk" x1="18" y1="0" x2="18" y2="180"></line>`;
    renderPanel(new Set(["job-fail", "job-resolved"]), new Set(["job-fail"]));
    assert.equal(host.querySelector("[data-graph-body]"), bodyEl);
    assert.equal(host.querySelector("[data-graph-svg]"), svgEl);
    assert.equal(host.querySelector("[data-graph-rows]"), rowsEl);
    assert.equal(host.querySelector('[data-graph-row="job-fail"]'), failRowEl);
    assert.equal(svgEl.getAttribute("viewBox"), "0 0 44 180");
    assert.equal(svgEl.querySelectorAll("line.gi-lane-line").length, 1);

    // Real click interactions dispatch the right callbacks.
    const click = (selector: string) => {
      const el = host.querySelector<HTMLElement>(selector);
      assert.ok(el, `missing ${selector}`);
      el.dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    };
    click('[data-graph-toggle="job-fail"]');
    click('[data-graph-files-toggle="job-fail"]');
    click('[data-graph-file]');
    click('[data-graph-attempt="0"]');
    click('[data-graph-open-native="job-fail-2"]');
    click('[data-graph-copy-command="job-fail-2"]');
    click('[data-graph-dismiss="job-fail-2"]');
    click('[data-graph-reveal="job-fail"]');

    assert.deepEqual(events, [
      "toggle:job-fail",
      "files:job-fail",
      `openFile:job-fail:${xssPath}`,
      "attempt:job-fail:0",
      "native:job-fail-2",
      "copy:job-fail-2",
      "dismiss:job-fail-2",
      "reveal:job-fail",
    ]);

    unmount();
    assert.equal(host.childNodes.length, 0);
  } finally {
    await cleanup();
  }
});

test("GitGraphView opens changed files with effectiveCwd and auto-disarms cancel after 5s timeout", async () => {
  vi.useFakeTimers();
  const dom = installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: { width: 440, height: 46 },
    noopRaf: true,
  });
  setLanguage("en");
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const openedFiles: Array<[string, string | null | undefined]> = [];
    const cancelled: string[] = [];

    const adapter = {
      fetchState: async () => emptyState(),
      openFile: async (filePath: string, cwd?: string | null) => {
        openedFiles.push([filePath, cwd]);
      },
      cancelJob: async (jobId: string) => {
        cancelled.push(jobId);
      },
    } as unknown as CockpitAdapter;

    const runNode = makeNode("run-1", {
      status: "running",
      tone: "run",
      orbState: "executing",
      files: [{ path: "ui/src/components/GitGraphPanel.tsx", additions: 20, deletions: 4, outside: false }],
      effectiveCwd: "/workspace/brawn/wt-graph",
    });
    const state = {
      ...emptyState(),
      nodes: [makeBrainNode(), runNode],
      edges: [{ from: "brain", to: "run-1", tone: "run" as const }],
    };
    render(h(GitGraphView, { state, adapter }), root);

    // Expand row and file list, then click changed file button.
    root.querySelector<HTMLElement>('[data-graph-toggle="run-1"]')!.click();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
      root.querySelector<HTMLElement>('[data-graph-row="run-1"] [data-graph-accordion]')?.hidden,
      false,
    );
    root.querySelector<HTMLElement>('[data-graph-files-toggle="run-1"]')!.click();
    await Promise.resolve();
    await Promise.resolve();
    root.querySelector<HTMLElement>('[data-graph-file="ui/src/components/GitGraphPanel.tsx"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(openedFiles, [
      ["ui/src/components/GitGraphPanel.tsx", "/workspace/brawn/wt-graph"],
    ]);

    // First click arms cancel; waiting 5s auto-disarms without invoking cancelJob.
    const cancelBtn = root.querySelector<HTMLElement>('[data-graph-cancel="run-1"]')!;
    cancelBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
      root.querySelector<HTMLElement>('[data-graph-cancel="run-1"]')?.classList.contains("is-armed"),
      true,
    );
    assert.equal(cancelled.length, 0);

    await vi.advanceTimersByTimeAsync(CANCEL_ARM_TIMEOUT_MS + 10);
    assert.equal(
      root.querySelector<HTMLElement>('[data-graph-cancel="run-1"]')?.classList.contains("is-armed"),
      false,
    );
    assert.equal(cancelled.length, 0);

    // revealRequest marks row open + is-revealed and clears after 1600ms.
    render(
      h(GitGraphView, {
        state,
        adapter,
        revealRequest: { nodeId: "run-1", nonce: 1 },
      }),
      root,
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
      root.querySelector<HTMLElement>('[data-graph-row="run-1"]')?.classList.contains("is-revealed"),
      true,
    );
    await vi.advanceTimersByTimeAsync(1650);
    assert.equal(
      root.querySelector<HTMLElement>('[data-graph-row="run-1"]')?.classList.contains("is-revealed"),
      false,
    );

    render(null, root);
    assert.equal(root.childNodes.length, 0);
  } finally {
    dom.restore();
  }
});

test("CockpitChrome components mount live, escape untrusted session titles, and reconcile in place", async () => {
  const { window, host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const sessions: CockpitRecentSession[] = [
      {
        conversationId: "conv-1",
        title: `<script>alert("x")</script> Main session`,
        projectRoot: "/workspace/brawn",
        projectName: "brawn",
        jobCount: 3,
        runningCount: 1,
        attentionCount: 0,
        active: true,
        updatedAt: 1_700_000_000,
      },
      {
        conversationId: "conv-2",
        title: "Other repo alerts",
        projectRoot: "/workspace/other-repo",
        projectName: "other-repo",
        jobCount: 1,
        runningCount: 0,
        attentionCount: 2,
        active: false,
        updatedAt: 1_700_000_010,
      },
    ];

    const picked: Array<[string, string | null]> = [];
    const unmountPicker = mountComponent(
      h(UnboundSessionPicker, {
        recentSessions: sessions,
        currentProjectRoot: "/workspace/brawn",
        onSelectSession: (id, root) => picked.push([id, root]),
      }),
      host,
    );
    assert.equal(host.querySelector("script"), null);
    assert.ok(host.querySelector("[data-unbound-card]"));
    assert.equal(host.querySelectorAll("[data-unbound-session]").length, 2);
    assert.equal(
      host.querySelector('[data-unbound-session="conv-2"] .gi-unbound-session-project')?.textContent,
      "other-repo",
    );
    host
      .querySelector<HTMLElement>('[data-unbound-session="conv-2"]')!
      .dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    assert.deepEqual(picked, [["conv-2", "/workspace/other-repo"]]);
    unmountPicker();

    // SessionSwitcherMenu mounts live and reconciles option buttons in place.
    const menuEvents: string[] = [];
    const mountMenu = (open: boolean, onlyCurrentProject: boolean) =>
      mountComponent(
        h(SessionSwitcherMenu, {
          title: "Main session",
          buttonTitle: "Main session · Switch session",
          activeConversationId: "conv-1",
          recentSessions: sessions,
          currentProjectRoot: "/workspace/brawn",
          open,
          onlyCurrentProject,
          onToggleOpen: () => menuEvents.push("toggle"),
          onToggleProjectFilter: () => menuEvents.push("filter"),
          onSelectAuto: () => menuEvents.push("auto"),
          onSelectSession: (id) => menuEvents.push(`select:${id}`),
        }),
        host,
      );

    const unmountMenu = mountMenu(true, false);
    const option1 = host.querySelector<HTMLElement>('[data-session-id="conv-1"]')!;
    assert.ok(option1);
    mountMenu(true, false);
    assert.equal(host.querySelector('[data-session-id="conv-1"]'), option1);
    assert.equal(host.querySelector("script"), null);

    host
      .querySelector<HTMLElement>("[data-session-auto]")!
      .dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    host
      .querySelector<HTMLElement>("[data-session-project-filter]")!
      .dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    assert.deepEqual(menuEvents, ["auto", "filter"]);
    unmountMenu();

    // GraphSectionHeader & CockpitShell live mount + toggle.
    let toggled = 0;
    const unmountShell = mountComponent(
      h(CockpitShell, {
        mode: "embedded",
        unbound: false,
        recentSessions: [],
        graphOpen: true,
        taskCount: 4,
        toastMessage: "Saved",
        toastVisible: true,
        onToggleGraph: () => {
          toggled += 1;
        },
      }),
      host,
    );
    assert.ok(host.querySelector("[data-graph-accordion-toggle]"));
    assert.match(
      host.querySelector("[data-graph-accordion-meta]")?.textContent ?? "",
      /4/,
    );
    assert.equal(host.querySelector<HTMLElement>("[data-toast]")?.hidden, false);
    assert.equal(host.querySelector<HTMLElement>("[data-toast]")?.textContent, "Saved");
    host
      .querySelector<HTMLElement>("[data-graph-accordion-toggle]")!
      .dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    assert.equal(toggled, 1);
    unmountShell();

    // Direct standalone GraphSectionHeader render.
    const unmountHeader = mountComponent(
      h(GraphSectionHeader, { open: false, taskCount: 0 }),
      host,
    );
    assert.equal(
      host.querySelector("[data-graph-accordion-toggle]")?.getAttribute("aria-expanded"),
      "false",
    );
    unmountHeader();
    assert.equal(host.childNodes.length, 0);
  } finally {
    await cleanup();
  }
});

test("CockpitView & SessionSwitcher handle unbound picker selection, Escape close, and preserve child islands across updates", async () => {
  const dom = installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: { width: 440, height: 46 },
    noopRaf: true,
  });
  setLanguage("en");
  try {
    // SessionSwitcher Escape closes popover and returns focus to trigger.
    const switcherHost = dom.document.createElement("div");
    dom.document.body.append(switcherHost);
    render(
      h(SessionSwitcher, {
        activeConversationId: "",
        title: "Current",
        recentSessions: [],
        onSelect: () => undefined,
      }),
      switcherHost,
    );
    const trigger = switcherHost.querySelector<HTMLButtonElement>("[data-session-toggle]")!;
    trigger.click();
    await flush(2);
    assert.equal(switcherHost.querySelector<HTMLElement>("[data-session-popover]")?.hidden, false);
    const switcherRoot = switcherHost.querySelector<HTMLElement>(".gi-session-switcher")!;
    switcherRoot.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
    );
    await flush(2);
    assert.equal(switcherHost.querySelector<HTMLElement>("[data-session-popover]")?.hidden, true);
    render(null, switcherHost);
    assert.equal(switcherHost.childNodes.length, 0);

    // CockpitView unbound -> bound transition preserves child island hosts.
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const selected: Array<[string | null, string | null | undefined]> = [];
    const adapter = { fetchState: async () => emptyState() } as unknown as CockpitAdapter;
    const renderCockpit = (state = emptyState()) =>
      render(
        h(CockpitView, {
          mode: "embedded",
          manualPolling: true,
          projectRoot: "/workspace/brawn",
          adapter,
          state,
          onSelectConversation: (id, projectRoot) => selected.push([id, projectRoot]),
        }),
        root,
      );

    renderCockpit();
    const cockpitEl = root.querySelector<HTMLElement>(".gi-cockpit")!;
    const scorecardSlot = root.querySelector<HTMLElement>("[data-page-scorecard]")!;
    const graphHost = root.querySelector<HTMLElement>("[data-page-graph]")!;
    const starHost = root.querySelector<HTMLElement>("[data-page-topo]")!;

    renderCockpit({
      ...emptyState(),
      session: {
        ...emptyState().session,
        unbound: true,
        recentSessions: [
          {
            conversationId: "conv-pick",
            title: "Pick me",
            projectRoot: "/workspace/brawn",
            projectName: "brawn",
            jobCount: 2,
            runningCount: 0,
            attentionCount: 0,
            active: false,
            updatedAt: 1_700_000_000,
          },
        ],
      },
    });
    assert.equal(cockpitEl.classList.contains("is-unbound"), true);
    assert.equal(root.querySelector<HTMLElement>("[data-page-unbound]")?.hidden, false);
    root.querySelector<HTMLElement>('[data-unbound-session="conv-pick"]')!.click();
    assert.deepEqual(selected, [["conv-pick", "/workspace/brawn"]]);

    // Transition back to bound with a task node: islands remain mounted in place.
    renderCockpit({
      ...emptyState(),
      session: { ...emptyState().session, conversationId: "conv-pick", unbound: false },
      nodes: [makeBrainNode(), makeNode("task-1")],
      edges: [{ from: "brain", to: "task-1", tone: "pass" }],
    });
    await flush(2);
    assert.equal(cockpitEl.classList.contains("is-unbound"), false);
    assert.equal(root.querySelector("[data-page-scorecard]"), scorecardSlot);
    assert.equal(root.querySelector("[data-page-graph]"), graphHost);
    assert.equal(root.querySelector("[data-page-topo]"), starHost);
    assert.ok(graphHost.querySelector('[data-graph-row="task-1"]'));
    assert.ok(scorecardSlot.querySelector("section.gi-dual-scorecard"));

    render(null, root);
    assert.equal(root.childNodes.length, 0);
  } finally {
    dom.restore();
  }
});

test("CockpitView toast timer survives prop changes and SessionSwitcher resets project filter when <2 projects", async () => {
  vi.useFakeTimers();
  const dom = installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: { width: 440, height: 46 },
    noopRaf: true,
  });
  setLanguage("en");
  try {
    // 1. SessionSwitcher resets onlyCurrentProject when distinct projects drop below 2.
    const switcherHost = dom.document.createElement("div");
    dom.document.body.append(switcherHost);
    const sessionA: CockpitRecentSession = {
      conversationId: "conv-a",
      title: "Alpha",
      projectRoot: "/workspace/brawn",
      projectName: "brawn",
      jobCount: 1,
      runningCount: 0,
      attentionCount: 0,
      active: true,
      updatedAt: 1_700_000_000,
    };
    const sessionB: CockpitRecentSession = {
      conversationId: "conv-b",
      title: "Beta",
      projectRoot: "/workspace/other",
      projectName: "other",
      jobCount: 1,
      runningCount: 0,
      attentionCount: 0,
      active: false,
      updatedAt: 1_700_000_010,
    };
    const renderSwitcher = (sessions: readonly CockpitRecentSession[]) =>
      render(
        h(SessionSwitcher, {
          activeConversationId: "conv-a",
          title: "Alpha",
          recentSessions: sessions,
          currentProjectRoot: "/workspace/brawn",
          onSelect: () => undefined,
        }),
        switcherHost,
      );

    renderSwitcher([sessionA, sessionB]);
    switcherHost.querySelector<HTMLElement>("[data-session-toggle]")!.click();
    await Promise.resolve();
    await Promise.resolve();
    switcherHost.querySelector<HTMLElement>("[data-session-project-filter]")!.click();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(switcherHost.querySelectorAll("[data-session-id]").length, 1);

    // Drop to 1 project -> filter state resets; returning to 2 projects must NOT silently reactivate it.
    renderSwitcher([sessionA]);
    await Promise.resolve();
    await Promise.resolve();
    renderSwitcher([sessionA, sessionB]);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
      switcherHost.querySelector("[data-session-project-filter]")?.getAttribute("aria-pressed"),
      "false",
    );
    assert.equal(switcherHost.querySelectorAll("[data-session-id]").length, 2);
    render(null, switcherHost);

    // 2. CockpitView toast auto-hide timer survives adapter/onActivateOrchestration prop changes.
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const state = {
      ...emptyState(),
      session: { ...emptyState().session, conversationId: "conv-toast" },
      nodes: [makeBrainNode(), makeNode("done-1")],
      edges: [{ from: "brain", to: "done-1", tone: "pass" as const }],
    };
    const makeAdapter = () =>
      ({
        fetchState: async () => state,
        openTaskNative: async () => {
          throw new Error("native failed");
        },
      }) as unknown as CockpitAdapter;

    render(
      h(CockpitView, {
        mode: "embedded",
        manualPolling: true,
        adapter: makeAdapter(),
        state,
      }),
      root,
    );

    root.querySelector<HTMLElement>('[data-graph-open-native="done-1"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(root.querySelector<HTMLElement>("[data-toast]")?.hidden, false);

    // Re-render with a new adapter & onActivateOrchestration callback while toast is visible.
    render(
      h(CockpitView, {
        mode: "embedded",
        manualPolling: true,
        adapter: makeAdapter(),
        state,
        onActivateOrchestration: () => undefined,
      }),
      root,
    );
    await vi.advanceTimersByTimeAsync(2500);
    assert.equal(root.querySelector<HTMLElement>("[data-toast]")?.hidden, true);
    render(null, root);
  } finally {
    dom.restore();
  }
});

test("Locate Error opens Execution Graph, centers focused node respecting prefers-reduced-motion, cycles multiple errors, and resolves folded retry chains", async () => {
  const dom = installHappyDomGlobals({
    width: 440,
    height: 720,
    layoutBox: { width: 440, height: 46 },
    noopRaf: true,
  });
  setLanguage("en");
  try {
    // 1. Simulate prefers-reduced-motion: reduce and verify scrollIntoView uses behavior: "auto", block: "center".
    const origMatchMedia = dom.window.matchMedia;
    (dom.window as unknown as { matchMedia: (q: string) => { matches: boolean } }).matchMedia = (
      query: string,
    ) => ({
      matches: query.includes("prefers-reduced-motion"),
    });

    const scrollCalls: Array<{ rowId: string; options: ScrollIntoViewOptions | boolean | undefined }> = [];
    const origScrollIntoView = dom.window.HTMLElement.prototype.scrollIntoView;
    dom.window.HTMLElement.prototype.scrollIntoView = function (
      this: HTMLElement,
      options?: ScrollIntoViewOptions | boolean,
    ) {
      const rowId = this.getAttribute("data-graph-row") ?? "";
      scrollCalls.push({ rowId, options });
    };

    try {
      const foldedErrNode = makeNode("chain-root", {
        jobId: "chain-try-2",
        title: "Retry chain failure",
        status: "failed",
        tone: "fail",
        orbState: "failed",
        startedAt: 1_700_000_200,
        endedAt: 1_700_000_250,
        attemptCount: 2,
        attempts: [
          {
            jobId: "chain-root",
            attemptIndex: 0,
            status: "failed",
            tone: "fail",
            pill: "failed",
            orbState: "failed",
            vendor: "dsh",
            provider: "deepseek",
            model: "deepseek-reasoner",
            elapsedSec: 20,
            startedAt: 1_700_000_200,
            finishedAt: 1_700_000_220,
            activity: "Try 1",
            review: null,
            files: [],
            logTail: [],
            tokens: 500,
            cacheHit: null,
            diffStat: "",
            summary: "Try 1 failed",
            failure_code: "failed",
            failure_duration_sec: 20,
            failure_touched_files: false,
            failure_detail: "first error",
          },
          {
            jobId: "chain-try-2",
            attemptIndex: 1,
            status: "interrupted",
            tone: "fail",
            pill: "failed",
            orbState: "failed",
            vendor: "dsh",
            provider: "deepseek",
            model: "deepseek-reasoner",
            elapsedSec: 30,
            startedAt: 1_700_000_220,
            finishedAt: 1_700_000_250,
            activity: "Try 2",
            review: null,
            files: [],
            logTail: [],
            tokens: 700,
            cacheHit: null,
            diffStat: "",
            summary: "Try 2 interrupted",
            failure_code: null,
            failure_duration_sec: 30,
            failure_touched_files: false,
            failure_detail: "worker_exited",
          },
        ],
        attention: {
          active: true,
          code: "failed",
          sourceJobId: "chain-try-2",
          resolved: false,
          resolvedBy: "",
          resolvedByJobId: "",
          resolvedAt: null,
        },
      });
      const olderErrNode = makeNode("err-older", {
        jobId: "err-older",
        title: "Older failing task",
        status: "failed",
        tone: "fail",
        orbState: "failed",
        startedAt: 1_700_000_100,
        endedAt: 1_700_000_120,
        failure_code: "timed_out",
        failure_duration_sec: 20,
        attention: {
          active: true,
          code: "failed",
          sourceJobId: "err-older",
          resolved: false,
          resolvedBy: "",
          resolvedByJobId: "",
          resolvedAt: null,
        },
      });

      const state = {
        ...emptyState(),
        session: { ...emptyState().session, conversationId: "conv-locate" },
        nodes: [makeBrainNode(), foldedErrNode, olderErrNode],
        edges: [
          { from: "brain", to: "chain-root", tone: "fail" as const },
          { from: "brain", to: "err-older", tone: "fail" as const },
        ],
      };

      const root = dom.document.createElement("div");
      dom.document.body.append(root);
      const adapter = {
        fetchState: async () => state,
      } as unknown as CockpitAdapter;

      render(
        h(CockpitView, {
          mode: "embedded",
          manualPolling: true,
          adapter,
          state,
        }),
        root,
      );

      // Collapse Execution Graph first so Locate Error proves it switches/expands back to graph view.
      root.querySelector<HTMLElement>("[data-graph-accordion-toggle]")!.click();
      await flush(2);
      assert.equal(root.querySelector<HTMLElement>(".gi-cockpit")?.dataset.view, "star");
      assert.equal(root.querySelector<HTMLElement>("[data-page-graph]")?.hidden, true);

      // Click Locate Error in the Red-Light Action Banner.
      root.querySelector<HTMLElement>('[data-attention-act="locate"]')!.click();
      await flush(3);

      assert.equal(root.querySelector<HTMLElement>(".gi-cockpit")?.dataset.view, "graph");
      assert.equal(root.querySelector<HTMLElement>("[data-page-graph]")?.hidden, false);
      const chainRow = root.querySelector<HTMLElement>('[data-graph-row="chain-root"]')!;
      assert.equal(chainRow.classList.contains("is-open"), true);
      assert.equal(chainRow.classList.contains("is-revealed"), true);
      assert.equal(
        chainRow.querySelector<HTMLElement>("[data-graph-accordion]")?.hidden,
        false,
      );
      // Reduced-motion scroll respects behavior: "auto" and block: "center".
      assert.deepEqual(scrollCalls.at(-1), {
        rowId: "chain-root",
        options: { behavior: "auto", block: "center" },
      });

      // Jump-to-error toolbar button cycles across multiple errored nodes (chain-root -> err-older -> chain-root).
      const jumpBtn = root.querySelector<HTMLButtonElement>("[data-graph-jump-error]")!;
      assert.ok(jumpBtn);
      assert.match(jumpBtn.textContent ?? "", /1\/2/);

      jumpBtn.click();
      await flush(2);
      assert.equal(
        root.querySelector<HTMLElement>('[data-graph-row="err-older"]')?.classList.contains("is-revealed"),
        true,
      );
      assert.match(jumpBtn.textContent ?? "", /2\/2/);

      jumpBtn.click();
      await flush(2);
      assert.equal(
        root.querySelector<HTMLElement>('[data-graph-row="chain-root"]')?.classList.contains("is-revealed"),
        true,
      );
      assert.match(jumpBtn.textContent ?? "", /1\/2/);

      render(null, root);

      // 2. Explicit focusNodeId targeting a folded child job_id inside a retry chain focuses the enclosing row and selects that attempt.
      const graphHost = dom.document.createElement("div");
      dom.document.body.append(graphHost);
      render(
        h(GitGraphView, {
          state,
          adapter,
          focusNodeId: "chain-try-2",
          focusNonce: 1,
        }),
        graphHost,
      );
      await flush(2);
      const focusedRow = graphHost.querySelector<HTMLElement>('[data-graph-row="chain-root"]')!;
      assert.equal(focusedRow.classList.contains("is-open"), true);
      assert.equal(focusedRow.classList.contains("is-revealed"), true);
      assert.equal(
        focusedRow.querySelector<HTMLElement>('[data-graph-attempt="1"]')?.classList.contains("is-active"),
        true,
        "folded retry job_id must select the matching attempt inside the chain",
      );
      assert.match(
        focusedRow.querySelector(".gi-failure-head strong")?.textContent ?? "",
        /interrupted|exited/i,
      );
      render(null, graphHost);
    } finally {
      dom.window.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      (dom.window as unknown as { matchMedia: typeof origMatchMedia }).matchMedia = origMatchMedia;
    }
  } finally {
    dom.restore();
  }
});
