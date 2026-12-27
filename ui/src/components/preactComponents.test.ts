import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { h, render } from "preact";

import { setLanguage } from "../i18n";
import { normalizeCockpitState } from "../cockpit/cockpitContract";
import type { CockpitSessionComparison } from "../cockpit/scorecardMath";
import { SETTINGS_GROUP_KEYS, SettingsView } from "./settings/SettingsView";
import { DualBarScorecard } from "./DualBarScorecard";
import { SessionSwitcherMenu } from "./CockpitChrome";
import { GitGraphPanel } from "./GitGraphPanel";
import { SidePanel, type SidePanelView } from "./SidePanel";
import { SettingsPanel } from "./settings/SettingsPanel";
import { mountPreact as mountComponent } from "../../../tests/helpers/happyDom";

function createHappyDom(): {
  window: Window;
  host: HTMLElement;
  cleanup: () => Promise<void>;
} {
  const window = new Window();
  const el = window.document.createElement("div");
  window.document.body.appendChild(el);
  const host = el as unknown as HTMLElement;
  return {
    window,
    host,
    cleanup: () => window.happyDOM.close(),
  };
}

async function flush(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function makeSettingsState(overrides: Record<string, unknown> = {}) {
  return normalizeCockpitState({
    priority_state: "idle",
    settings: {
      session_activation_mode: "opt_in",
      default_executor: "dsh",
      disabled_executors: [],
      language: "en",
      sidebar_title_status: true,
    },
    executors: [
      { name: "dsh", available: true, version: "1.0.0", is_default: true },
      { name: "claude", available: true, version: "1.0.0", is_default: false },
    ],
    ...overrides,
  });
}

function makeComparison(
  overrides: Partial<CockpitSessionComparison> = {},
): CockpitSessionComparison {
  return {
    main: {
      totalTokens: 0,
      uncachedInputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      cacheHitRate: null,
      calls: 0,
      hasData: false,
    },
    subagents: {
      totalTokens: 0,
      uncachedInputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      cacheHitRate: null,
      jobCount: 0,
      toolCalls: 0,
      hasData: false,
    },
    ...overrides,
  };
}

afterEach(() => {
  setLanguage("auto");
});

test("SettingsPanel mounts live via preact.render, gates hostCapabilities, and reconciles in place", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const antigravityState = makeSettingsState({
      build_info: {
        version: "0.2.3",
        git_sha: "backend1",
        built_at: "2026-12-10T03:26:00.000Z",
        build_id: "b-1",
      },
    });
    const uiBuildInfo = {
      version: "0.2.3",
      gitSha: "frontend2",
      builtAt: "2026-12-10T03:26:00.000Z",
      buildId: "f-2",
    };

    const unmount = mountComponent(
      h(SettingsPanel, {
        state: antigravityState,
        uiBuildInfo,
        environment: { upgradedVersion: "0.2.4" },
      }),
      host,
    );

    const panelEl = host.querySelector<HTMLElement>("[data-settings-view]");
    assert.ok(panelEl);
    assert.equal(panelEl.getAttribute("role"), "dialog");

    const groups = [...host.querySelectorAll<HTMLElement>("[data-settings-group]")].map(
      (el) => el.dataset.settingsGroup,
    );
    assert.deepEqual(groups, [...SETTINGS_GROUP_KEYS]);
    assert.ok(host.querySelector('button[data-setting="sidebar-title"]'));
    assert.equal(host.querySelectorAll("button[data-sidebar-mode]").length, 0);
    assert.match(
      host.querySelector("[data-build-mismatch]")?.textContent ?? "",
      /reopen the side panel/,
    );

    // Re-render into the same host with browser/standalone capabilities:
    // Preact updates the existing root DOM node without clobbering it.
    const standaloneState = makeSettingsState({
      host_capabilities: {
        supportsSidecar: false,
        supportsNativeWake: false,
        supportsContextTelemetry: false,
        supportsSidebarTitle: false,
        supportsHookInjection: false,
      },
      build_info: {
        version: "0.2.3",
        git_sha: "backend1",
        built_at: "2026-12-10T03:26:00.000Z",
        build_id: "b-1",
      },
    });

    mountComponent(
      h(SettingsPanel, {
        state: standaloneState,
        uiBuildInfo,
        environment: { upgradedVersion: "0.2.4" },
      }),
      host,
    );

    assert.equal(host.querySelector("[data-settings-view]"), panelEl);
    assert.equal(host.querySelector('button[data-setting="sidebar-title"]'), null);
    assert.match(
      host.querySelector("[data-build-mismatch]")?.textContent ?? "",
      /refresh the browser tab to sync/,
    );
    assert.match(
      host.querySelector("[data-settings-update-reload]")?.textContent ?? "",
      /Restart the daemon and refresh to apply/,
    );

    unmount();
    assert.equal(host.childNodes.length, 0);
    assert.equal(host.innerHTML, "");
  } finally {
    await cleanup();
  }
});

test("SettingsPanel toggles the single Maintenance & Diagnostics accordion on real click events", async () => {
  const { window, host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const state = makeSettingsState();
    state.doctor = {
      platform: "darwin",
      arch: "arm64",
      node_version: "v22",
      git_available: true,
      git_version: "git version 2",
      sqlite_mode: "node:sqlite",
      data_dir_writable: true,
      wake_status: "ready",
      wake_detail: "",
      default_executor: "dsh",
      storage: { total_bytes: 2048, jobs_count: 3, orphan_worktrees_count: 1 },
      executors: [
        { name: "dsh", available: true, version: "1.0.0", path_redacted: null },
      ],
      checked_at: new Date(0).toISOString(),
    };

    const toggleEvents: boolean[] = [];
    const unmount = mountComponent(
      h(SettingsPanel, {
        state,
        advancedOpen: false,
        onAdvancedToggle: (open) => toggleEvents.push(open),
      }),
      host,
    );

    const maintenance = host.querySelector<HTMLDetailsElement>("[data-settings-advanced]");
    const maintenanceSummary = host.querySelector<HTMLElement>(
      ".gi-settings-advanced-summary",
    );
    assert.ok(maintenance && maintenanceSummary);
    assert.equal(host.querySelectorAll("details").length, 1);
    assert.equal(host.querySelector(".gi-health-details"), null);
    assert.equal(host.querySelector(".gi-health-executors"), null);
    assert.equal(maintenance.open, false);

    maintenanceSummary.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true }) as unknown as Event,
    );
    await flush(2);
    assert.equal(maintenance.open, true);
    assert.deepEqual(toggleEvents, [true]);
    assert.equal(host.querySelectorAll("[data-health-row]").length, 7);

    // Re-rendering with advancedOpen: true preserves the open accordion.
    mountComponent(
      h(SettingsPanel, {
        state,
        advancedOpen: true,
        onAdvancedToggle: (open) => toggleEvents.push(open),
      }),
      host,
    );
    assert.equal(maintenance.open, true);

    maintenanceSummary.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true }) as unknown as Event,
    );
    await flush(2);
    assert.equal(maintenance.open, false);
    assert.deepEqual(toggleEvents, [true, false]);

    unmount();
    assert.equal(host.childNodes.length, 0);
  } finally {
    await cleanup();
  }
});

test("SettingsView mounts SettingsPanel live in happy-dom and handles real click events", async () => {
  const { window, host, cleanup } = createHappyDom();
  setLanguage("en");
  const patches: Record<string, unknown>[] = [];
  let backCalls = 0;
  try {
    const unmount = mountComponent(
      h(SettingsView, {
        state: makeSettingsState(),
        updateSettings: async (patch) => {
          patches.push(patch);
          return { settings: patch };
        },
        onBack: () => {
          backCalls += 1;
        },
        notify: () => undefined,
      }),
      host,
    );

    const panelRoot = host.querySelector<HTMLElement>("[data-settings-view]");
    assert.ok(panelRoot);

    const sidebarSwitch = host.querySelector<HTMLButtonElement>(
      'button[data-setting="sidebar-title"]',
    );
    assert.ok(sidebarSwitch);
    assert.equal(sidebarSwitch.getAttribute("aria-checked"), "true");
    sidebarSwitch.dispatchEvent(
      new window.Event("click", { bubbles: true }) as unknown as Event,
    );
    await flush();
    assert.deepEqual(patches.at(-1), { sidebar_title_status: false });
    assert.equal(host.querySelector("[data-settings-view]"), panelRoot);
    assert.equal(
      host
        .querySelector('button[data-setting="sidebar-title"]')
        ?.getAttribute("aria-checked"),
      "false",
    );

    const alwaysOnBtn = host.querySelector<HTMLButtonElement>(
      'button[data-session-activation-mode="always_on"]',
    );
    assert.ok(alwaysOnBtn);
    alwaysOnBtn.dispatchEvent(
      new window.Event("click", { bubbles: true }) as unknown as Event,
    );
    await flush();
    assert.deepEqual(patches.at(-1), { session_activation_mode: "always_on" });

    const backBtn = host.querySelector<HTMLButtonElement>("button[data-settings-back]");
    assert.ok(backBtn);
    backBtn.dispatchEvent(
      new window.Event("click", { bubbles: true }) as unknown as Event,
    );
    assert.equal(backCalls, 1);

    unmount();
    assert.equal(host.childNodes.length, 0);

    // Opening Settings captures activeElement and restores focus on close and unmount.
    const opener = window.document.createElement("button");
    window.document.body.appendChild(opener);
    opener.focus();
    assert.equal(window.document.activeElement, opener);

    render(h(SettingsView, { state: makeSettingsState(), open: true }), host);
    assert.equal(
      window.document.activeElement,
      host.querySelector("[data-settings-back]") as unknown,
    );
    render(h(SettingsView, { state: makeSettingsState(), open: false }), host);
    assert.equal(window.document.activeElement, opener);

    render(h(SettingsView, { state: makeSettingsState(), open: true }), host);
    assert.equal(
      window.document.activeElement,
      host.querySelector("[data-settings-back]") as unknown,
    );
    render(null, host);
    assert.equal(window.document.activeElement, opener);
  } finally {
    await cleanup();
  }
});

test("DualBarScorecard mounts live into happy-dom, reconciles prop updates without clobbering container, and unmounts cleanly", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const unmount = mountComponent(
      h(DualBarScorecard, { comparison: makeComparison() }),
      host,
    );

    const sectionEl = host.querySelector<HTMLElement>("section.gi-dual-scorecard");
    assert.ok(sectionEl);
    assert.equal(sectionEl.classList.contains("is-empty"), true);
    assert.match(sectionEl.textContent ?? "", /Waiting for first task/);

    // Re-render with populated token data directly via Preact:
    // container and root <section> are reconciled in place.
    const unmountUpdated = mountComponent(
      h(DualBarScorecard, {
        comparison: makeComparison({
          main: {
            totalTokens: 100_000,
            uncachedInputTokens: 30_000,
            cachedTokens: 60_000,
            outputTokens: 10_000,
            cacheHitRate: 60,
            calls: 3,
            hasData: true,
          },
          subagents: {
            totalTokens: 200_000,
            uncachedInputTokens: 40_000,
            cachedTokens: 150_000,
            outputTokens: 10_000,
            cacheHitRate: 75,
            jobCount: 2,
            toolCalls: 9,
            hasData: true,
          },
        }),
      }),
      host,
    );

    assert.equal(host.querySelector("section.gi-dual-scorecard"), sectionEl);
    assert.equal(sectionEl.classList.contains("is-empty"), false);
    assert.equal(sectionEl.getAttribute("data-scale-max"), "200000");

    const brainRow = host.querySelector<HTMLElement>('[data-score-row="brain"]');
    const subRow = host.querySelector<HTMLElement>('[data-score-row="subagents"]');
    assert.ok(brainRow && subRow);
    assert.match(brainRow.textContent ?? "", /100k/);
    assert.match(brainRow.textContent ?? "", /60%/);
    assert.match(subRow.textContent ?? "", /200k/);
    assert.match(subRow.textContent ?? "", /75%/);
    assert.equal(
      brainRow.querySelector<HTMLElement>(".gi-dual-bar")?.style.width,
      "50.000%",
    );
    assert.equal(
      subRow.querySelector<HTMLElement>(".gi-dual-bar")?.style.width,
      "100.000%",
    );
    assert.ok(host.querySelector("[data-scorecard-legend]"));

    // Second prop update preserves both <section> and row elements in place.
    render(
      h(DualBarScorecard, {
        comparison: makeComparison({
          main: {
            totalTokens: 400_000,
            uncachedInputTokens: 80_000,
            cachedTokens: 300_000,
            outputTokens: 20_000,
            cacheHitRate: 75,
            calls: 6,
            hasData: true,
          },
          subagents: {
            totalTokens: 200_000,
            uncachedInputTokens: 40_000,
            cachedTokens: 150_000,
            outputTokens: 10_000,
            cacheHitRate: 75,
            jobCount: 4,
            toolCalls: 14,
            hasData: true,
          },
        }),
      }),
      host,
    );

    assert.equal(host.querySelector("section.gi-dual-scorecard"), sectionEl);
    assert.equal(host.querySelector('[data-score-row="brain"]'), brainRow);
    assert.equal(host.querySelector('[data-score-row="subagents"]'), subRow);
    assert.equal(sectionEl.getAttribute("data-scale-max"), "400000");
    assert.match(brainRow.textContent ?? "", /400k/);
    assert.equal(
      brainRow.querySelector<HTMLElement>(".gi-dual-bar")?.style.width,
      "100.000%",
    );
    assert.equal(
      subRow.querySelector<HTMLElement>(".gi-dual-bar")?.style.width,
      "50.000%",
    );

    unmountUpdated();
    assert.equal(host.childNodes.length, 0);
    assert.equal(host.innerHTML, "");
    // Calling the original unmount hook on an already-unmounted host is a safe no-op.
    unmount();
    assert.equal(host.childNodes.length, 0);
  } finally {
    await cleanup();
  }
});

test("SidePanel hides Antigravity Marketplace migration banner on codex or non-sidecar hosts and shows it on agy sidecar", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const githubMarketplaceUpdate = {
      current_version: "0.2.0",
      latest_version: "0.2.4",
      available: true,
      urgency: "normal",
      summary: "Update summary",
      release_url: "https://example.test/v0.2.4",
      checked_at: 1_700_000_000,
      install_source: "github",
      can_self_upgrade: true,
      dismissed: false,
      marketplace_id: "antigravity-plugins-partners/plugin/brawn",
      marketplace_url: "antigravity://plugin/brawn",
      upgrade_command: "npm run upgrade",
    };

    const makeView = (cockpitState: ReturnType<typeof normalizeCockpitState>): SidePanelView => ({
      activeProject: { projectRoot: "/workspace/repo", projectName: "repo" },
      hostCanMessage: false,
      hostMode: "standalone",
      connectionStatus: "connected",
      notice: "",
      noticeKind: "info",
      toolError: "",
      cockpitState,
    });

    // 1. Codex Desktop: NEVER show Antigravity Marketplace migration banner.
    const codexState = makeSettingsState({
      host_id: "codex",
      update: githubMarketplaceUpdate,
    });
    const unmount = mountComponent(h(SidePanel, { view: makeView(codexState) }), host);
    assert.equal(host.querySelector("[data-marketplace-migration]"), null);

    // 2. AGY with supportsSidecar: false: NEVER show Marketplace migration banner.
    const agyBrowserState = makeSettingsState({
      host_id: "agy",
      host_capabilities: {
        supportsSidecar: false,
        supportsNativeWake: true,
        supportsContextTelemetry: true,
        supportsSidebarTitle: true,
        supportsHookInjection: true,
      },
      update: githubMarketplaceUpdate,
    });
    mountComponent(h(SidePanel, { view: makeView(agyBrowserState) }), host);
    assert.equal(host.querySelector("[data-marketplace-migration]"), null);

    // 3. AGY with default sidecar capabilities: Marketplace migration banner IS shown.
    const agySidecarState = makeSettingsState({
      host_id: "agy",
      update: githubMarketplaceUpdate,
    });
    mountComponent(h(SidePanel, { view: makeView(agySidecarState) }), host);
    assert.ok(host.querySelector("[data-marketplace-migration]"));

    unmount();
  } finally {
    await cleanup();
  }
});

test("SettingsPanel mounts live for host_id codex with positive Event-driven sync doctor row and Codex reload copy", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const codexState = makeSettingsState({
      host_id: "codex",
      doctor: {
        platform: "darwin",
        arch: "arm64",
        node_version: "v22",
        git_available: true,
        git_version: "git version 2",
        sqlite_mode: "node:sqlite",
        data_dir_writable: true,
        wake_status: "unavailable",
        wake_detail: "sidecar disabled",
        default_executor: "dsh",
        storage: { total_bytes: 2048, jobs_count: 1, orphan_worktrees_count: 0 },
        executors: [],
        checked_at: new Date(0).toISOString(),
      },
    });
    const unmount = mountComponent(
      h(SettingsPanel, {
        state: codexState,
        advancedOpen: true,
        environment: { upgradedVersion: "0.3.0" },
      }),
      host,
    );
    assert.equal(host.querySelector('button[data-setting="sidebar-title"]'), null);
    assert.ok(host.querySelector("[data-session-activation-hint]"));
    assert.match(host.textContent ?? "", /Event-driven sync \(wait_for_tasks\)/);
    assert.doesNotMatch(host.textContent ?? "", /unavailable · sidecar disabled/);
    assert.match(
      host.querySelector("[data-settings-update-reload]")?.textContent ?? "",
      /Restart ChatGPT Desktop \/ Codex to reload the updated Brawn plugin/,
    );
    unmount();
  } finally {
    await cleanup();
  }
});

test("SessionSwitcherMenu renders compact Codex/AGY host badges for multi-host or non-AGY sessions", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    // Mixed hosts -> shows both Codex and AGY badges.
    const unmount = mountComponent(
      h(SessionSwitcherMenu, {
        title: "Codex thread",
        activeConversationId: "conv-codex",
        recentSessions: [
          {
            conversationId: "conv-codex",
            title: "Codex session",
            updatedAt: 200,
            jobCount: 2,
            active: true,
            projectRoot: "/repo",
            projectName: "repo",
            hostId: "codex",
          },
          {
            conversationId: "conv-agy",
            title: "AGY session",
            updatedAt: 100,
            jobCount: 1,
            active: false,
            projectRoot: "/repo",
            projectName: "repo",
            hostId: "agy",
          },
        ],
        currentProjectRoot: "/repo",
        open: true,
        onlyCurrentProject: false,
      }),
      host,
    );
    const codexBadge = host.querySelector('[data-session-id="conv-codex"] [data-session-host="codex"]');
    const agyBadge = host.querySelector('[data-session-id="conv-agy"] [data-session-host="agy"]');
    assert.equal(codexBadge?.textContent, "Codex");
    assert.equal(agyBadge?.textContent, "AGY");

    // AGY-only sessions -> no host badge clutter.
    mountComponent(
      h(SessionSwitcherMenu, {
        title: "AGY session",
        activeConversationId: "conv-agy",
        recentSessions: [
          {
            conversationId: "conv-agy",
            title: "AGY session",
            updatedAt: 100,
            jobCount: 1,
            active: true,
            projectRoot: "/repo",
            projectName: "repo",
            hostId: "agy",
          },
        ],
        currentProjectRoot: "/repo",
        open: true,
        onlyCurrentProject: false,
      }),
      host,
    );
    assert.equal(host.querySelector("[data-session-host]"), null);
    unmount();
  } finally {
    await cleanup();
  }
});

test("GitGraphPanel renders singular '1 file changed' vs plural '2 files changed'", async () => {
  const { host, cleanup } = createHappyDom();
  setLanguage("en");
  try {
    const oneFileState = normalizeCockpitState({
      priority_state: "done",
      session: {
        conversation_id: "conv-files",
        title: "Files test",
        scoped: true,
        source: "explicit",
        pinned: true,
        unbound: false,
        recent_sessions: [],
      },
      topology: {
        nodes: [
          {
            id: "job-one",
            job_id: "job-one",
            kind: "worker",
            title: "Single file task",
            executor: "codex",
            status: "completed",
            changed_file_stats: [{ path: "src/a.ts", additions: 3, deletions: 1 }],
          },
          {
            id: "job-two",
            job_id: "job-two",
            kind: "worker",
            title: "Two files task",
            executor: "codex",
            status: "completed",
            changed_file_stats: [
              { path: "src/a.ts", additions: 3, deletions: 1 },
              { path: "src/b.ts", additions: 2, deletions: 0 },
            ],
          },
        ],
        edges: [],
      },
    });
    const workerNodes = oneFileState.nodes.filter((n) => n.id !== "brain");
    const unmount = mountComponent(
      h(GitGraphPanel, {
        nodes: workerNodes,
        assignment: null,
        brainState: "idle",
        state: oneFileState,
        openIds: new Set(["job-one", "job-two"]),
        filesOpenIds: new Set<string>(),
        selectedAttempts: new Map<string, number>(),
        armedCancelJobId: null,
        busyActions: new Set<string>(),
      }),
      host,
    );
    assert.match(
      host.querySelector('[data-graph-files-toggle="job-one"]')?.textContent ?? "",
      /1 file changed/,
    );
    assert.doesNotMatch(
      host.querySelector('[data-graph-files-toggle="job-one"]')?.textContent ?? "",
      /1 files changed/,
    );
    assert.match(
      host.querySelector('[data-graph-files-toggle="job-two"]')?.textContent ?? "",
      /2 files changed/,
    );
    unmount();
  } finally {
    await cleanup();
  }
});
