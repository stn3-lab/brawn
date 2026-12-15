import { test } from "vitest";
import assert from "node:assert/strict";

import { installMiniDom, flush } from "../../../tests/helpers/miniDom";
import { EN, ZH, setLanguage } from "../i18n";
import { normalizeCockpitState } from "./cockpitContract";
import {
  renderSettingsMarkup,
  SETTINGS_GROUP_KEYS,
  SettingsView,
  themeLabel,
} from "./settingsView";

function baseState() {
  return normalizeCockpitState({
    priority_state: "idle",
    settings: {
      delegation_granularity: "balanced",
      default_executor: "dsh",
      strict_delegate: true,
      poll_guard_enabled: true,
      context_warn_pct: 60,
      context_critical_pct: 80,
      ttl_warning_enabled: true,
      ttl_warning_minutes: 5,
      language: "auto",
      developer_tools_enabled: false,
      sidebar_title_status: true,
      auto_open_panel: true,
      session_activation_mode: "opt_in",
    },
    executors: [
      { name: "dsh", available: true, version: "1.0.0", is_default: true },
      { name: "claude", available: true, version: "1.0.0", is_default: false },
    ],
  });
}

test("SettingsView renders 4 compact groups without legacy controls or verbose hints", () => {
  setLanguage("zh");
  try {
    const html = renderSettingsMarkup(baseState());
    const groups = html.match(/data-settings-group="[^"]+"/g) ?? [];
    assert.deepEqual(
      groups,
      SETTINGS_GROUP_KEYS.map((key) => `data-settings-group="${key}"`),
    );
    assert.match(html, /编排与执行器/);
    assert.match(html, /通知与自动化/);
    assert.match(html, /上下文与缓存预警/);
    assert.match(html, /界面与维护/);
    assert.doesNotMatch(html, /调度粒度/);
    assert.doesNotMatch(html, /data-gran-opt/);
    // Appearance auto-follow was a read-only duplicate and is intentionally gone.
    assert.doesNotMatch(html, /<h3>外观<\/h3>/);
    assert.doesNotMatch(html, /data-appearance-auto/);
    assert.doesNotMatch(html, /data-setting="poll-guard"/);
    assert.doesNotMatch(html, /data-grace-input/);
    assert.doesNotMatch(html, /DSH 推理强度/);
    assert.doesNotMatch(html, /data-effort=/);
    // Strict-delegate carries the concise trade-off note; no other hints render without env locks.
    assert.equal((html.match(/class="gi-settings-hint"/g) ?? []).length, 1);
    assert.match(
      html,
      /data-guard-hint="strict-delegate">开启后可节省主会话上下文，但委派子任务会略微减缓完成速度。<\/p>/,
    );
    // Sidebar titles use a single 3-way segmented control (Off | Emoji | Symbols).
    assert.doesNotMatch(html, /data-setting="sidebar-title"/);
    assert.doesNotMatch(html, /data-sidebar-style-row/);
    assert.match(html, /data-sidebar-mode="off">关闭</);
    assert.match(html, /data-sidebar-mode="emoji">Emoji</);
    assert.match(html, /data-sidebar-mode="symbols">符号</);
    // Context & Cache + Interface live inside default-collapsed Advanced Settings.
    assert.match(html, /<details class="gi-settings-advanced" data-settings-advanced>/);
    assert.doesNotMatch(html, /<details class="gi-settings-advanced" data-settings-advanced open/);
    assert.match(html, /高级设置/);
    assert.match(html, /data-setting="interjected-auto"/);
    assert.match(html, /data-setting="developer-tools"/);
    assert.match(html, /data-reset-defaults/);
    // Per-agent enable/disable switches render on each agent row.
    assert.match(html, /data-executor-toggle="dsh"/);
    assert.match(html, /data-executor-toggle="claude"/);
    // Existing data-setting attributes are preserved.
    for (const key of [
      "strict-delegate",
      "auto-open-panel",
      "ttl",
      "developer-tools",
      "interjected-auto",
    ]) {
      assert.match(html, new RegExp(`data-setting="${key}"`));
    }
  } finally {
    setLanguage("auto");
  }
});

test("SettingsView omits DSH effort UI, renders English trade-off hint, and keeps doctor collapsed", () => {
  setLanguage("en");
  try {
    const html = renderSettingsMarkup(baseState());
    assert.doesNotMatch(html, /DSH Reasoning Effort/);
    assert.doesNotMatch(html, /data-effort="dsh"/);
    assert.match(
      html,
      /data-guard-hint="strict-delegate">Saves main session context by delegating edits, at the cost of slightly slower task completion\.<\/p>/,
    );
    assert.match(html, /data-sidebar-mode="off">Off</);
    assert.match(html, /data-sidebar-mode="emoji">Emoji</);
    assert.match(html, /data-sidebar-mode="symbols">Symbols</);
    assert.match(html, /Advanced Settings/);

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
      executors: [],
      checked_at: new Date(0).toISOString(),
    };
    const withDoctor = renderSettingsMarkup(doctorState);
    assert.match(withDoctor, /<details class="gi-health-details">/);
    assert.equal((withDoctor.match(/data-health-row=/g) ?? []).length, 7);
    assert.doesNotMatch(withDoctor, /<details class="gi-health-details" open/);
  } finally {
    setLanguage("auto");
  }
});

test("SettingsView handles 3-way sidebar titles, per-agent disable switches, and preserves Advanced Settings open state", async () => {
  const dom = installMiniDom();
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const patches: Record<string, unknown>[] = [];
  setLanguage("zh");
  try {
    const view = new SettingsView(host as unknown as HTMLElement, {
      updateSettings: async (patch) => {
        patches.push(patch);
        return { settings: patch };
      },
      notify: () => undefined,
    });
    view.show(baseState());

    // 3-way sidebar titles: Off / Symbols / Emoji.
    host.querySelector('button[data-sidebar-mode="off"]')?.click();
    await flush();
    assert.deepEqual(patches.at(-1), { sidebar_title_status: false });

    host.querySelector('button[data-sidebar-mode="symbols"]')?.click();
    await flush();
    assert.deepEqual(patches.at(-1), {
      sidebar_title_status: true,
      sidebar_title_style: "symbols",
    });

    host.querySelector('button[data-sidebar-mode="emoji"]')?.click();
    await flush();
    assert.deepEqual(patches.at(-1), {
      sidebar_title_status: true,
      sidebar_title_style: "emoji",
    });

    // Per-agent enable/disable toggle dims row, shows Disabled badge, disables Set Default,
    // and displays inline warning when 0 available agents remain enabled.
    host.querySelector('button[data-executor-toggle="claude"]')?.click();
    await flush();
    assert.deepEqual(patches.at(-1), { disabled_executors: ["claude"] });
    const claudeRow = host.querySelector('[data-executor-row="claude"]');
    assert.ok(claudeRow?.classList.contains("is-disabled"));
    assert.match(claudeRow?.innerHTML ?? "", /已禁用/);
    assert.equal(host.querySelector('button[data-executor="claude"]')?.disabled, true);
    assert.equal(host.querySelector("[data-all-agents-disabled]"), null);

    // Disabling the last remaining available agent triggers the warning banner.
    host.querySelector('button[data-executor-toggle="dsh"]')?.click();
    await flush();
    assert.deepEqual(patches.at(-1), { disabled_executors: ["dsh", "claude"] });
    assert.ok(host.querySelector("[data-all-agents-disabled]"));

    // Open Advanced Settings and verify re-renders (TTL, Language, Developer Tools) keep it open!
    const details = host.querySelector("[data-settings-advanced]");
    assert.ok(details);
    assert.equal(details.hasAttribute("open"), false);
    details.setAttribute("open", "");
    details.emit("toggle");

    host.querySelector('button[data-setting="ttl"]')?.click();
    await flush();
    assert.equal(host.querySelector("[data-ttl-minutes-row]")?.hidden, true);
    assert.equal(host.querySelector("[data-settings-advanced]")?.hasAttribute("open"), true);

    host.querySelector('button[data-language="en"]')?.click();
    await flush();
    assert.equal(host.querySelector("[data-settings-advanced]")?.hasAttribute("open"), true);
    assert.match(host.innerHTML, /Disabled/);

    host.querySelector('button[data-setting="developer-tools"]')?.click();
    await flush();
    assert.equal(host.querySelector("[data-settings-advanced]")?.hasAttribute("open"), true);

    host.querySelector('button[data-setting="interjected-auto"]')?.click();
    await flush();
    assert.equal(host.querySelector("[data-grace-group]")?.hidden, true);
    assert.deepEqual(patches.at(-1), { interjected_wake_mode: "manual" });
    assert.equal(
      host.querySelectorAll("button[data-grace-preset]").length,
      4,
    );
    view.dispose();
  } finally {
    setLanguage("auto");
    dom.restore();
  }
});

test("themeLabel falls back to prefers-color-scheme: light when dataset.theme is unset", () => {
  const dom = installMiniDom();
  setLanguage("en");
  try {
    const win = globalThis.window as unknown as Record<string, unknown>;
    win.matchMedia = (query: string) => ({
      matches: query.includes("prefers-color-scheme: light"),
    });
    assert.equal(themeLabel(), "Light");

    win.matchMedia = () => ({ matches: false });
    assert.equal(themeLabel(), "Dark");

    dom.document.documentElement.dataset.theme = "light";
    assert.equal(themeLabel(), "Light");
  } finally {
    setLanguage("auto");
    dom.restore();
  }
});

test("SettingsView live-clamps warn and critical sliders in real time on input", async () => {
  const dom = installMiniDom();
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const patches: Record<string, unknown>[] = [];
  try {
    const view = new SettingsView(host as unknown as HTMLElement, {
      updateSettings: async (patch) => {
        patches.push(patch);
        return { settings: patch };
      },
      notify: () => undefined,
    });
    view.show(baseState());

    const warn = host.querySelector('[data-range="warn"]');
    const critical = host.querySelector('[data-range="critical"]');
    const warnOut = host.querySelector('[data-output="warn"]');
    const criticalOut = host.querySelector('[data-output="critical"]');
    assert.ok(warn && critical && warnOut && criticalOut);

    // Drag warn upward above critical - 5: critical smoothly pushes up.
    warn.value = "84";
    warn.emit("input");
    assert.equal(warn.value, "84");
    assert.equal(critical.value, "89");
    assert.equal(warnOut.textContent, "84%");
    assert.equal(criticalOut.textContent, "89%");

    // Drag critical downward below warn + 5: warn smoothly pushes down.
    critical.value = "52";
    critical.emit("input");
    assert.equal(critical.value, "52");
    assert.equal(warn.value, "47");
    assert.equal(warnOut.textContent, "47%");
    assert.equal(criticalOut.textContent, "52%");

    // Commit persists the live-clamped pair without snapping.
    critical.emit("change");
    await flush();
    assert.deepEqual(patches.at(-1), {
      context_warn_pct: 47,
      context_critical_pct: 52,
    });

    view.dispose();
  } finally {
    dom.restore();
  }
});

test("new i18n keys exist in ZH and EN, stay CJK-free in EN, and omit copy /compact", () => {
  const expectedKeys = [
    "settings.group.orchestration",
    "settings.group.automation",
    "settings.group.context",
    "settings.group.interface",
    "session.mode.pauseConfirm",
    "session.mode.pauseCancel",
    "native.open",
    "native.copyCommand",
    "connection.reconnecting",
    "connection.refreshNow",
    "scorecard.legend.cached",
    "scorecard.legend.uncached",
    "scorecard.legend.output",
    "trajectory.sequenceTitle",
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
    const html = renderSettingsMarkup(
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
    assert.doesNotMatch(html, /data-sidebar-mode=/);
    assert.match(html, /data-sidecar-hint="standalone"/);
    assert.match(html, /refresh the browser tab to sync/);
    assert.doesNotMatch(html, /reopen the side panel/);
    assert.match(html, /Restart the daemon and refresh to apply/);
  } finally {
    setLanguage("auto");
  }
});
