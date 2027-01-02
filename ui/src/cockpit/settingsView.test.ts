import { test, vi } from "vitest";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { h, render } from "preact";

import { EN, ZH, setLanguage } from "../i18n";
import { normalizeCockpitState, normalizeSettingsPatch } from "./cockpitContract";
import {
  appearanceAutoLabel,
  SETTINGS_GROUP_KEYS,
  SETTINGS_PATCH_TO_FIELD,
  SETTINGS_SECTION_KEYS,
  SettingsView,
  themeLabel,
} from "../components/settings/SettingsView";
import { renderSettingsHtml } from "../../../tests/helpers/happyDom";

async function flush(turns = 6): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function createHappyDomHost(): {
  win: Window;
  host: HTMLElement;
  cleanup: () => Promise<void>;
} {
  const win = new Window();
  const el = win.document.createElement("div");
  win.document.body.appendChild(el);
  const host = el as unknown as HTMLElement;
  return {
    win,
    host,
    cleanup: () => win.happyDOM.close(),
  };
}

function baseState() {
  return normalizeCockpitState({
    priority_state: "idle",
    settings: {
      session_activation_mode: "opt_in",
      default_executor: "dsh",
      disabled_executors: [],
      language: "auto",
      sidebar_title_status: true,
    },
    executors: [
      { name: "dsh", available: true, version: "1.0.0", is_default: true },
      { name: "claude", available: true, version: "2.1.0", is_default: false },
      { name: "codex", available: false, version: "", is_default: false },
    ],
  });
}

test("SettingsView renders ultra-lean 4-control main screen with single Maintenance collapsible and clean footer", () => {
  setLanguage("zh");
  try {
    const html = renderSettingsHtml(baseState(), "", {
      version: "0.2.3",
      gitSha: "abc1234",
      builtAt: "2026-12-10T03:26:00.000Z",
      buildId: "b-1",
    });
    const groups = html.match(/data-settings-group="[^"]+"/g) ?? [];
    assert.deepEqual(
      groups,
      SETTINGS_GROUP_KEYS.map((key) => `data-settings-group="${key}"`),
    );
    assert.equal(
      (html.match(/class="gi-settings-section"/g) ?? []).length,
      SETTINGS_SECTION_KEYS.length,
    );
    assert.match(html, /编排与执行器/);
    assert.match(html, /界面与显示/);

    // Header has no developer-jargon subtitle.
    assert.doesNotMatch(html, /0 Token 即时生效/);

    // 4 main controls: Session Mode, Local Agents, Language, Sidebar Title Status.
    assert.match(html, /data-session-activation-mode="opt_in"/);
    assert.match(html, /data-session-activation-mode="always_on"/);
    assert.match(html, /data-executor-toggle="dsh"/);
    assert.match(html, /data-executor-toggle="claude"/);
    assert.match(html, /data-language="auto"/);
    assert.match(html, /data-setting="sidebar-title"/);
    assert.match(html, /显示任务状态前缀/);
    assert.doesNotMatch(html, /⚡|🔴|🔔/);

    // Slim available agent rows omit redundant "Available" badge and inline version text;
    // unavailable rows still show their status badge, and versions live in title tooltip.
    assert.doesNotMatch(html, /class="gi-badge is-ok"/);
    assert.doesNotMatch(html, /class="gi-agent-version/);
    assert.match(html, /title="DSH · 1\.0\.0"/);
    assert.match(html, /data-executor-row="codex"[\s\S]*不可用/);

    // Removed legacy controls stay completely absent.
    for (const forbidden of [
      /data-sidebar-mode=/,
      /data-sidebar-style=/,
      /data-setting="strict-delegate"/,
      /data-setting="poll-guard"/,
      /data-setting="auto-open-panel"/,
      /data-setting="interjected-auto"/,
      /data-setting="ttl"/,
      /data-setting="update-check"/,
      /data-range="warn"/,
      /data-range="critical"/,
      /data-grace-preset=/,
      /data-effort=/,
      /data-gran-opt/,
      /gi-health-details/,
      /gi-health-executors/,
    ]) {
      assert.doesNotMatch(html, forbidden);
    }

    // Single bottom collapsible: Maintenance & Diagnostics (no nested <details>).
    assert.equal((html.match(/<details\b/g) ?? []).length, 1);
    assert.match(
      html,
      /<details class="gi-settings-advanced" data-settings-advanced(?:="(?:true)?")?>/,
    );
    assert.doesNotMatch(
      html,
      /<details class="gi-settings-advanced" data-settings-advanced(?:="(?:true)?")? open/,
    );
    assert.match(html, /维护与诊断/);
    assert.match(html, /data-cleanup/);
    assert.match(html, /data-copy-diagnostics/);
    assert.match(html, /data-open-logs/);
    assert.match(html, /打开日志/);
    assert.match(html, /data-settings-check-update/);

    // Drawer footer carries clean `Brawn vX.Y.Z` (no sha/timestamp) + Reset button.
    assert.match(html, /<footer class="gr-settings-footer"[^>]*>[\s\S]*Brawn v0\.2\.3[\s\S]*data-reset-defaults/);
    assert.doesNotMatch(html, /abc1234/);
  } finally {
    setLanguage("auto");
  }
});

test("SettingsView renders flat doctor rows inside Maintenance without duplicate executor list", () => {
  setLanguage("en");
  try {
    const doctorState = baseState();
    doctorState.doctor = {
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
      storage: { total_bytes: 1, jobs_count: 1, orphan_worktrees_count: 0 },
      executors: [
        { name: "dsh", available: true, version: "1.0.0", path_redacted: null },
      ],
      checked_at: new Date(0).toISOString(),
    };
    const withDoctor = renderSettingsHtml(doctorState);
    assert.match(withDoctor, /Maintenance &amp; Diagnostics/);
    assert.equal((withDoctor.match(/<details\b/g) ?? []).length, 1);
    assert.equal((withDoctor.match(/data-health-row=/g) ?? []).length, 7);
    assert.doesNotMatch(withDoctor, /gi-health-executors/);
    assert.doesNotMatch(withDoctor, /data-health-executor=/);
  } finally {
    setLanguage("auto");
  }
});

test("settings patch normalization keeps only the 5 lean persisted keys", () => {
  assert.deepEqual(Object.keys(SETTINGS_PATCH_TO_FIELD).sort(), [
    "default_executor",
    "disabled_executors",
    "language",
    "session_activation_mode",
    "sidebar_title_status",
  ]);
  const patch = normalizeSettingsPatch({
    session_activation_mode: "always_on",
    default_executor: "codex",
    disabled_executors: ["agy"],
    language: "en",
    sidebar_title_status: false,
    dsh_reasoning_effort: "low",
    auto_open_panel: false,
    strict_delegate: false,
  });
  assert.deepEqual(patch, {
    sessionActivationMode: "always_on",
    defaultExecutor: "codex",
    disabledExecutors: ["agy"],
    language: "en",
    sidebarTitleStatus: false,
  });
});

test("SettingsView toggles sidebar boolean switch, per-agent disable switches, language, and preserves Maintenance open state", async () => {
  const { win, host, cleanup } = createHappyDomHost();
  const patches: Record<string, unknown>[] = [];
  setLanguage("zh");
  try {
    render(
      h(SettingsView, {
        state: baseState(),
        updateSettings: async (patch) => {
          patches.push(patch);
          return { settings: patch };
        },
        notify: () => undefined,
      }),
      host,
    );

    const click = (selector: string) => {
      const el = host.querySelector<HTMLElement>(selector);
      assert.ok(el, `missing element ${selector}`);
      el.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    };

    // Single boolean sidebar title toggle.
    click('button[data-setting="sidebar-title"]');
    await flush();
    assert.deepEqual(patches.at(-1), { sidebar_title_status: false });

    click('button[data-setting="sidebar-title"]');
    await flush();
    assert.deepEqual(patches.at(-1), { sidebar_title_status: true });

    // Per-agent enable/disable toggle dims row, shows Disabled badge, disables Set Default,
    // and displays inline warning when 0 available agents remain enabled.
    click('button[data-executor-toggle="claude"]');
    await flush();
    assert.deepEqual(patches.at(-1), { disabled_executors: ["claude"] });
    const claudeRow = host.querySelector('[data-executor-row="claude"]');
    assert.ok(claudeRow?.classList.contains("is-disabled"));
    assert.match(claudeRow?.innerHTML ?? "", /已禁用/);
    assert.equal(
      host.querySelector<HTMLButtonElement>('button[data-executor="claude"]')?.disabled,
      true,
    );
    assert.equal(host.querySelector("[data-all-agents-disabled]"), null);

    // Disabling the last remaining available agent triggers the warning banner.
    click('button[data-executor-toggle="dsh"]');
    await flush();
    assert.deepEqual(patches.at(-1), { disabled_executors: ["dsh", "claude"] });
    assert.ok(host.querySelector("[data-all-agents-disabled]"));

    // Open Maintenance & Diagnostics and verify re-renders (Language) keep it open.
    const details = host.querySelector<HTMLDetailsElement>("[data-settings-advanced]");
    assert.ok(details);
    assert.equal(details.open, false);
    click(".gi-settings-advanced-summary");
    await flush();
    assert.equal(details.open, true);

    click('button[data-language="en"]');
    await flush();
    assert.equal(
      host.querySelector<HTMLDetailsElement>("[data-settings-advanced]")?.open,
      true,
    );
    assert.match(host.innerHTML, /Disabled/);

    render(null, host);
  } finally {
    setLanguage("auto");
    await cleanup();
  }
});

test("Reset to defaults uses 5000ms arm-confirm timeout and cancels on Escape", async () => {
  vi.useFakeTimers();
  const { win, host, cleanup } = createHappyDomHost();
  let resetCalls = 0;
  setLanguage("en");
  try {
    render(
      h(SettingsView, {
        state: baseState(),
        resetSettings: async () => {
          resetCalls += 1;
          return { settings: { language: "auto" as const } };
        },
        notify: () => undefined,
      }),
      host,
    );

    const resetBtn = host.querySelector<HTMLButtonElement>("button[data-reset-defaults]");
    assert.ok(resetBtn);
    assert.equal(resetBtn.getAttribute("data-confirming"), null);

    // First click arms confirmation; Escape cancels immediately.
    resetBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(resetBtn.getAttribute("data-confirming"), "true");
    win.document.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(resetBtn.getAttribute("data-confirming"), null);
    assert.equal(resetCalls, 0);

    // Re-arming disarms automatically at 5000ms (still armed at 4999ms).
    resetBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(resetBtn.getAttribute("data-confirming"), "true");
    await vi.advanceTimersByTimeAsync(4999);
    assert.equal(resetBtn.getAttribute("data-confirming"), "true");
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(resetBtn.getAttribute("data-confirming"), null);

    render(null, host);
  } finally {
    vi.useRealTimers();
    setLanguage("auto");
    await cleanup();
  }
});

test("themeLabel falls back to prefers-color-scheme: light when dataset.theme is unset", async () => {
  const win = new Window();
  const globals = globalThis as unknown as Record<string, unknown>;
  const prevWindow = globals.window;
  const prevDocument = globals.document;
  globals.window = win;
  globals.document = win.document;
  setLanguage("en");
  try {
    (win as unknown as Record<string, unknown>).matchMedia = (query: string) => ({
      matches: query.includes("prefers-color-scheme: light"),
    });
    assert.equal(themeLabel(), "Light");

    (win as unknown as Record<string, unknown>).matchMedia = () => ({
      matches: false,
    });
    assert.equal(themeLabel(), "Dark");

    win.document.documentElement.dataset.theme = "light";
    assert.equal(themeLabel(), "Light");
  } finally {
    setLanguage("auto");
    if (prevWindow === undefined) delete globals.window;
    else globals.window = prevWindow;
    if (prevDocument === undefined) delete globals.document;
    else globals.document = prevDocument;
    await win.happyDOM.close();
  }
});

test("new i18n keys exist in ZH and EN, stay CJK-free in EN, and omit copy /compact", () => {
  const expectedKeys = [
    "settings.group.orchestration",
    "settings.group.interface",
    "settings.maintenance.title",
    "settings.environment.openLogs",
    "settings.environment.openLogsOpened",
    "settings.environment.openLogsFailed",
    "session.mode.pauseConfirm",
    "session.mode.pauseCancel",
    "native.open",
    "native.copyCommand",
    "connection.reconnecting",
    "connection.refreshNow",
    "scorecard.legend.cached",
    "scorecard.legend.uncached",
    "scorecard.legend.output",
    "settings.environment.wakeEventDriven",
    "settings.appearance.autoCodex",
    "settings.appearance.autoGeneric",
    "settings.guards.activation.hint.codexNoHooks",
    "settings.guards.activation.hint.noHooks",
    "session.mode.activeHintCodex",
    "session.mode.pausedToastCodex",
    "onboarding.guideCodex",
    "onboarding.starterPromptCodex",
    "update.reloadRequiredCodex",
    "update.upgradeSuccessToastCodex",
  ];
  for (const key of expectedKeys) {
    assert.ok(key in ZH, `missing ZH key ${key}`);
    assert.ok(key in EN, `missing EN key ${key}`);
    assert.doesNotMatch(EN[key], /[\u4e00-\u9fff]/u, `EN[${key}] contains CJK`);
  }
  assert.equal(ZH["session.mode.pauseConfirm"], "暂停编排");
  assert.equal(ZH["session.mode.pauseCancel"], "取消");
  for (const dict of [ZH, EN]) {
    for (const value of Object.values(dict)) {
      assert.doesNotMatch(value, /copy\s+\/compact|复制\s*\/compact/i);
    }
  }
});

test("SettingsView shows the auth_expired badge, hint, and one-click Sign in button for expired agents", async () => {
  setLanguage("en");
  const { host, cleanup } = createHappyDomHost();
  try {
    const state = normalizeCockpitState({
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
        {
          name: "agy",
          available: true,
          version: "2.1.0",
          is_default: false,
          readiness: "needs_setup",
          readiness_reason: "auth_expired",
        },
        {
          name: "codex",
          available: true,
          version: "0.9.0",
          is_default: false,
          readiness: "needs_setup",
          readiness_reason: "missing_api_key",
        },
      ],
    });
    const loginCalls: string[] = [];
    const notices: string[] = [];
    render(
      h(SettingsView, {
        state,
        notify: (message: string) => notices.push(message),
        openExecutorLogin: async (executor: string) => {
          loginCalls.push(executor);
          return { ok: true, launched: false, command: "agy login" };
        },
      }),
      host,
    );
    await flush(3);

    const agyRow = host.querySelector<HTMLElement>('[data-executor-row="agy"]')!;
    assert.ok(agyRow, "agy row rendered");
    assert.match(agyRow.querySelector(".gi-badge")?.textContent ?? "", /Sign in needed/);
    const hint = host.querySelector<HTMLElement>(
      '[data-executor-setup-hint="agy"]',
    )!;
    assert.equal(hint.getAttribute("data-readiness-reason"), "auth_expired");
    assert.match(hint.textContent ?? "", /login expired/i);

    const signIn = hint.querySelector<HTMLButtonElement>(
      '[data-executor-login="agy"]',
    )!;
    assert.ok(signIn, "inline sign-in button rendered");
    assert.equal(signIn.textContent, "Sign in");
    signIn.click();
    await flush(4);
    assert.deepEqual(loginCalls, ["agy"]);
    assert.match(notices.at(-1) ?? "", /agy login/);

    // missing_api_key rows keep their existing hint and have no login button.
    const codexHint = host.querySelector<HTMLElement>(
      '[data-executor-setup-hint="codex"]',
    )!;
    assert.equal(codexHint.getAttribute("data-readiness-reason"), "missing_api_key");
    assert.equal(
      codexHint.querySelector('[data-executor-login="codex"]'),
      null,
    );
  } finally {
    setLanguage("auto");
    await cleanup();
  }
});

test("SettingsPanel hides sidebar controls and adjusts sidecar hints based on hostCapabilities", () => {
  setLanguage("en");
  try {
    const genericState = normalizeCockpitState({
      priority_state: "idle",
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
    const html = renderSettingsHtml(
      genericState,
      "",
      {
        version: "0.2.3",
        gitSha: "frontend2",
        builtAt: "2026-12-10T03:26:00.000Z",
        buildId: "f-2",
      },
      { upgradedVersion: "0.2.4" },
    );
    assert.doesNotMatch(html, /Sidebar Conversation Titles/);
    assert.doesNotMatch(html, /data-setting="sidebar-title"/);
    assert.match(html, /refresh the browser tab to sync/);
    assert.doesNotMatch(html, /reopen the side panel/);
    assert.match(html, /Restart the daemon and refresh to apply/);
  } finally {
    setLanguage("auto");
  }
});

test("SettingsPanel renders symmetric host-aware copy for host_id codex vs agy (Doctor wake, sidebar, hooks, reload, appearance)", () => {
  try {
    const doctorPayload = {
      platform: "darwin",
      arch: "arm64",
      node_version: "v22",
      git_available: true,
      git_version: "git version 2",
      sqlite_mode: "node:sqlite" as const,
      data_dir_writable: true,
      wake_status: "unavailable" as const,
      wake_detail: "no native wake",
      default_executor: "dsh" as const,
      storage: { total_bytes: 1024, jobs_count: 2, orphan_worktrees_count: 0 },
      executors: [],
      checked_at: new Date(0).toISOString(),
    };
    const buildInfo = {
      version: "0.2.3",
      git_sha: "backend1",
      built_at: "2026-12-10T03:26:00.000Z",
      build_id: "b-1",
    };
    const uiBuild = {
      version: "0.2.3",
      gitSha: "frontend2",
      builtAt: "2026-12-10T03:26:00.000Z",
      buildId: "f-2",
    };

    // Codex Desktop host (omitting host_capabilities exercises Codex defaults).
    setLanguage("en");
    const codexState = normalizeCockpitState({
      host_id: "codex",
      priority_state: "idle",
      build_info: buildInfo,
      doctor: doctorPayload,
    });
    const codexEnHtml = renderSettingsHtml(codexState, "", uiBuild, {
      upgradedVersion: "0.2.5",
    });
    assert.doesNotMatch(codexEnHtml, /data-setting="sidebar-title"/);
    assert.match(codexEnHtml, /Event-driven sync \(wait_for_tasks\)/);
    assert.doesNotMatch(codexEnHtml, /unavailable · no native wake/);
    assert.match(codexEnHtml, /data-session-activation-hint/);
    assert.match(codexEnHtml, /Restart ChatGPT Desktop \/ Codex to reload the updated Brawn plugin/);
    assert.doesNotMatch(codexEnHtml, /Reload Antigravity/);
    assert.match(codexEnHtml, /refresh the browser tab to sync/);
    assert.match(appearanceAutoLabel("codex"), /Auto-following Codex/);
    assert.doesNotMatch(appearanceAutoLabel("codex"), /Antigravity/);

    setLanguage("zh");
    const codexZhHtml = renderSettingsHtml(codexState, "", uiBuild, {
      upgradedVersion: "0.2.5",
    });
    assert.match(codexZhHtml, /事件驱动同步 \(wait_for_tasks\)/);
    assert.match(codexZhHtml, /请重启 ChatGPT Desktop \/ Codex 以重新加载更新后的 Brawn 插件/);
    assert.doesNotMatch(codexZhHtml, /重启 Antigravity/);
    assert.match(appearanceAutoLabel("codex"), /已自动跟随 Codex/);

    // Antigravity host keeps sidebar toggle, native wake status, and AGY reload copy.
    setLanguage("en");
    const agyState = normalizeCockpitState({
      host_id: "agy",
      priority_state: "idle",
      build_info: buildInfo,
      doctor: { ...doctorPayload, wake_status: "ready", wake_detail: "sidecar" },
    });
    const agyEnHtml = renderSettingsHtml(agyState, "", uiBuild, {
      upgradedVersion: "0.2.5",
    });
    assert.match(agyEnHtml, /data-setting="sidebar-title"/);
    assert.match(agyEnHtml, /ready · sidecar/);
    assert.match(agyEnHtml, /Reload Antigravity to apply/);
    assert.match(agyEnHtml, /reopen the side panel/);
    assert.match(appearanceAutoLabel("agy"), /Auto-following Antigravity/);
  } finally {
    setLanguage("auto");
  }
});

test("SettingsView Copy diagnostics uses backend bundle with client fallback and Open logs invokes openLogs", async () => {
  const { win, host, cleanup } = createHappyDomHost();
  const copiedTexts: string[] = [];
  const notifications: string[] = [];
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    },
  });
  setLanguage("en");
  try {
    let shouldFailDiagnostics = false;
    let openLogsCalls = 0;
    let openLogsResult: { ok: boolean; opened: boolean; logDir: string } = {
      ok: true,
      opened: true,
      logDir: "~/.gemini/antigravity/plugin_data/brawn/logs",
    };

    render(
      h(SettingsView, {
        state: baseState(),
        fetchDiagnostics: async () => {
          if (shouldFailDiagnostics) throw new Error("daemon offline");
          return "## Brawn Environment Diagnostics\n\n### Recent Daemon Logs\n```text\n[daemon] start\n```\n";
        },
        openLogs: async () => {
          openLogsCalls += 1;
          return openLogsResult;
        },
        notify: (message) => notifications.push(message),
      }),
      host,
    );

    const copyBtn = host.querySelector<HTMLButtonElement>("button[data-copy-diagnostics]");
    const openLogsBtn = host.querySelector<HTMLButtonElement>("button[data-open-logs]");
    assert.ok(copyBtn);
    assert.ok(openLogsBtn);
    assert.equal(openLogsBtn.textContent?.trim(), "Open logs");

    // Primary path: copies server diagnostics bundle from GET /api/diagnostics.
    copyBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush();
    assert.equal(copiedTexts.length, 1);
    assert.match(copiedTexts[0]!, /### Recent Daemon Logs/);
    assert.equal(notifications.at(-1), "Copied");

    // Fallback path: falls back to local formatSanitizedDiagnostics when backend fails.
    shouldFailDiagnostics = true;
    const copyBtnAfter = host.querySelector<HTMLButtonElement>("button[data-copy-diagnostics]");
    assert.ok(copyBtnAfter);
    copyBtnAfter.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush();
    assert.equal(copiedTexts.length, 2);
    assert.match(copiedTexts[1]!, /## Brawn Environment Diagnostics/);
    assert.doesNotMatch(copiedTexts[1]!, /### Recent Daemon Logs/);

    // Open logs button calls openLogs() and notifies on success and failure.
    const openBtn1 = host.querySelector<HTMLButtonElement>("button[data-open-logs]");
    assert.ok(openBtn1);
    openBtn1.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush();
    assert.equal(openLogsCalls, 1);
    assert.equal(notifications.at(-1), "Opened logs folder");

    openLogsResult = { ok: true, opened: false, logDir: "" };
    const openBtn2 = host.querySelector<HTMLButtonElement>("button[data-open-logs]");
    assert.ok(openBtn2);
    openBtn2.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush();
    assert.equal(openLogsCalls, 2);
    assert.equal(notifications.at(-1), "Could not open logs folder");

    render(null, host);
  } finally {
    setLanguage("auto");
    if (prevNavigator) {
      Object.defineProperty(globalThis, "navigator", prevNavigator);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    await cleanup();
  }
});
