import { test } from "vitest";
import {
  normalizeCockpitState,
  standaloneReadinessHint,
  filterBenignLogLines,
  TAKEOVER_LABEL,
  TAKEOVER_TITLE,
} from "./cockpitContract";
import type {
  CockpitPendingCompletion,
} from "./cockpitContract";
import assert from "node:assert/strict";
import {
  pendingCapsuleMarkup,
  shortNodeTitle,
  formatElapsed,
  isLiveNode,
} from "./miniTopo";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  setLanguage,
  t,
} from "../i18n";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import {
  CONTEXT_DRAWER_DEFAULT_OPEN,
  contextTone,
} from "./cockpitView";
import { getDiffSummary } from "../../../src/jobs/git_ops";
import { JobManager } from "../../../src/jobs/jobs";
import { TOOL_DEFINITIONS } from "../../../src/mcp/tools";

(() => {
// Regression coverage for the unified cockpit payload normalizer.
/// <reference lib="dom" />



test("normalizeCockpitState normalizes build_info and its camelCase fallback", () => {
  const fromWire = normalizeCockpitState({
    build_info: {
      version: "0.2.0",
      git_sha: "575cd25",
      built_at: "2026-12-10T03:26:00.000Z",
      build_id: "0.2.0+575cd25.1765337160",
    },
  });
  assert.deepEqual(fromWire.buildInfo, {
    version: "0.2.0",
    gitSha: "575cd25",
    builtAt: "2026-12-10T03:26:00.000Z",
    buildId: "0.2.0+575cd25.1765337160",
  });

  const fromCamel = normalizeCockpitState({
    buildInfo: { version: "0.2.0", gitSha: "dev", builtAt: "", buildId: "" },
  });
  assert.deepEqual(fromCamel.buildInfo, {
    version: "0.2.0",
    gitSha: "dev",
    builtAt: "",
    buildId: "",
  });

  assert.equal(normalizeCockpitState({}).buildInfo, null);
  assert.equal(
    normalizeCockpitState({
      build_info: { version: "", git_sha: "", built_at: "", build_id: "" },
    }).buildInfo,
    null,
  );
  assert.equal(normalizeCockpitState({ build_info: "invalid" }).buildInfo, null);
});

test("normalizeCockpitState preserves server percentage fields without rescaling", () => {
  for (const usedPct of [0.5, 1]) {
    const state = normalizeCockpitState({
      context: {
        window_limit: 1_000_000,
        total_tokens: 5_000,
        used_pct: usedPct,
        cache_hit_rate: 0.42,
        buckets: [
          { key: "system_prompt", label: "系统提示", tokens: 4_000, pct: 0.4 },
          { key: "system_tools", label: "系统工具", tokens: 1_000, pct: 40 },
        ],
      },
    });

    assert.equal(state.context.usedPct, usedPct);
    assert.equal(state.context.segments.find((segment) => segment.key === "system")?.pct, 0.4);
    assert.equal(state.context.segments.find((segment) => segment.key === "tools")?.pct, 40);
    // `cache_hit_rate` is a 0..1 ratio and must still be scaled to a percentage.
    assert.equal(state.context.cacheHit, 42);
  }
});

test("normalizeCockpitState still accepts fractional legacy segment maps", () => {
  const state = normalizeCockpitState({
    context: {
      window_limit: 1_000_000,
      total_tokens: 1_000,
      segments: { sys: 0.4 },
    },
  });

  assert.equal(state.context.segments.find((segment) => segment.key === "system")?.pct, 40);
});

test("normalizeCockpitState honors context.warn_tokens and settings thresholds", () => {
  const fromContext = normalizeCockpitState({
    context: { warn_tokens: 234_000 },
  });
  assert.equal(fromContext.context.warnLine, 234_000);

  const fromSettings = normalizeCockpitState({
    context: { settings: { compact_warn_tokens: 123_000 } },
  });
  assert.equal(fromSettings.context.warnLine, 123_000);
});

test("normalizeCockpitState exposes CLI capabilities and standby readiness", () => {
  const state = normalizeCockpitState({
    priority_state: "idle",
    dashboard: {
      capabilities: { dsh: false, claude: false, codex: false, agentapi: true },
    },
  });
  assert.deepEqual(state.capabilities, {
    dsh: false,
    claude: false,
    codex: false,
    agy: false,
    agentapi: true,
  });
  assert.equal(state.lifecycle, "idle");
  assert.equal(
    standaloneReadinessHint(state),
    "仅上下文监控 · 未检测到 dsh / claude / codex / agy CLI",
  );

  const dshOnly = normalizeCockpitState({
    lifecycle: "idle",
    capabilities: { dsh: true, claude: false, codex: false, agentapi: false },
  });
  assert.equal(dshOnly.capabilities.dsh, true);
  assert.equal(standaloneReadinessHint(dshOnly), null);

  const available = normalizeCockpitState({
    lifecycle: "idle",
    capabilities: { dsh: false, claude: true, codex: false, agentapi: false },
  });
  assert.equal(standaloneReadinessHint(available), null);
});

test("normalizeCockpitState defaults a missing or empty executor to dsh", () => {
  for (const job of [
    { job_id: "missing-exec", role: "implementer", status: "running", task_title: "无执行器" },
    { job_id: "empty-exec", executor: "", role: "implementer", status: "running", task_title: "空执行器" },
    { job_id: "null-exec", executor: null, role: "implementer", status: "running", task_title: "空值执行器" },
  ]) {
    const state = normalizeCockpitState({
      dashboard: {
        capabilities: { dsh: true, claude: true, codex: true, agentapi: false },
        jobs: [job],
      },
    });
    const node = state.nodes.find((candidate) => candidate.jobId === job.job_id);
    assert.ok(node, `expected a node for ${job.job_id}`);
    assert.equal(node?.subtitle, "DSH");
    assert.equal(node?.vendor, "dsh");
  }
});

test("dsh jobs keep executor identity while mapping to the deepseek provider", () => {
  const state = normalizeCockpitState({
    priority_state: "running",
    dashboard: {
      capabilities: { dsh: true, claude: true, codex: true, agentapi: true },
      jobs: [
        {
          job_id: "dsh-worker",
          executor: "dsh",
          vendor: "dsh",
          role: "implementer",
          status: "running",
          task_title: "实现回调重放防护",
          resolved_model: "deepseek-v4.1-flash",
          model_provider: "deepseek",
          orb_state: "executing",
        },
        {
          job_id: "claude-worker",
          executor: "claude",
          vendor: "claude",
          role: "implementer",
          status: "completed",
          task_title: "实现签名校验",
          resolved_model: "claude-sonnet-4-5",
          model_provider: "anthropic",
          orb_state: "completed",
        },
      ],
    },
  });
  const dsh = state.nodes.find((node) => node.jobId === "dsh-worker");
  assert.ok(dsh);
  assert.equal(dsh?.vendor, "dsh");
  assert.equal(dsh?.provider, "deepseek");
  assert.equal(dsh?.subtitle, "DSH");
  // Cross-engine review sink prefers an engine different from the implementers.
  const review = state.nodes.find((node) => node.id === "review");
  if (review) assert.notEqual(review.vendor, "dsh");
  assert.equal(review?.provider !== "deepseek", true);

  // No dsh job should ever be mislabelled as Codex.
  assert.equal(state.nodes.some((node) => node.vendor === "dsh" && node.provider === "openai"), false);
});

test("normalizeCockpitState exposes session, deferred completions and scorecard", () => {
  const state = normalizeCockpitState({
    priority_state: "done",
    session: { conversation_id: "conv-1", title: "退款账本重构", scoped: true },
    pending_completions_count: 1,
    pending_completions: [
      {
        id: "job-1",
        job_id: "job-1",
        task_title: "实现幂等退款入账",
        executor: "claude",
        completed_at: 1700000000,
        wake_deferred_at: 1700000100,
      },
    ],
    session_scorecard: {
      tasks_total: 3,
      tasks_completed: 2,
      tasks_running: 0,
      tasks_failed: 1,
      subagent_tokens_total: 412_000,
      subagent_cached_tokens: 300_000,
      subagent_cache_hit_rate: 0.8,
      subagent_tool_calls: 412,
      subagent_wall_ms: 90_000,
      by_executor: {
        dsh: { tasks: 1, tokens: 200_000, token_share: 48.5 },
        claude: { tasks: 1, tokens: 150_000, token_share: 36.4 },
        codex: { tasks: 1, tokens: 62_000, token_share: 15.1 },
      },
      brain_context_tokens: 83_400,
      brain_context_limit: 1_000_000,
      brain_used_pct: 8.3,
      offload_ratio: 83.2,
      offload_ratio_basis: "tokens / (tokens + brain)",
      estimated_brain_tokens_saved: 1_200_000,
      estimated_brain_tokens_saved_basis: "净新增输入 token 保守下限",
    },
  });

  assert.deepEqual(state.session, {
    conversationId: "conv-1",
    title: "退款账本重构",
    scoped: true,
    source: "none",
    pinned: false,
    unbound: false,
    openedAt: null,
    recentSessions: [],
  });
  assert.equal(state.pendingCompletionsCount, 1);
  assert.equal(state.pendingCompletions[0]?.jobId, "job-1");
  assert.equal(state.pendingCompletions[0]?.title, "实现幂等退款入账");
  assert.equal(state.scorecard.tasksTotal, 3);
  assert.equal(state.scorecard.tasksCompleted, 2);
  assert.equal(state.scorecard.subagentToolCalls, 412);
  assert.equal(state.scorecard.subagentCacheHitRate, 80);
  assert.equal(state.scorecard.offloadRatio, 83.2);
  assert.equal(state.scorecard.estimatedBrainTokensSaved, 1_200_000);
  assert.match(state.scorecard.offloadRatioBasis, /tokens/);
  assert.match(state.scorecard.estimatedBrainTokensSavedBasis, /保守下限/);
});

test("review.cross_reviewed is the only source of the cross-review label", () => {
  const sameEngine = normalizeCockpitState({
    priority_state: "done",
    dashboard: {
      jobs: [
        {
          job_id: "same-engine",
          executor: "claude",
          status: "completed",
          exit_code: 0,
          task_title: "同引擎复核",
          verification: {
            review: { status: "approved", reviewer_executor: "claude", cross_reviewed: false },
          },
        },
      ],
    },
  });
  const sameNode = sameEngine.nodes.find((node) => node.jobId === "same-engine");
  assert.equal(sameNode?.review?.crossReviewed, false);
  assert.equal(sameNode?.review?.reviewer, "Claude");
  assert.equal(sameEngine.nodes.find((node) => node.id === "review")?.title, "审查");

  const crossEngine = normalizeCockpitState({
    priority_state: "done",
    dashboard: {
      jobs: [
        {
          job_id: "cross-engine",
          executor: "claude",
          status: "completed",
          exit_code: 0,
          task_title: "跨引擎复核",
          verification: {
            review: { status: "approved", reviewer_executor: "codex", cross_reviewed: true },
          },
        },
      ],
    },
  });
  const crossNode = crossEngine.nodes.find((node) => node.jobId === "cross-engine");
  assert.equal(crossNode?.review?.crossReviewed, true);
  assert.equal(crossEngine.nodes.find((node) => node.id === "review")?.title, "跨引擎审查");
});

test("verification payload is objective evidence only, with no gate state machine", () => {
  const state = normalizeCockpitState({
    priority_state: "done",
    dashboard: {
      jobs: [
        {
          job_id: "evidence",
          executor: "codex",
          status: "completed",
          exit_code: 0,
          task_title: "客观证据",
          verification: {
            // Even if a sender still emits gate fields, the normalizer must not
            // resurface them as badges.
            gate_status: "warning",
            checks: [{ name: "tests", label: "单测", status: "warning" }],
            diff_scope: {
              files_changed: 2,
              insertions: 9,
              deletions: 3,
              outside_allowed_paths: ["docs/x.md"],
            },
          },
        },
      ],
    },
  });
  const node = state.nodes.find((candidate) => candidate.jobId === "evidence");
  assert.ok(node);
  assert.equal("gateStatus" in (node as object), false);
  assert.equal("gates" in (node as object), false);
  for (const attempt of node?.attempts ?? []) {
    assert.equal("gateStatus" in (attempt as object), false);
    assert.equal("gates" in (attempt as object), false);
  }
  assert.equal(state.lifecycle, "done");
  assert.doesNotMatch(state.pulseText, /门禁提醒/);
});

test("changes_requested review surfaces the reviewer summary, not a scope hint", () => {
  // `src/telemetry/telemetry.ts` emits `changes_requested`; `rejected` is only the
  // frontend alias. Both must carry the reviewer's own words.
  for (const status of ["changes_requested", "rejected"]) {
    const state = normalizeCockpitState({
      priority_state: "done",
      dashboard: {
        jobs: [
          {
            job_id: `impl-${status}`,
            executor: "dsh",
            status: "completed",
            exit_code: 0,
            task_title: "退款冲正",
            verification: {
              diff_scope: {
                files_changed: 1,
                insertions: 4,
                deletions: 2,
                outside_allowed_paths: [],
              },
              review: {
                status,
                reviewer_executor: "codex",
                cross_reviewed: true,
                summary: "冲正顺序反了，负数退款会重复入账。",
              },
            },
          },
        ],
      },
    });
    const node = state.nodes.find((candidate) => candidate.jobId === `impl-${status}`);
    assert.ok(node, `missing node for ${status}`);
    assert.equal(node?.review?.status, "rejected");
    // `reviewDetailText()` feeds the node activity: the reviewer's own summary
    // wins over any synthetic scope hint.
    assert.match(node?.activity ?? "", /冲正顺序反了/);
    assert.doesNotMatch(node?.activity ?? "", /改动范围超出预期目录/);
    assert.equal(node?.activity, "审查打回：冲正顺序反了，负数退款会重复入账。");
  }
});

test("changed_file_stats alone still yields real per-file additions/deletions", () => {
  const state = normalizeCockpitState({
    priority_state: "done",
    dashboard: {
      jobs: [
        {
          job_id: "stats-only",
          executor: "codex",
          status: "completed",
          exit_code: 0,
          task_title: "仅统计",
          changed_file_stats: [
            { path: "src/a.ts", additions: 12, deletions: 4 },
            { path: "src/b.ts", additions: 3, deletions: 0 },
          ],
          diff_stat: " 2 files changed, 15 insertions(+), 4 deletions(-)",
        },
      ],
    },
  });
  const files = state.nodes.find((node) => node.jobId === "stats-only")?.files ?? [];
  assert.deepEqual(files.map((file) => [file.path, file.additions, file.deletions]), [
    ["src/a.ts", 12, 4],
    ["src/b.ts", 3, 0],
  ]);
});

test("B1 pending-completion titles are HTML-escaped before innerHTML", () => {
  const markup = pendingCapsuleMarkup([
    {
      id: "xss",
      jobId: "xss",
      title: '<img src=x onerror=alert(1)>',
      executor: "dsh",
      completedAt: null,
      wakeDeferredAt: null,
    },
  ] as never);
  assert.match(markup, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(markup, /<img\s/i);
});

test("B2 frontend fallback folds retried loop-guard chains", () => {
  const state = normalizeCockpitState({
    dashboard: {
      jobs: [
        {
          job_id: "loop-root",
          status: "failed",
          loop_health: "tripped",
          timeout_reason: "loop_guard",
          created_at: 1,
          finished_at: 2,
          task_title: "loop guard",
        },
        {
          job_id: "loop-retry",
          parent_job_id: "loop-root",
          root_job_id: "loop-root",
          attempt_index: 1,
          attempt_count: 2,
          status: "completed",
          created_at: 3,
          finished_at: 4,
          task_title: "loop retry",
          verification: { review: { status: "approved" } },
        },
      ],
    },
  });
  assert.equal(state.lifecycle, "done");
  assert.equal(state.hotspot, null);
  const node = state.nodes.find((candidate) => candidate.id === "loop-root");
  assert.equal(node?.tone, "pass");
});

test("M3 per-turn newTokens is uncached input, never input minus cache reads", () => {
  const state = normalizeCockpitState({
    context: {
      turns: [
        {
          turn_number: 1,
          input_tokens: 1_000,
          cache_read_tokens: 900,
          total_prompt_tokens: 1_900,
          cache_hit_rate: 0.9,
        },
      ],
    },
  });
  assert.equal(state.context.turns[0]?.newTokens, 1_000);

  const legacy = normalizeCockpitState({
    context: {
      turns: [
        {
          turn_number: 1,
          cache_read_tokens: 900,
          total_prompt_tokens: 1_900,
          cache_hit_rate: 0.9,
        },
      ],
    },
  });
  assert.equal(legacy.context.turns[0]?.newTokens, 1_000);
});

test("M4 scorecard fallback never mixes subagent cache into the brain row", () => {
  const state = normalizeCockpitState({
    context: { total_tokens: 50_000, window_limit: 1_000_000 },
    dashboard: {
      jobs: [
        {
          job_id: "sub-only",
          status: "completed",
          telemetry: {
            input_tokens: 600,
            cached_input_tokens: 500,
            net_new_input_tokens: 100,
            total_tokens: 900,
            output_tokens: 300,
            tool_calls: 2,
          },
        },
      ],
    },
  });
  const main = state.scorecard.comparison.main;
  assert.equal(main.hasData, false);
  assert.equal(main.totalTokens, 0);
  assert.equal(main.cachedTokens, 0);
  assert.equal(main.uncachedInputTokens, 0);
  assert.equal(main.cacheHitRate, null);
  assert.equal(state.scorecard.comparison.subagents.hasData, true);
});
})();

(() => {
// Localized execution-graph run labels: no bare ×N badge remains.



function read(relative: string): string {
  const full = path.join(process.cwd(), relative);
  const content = fs.readFileSync(full, "utf8");
  if (relative.endsWith(".css")) {
    return content.replace(/@import\s+["']([^"']+)["'];/g, (_, spec: string) =>
      fs.readFileSync(path.resolve(path.dirname(full), spec), "utf8"),
    );
  }
  if (relative === "ui/src/cockpit/scorecard.ts") {
    return [
      content,
      fs.readFileSync(
        path.join(process.cwd(), "ui/src/cockpit/scorecardMath.ts"),
        "utf8",
      ),
      fs.readFileSync(
        path.join(process.cwd(), "ui/src/components/DualBarScorecard.tsx"),
        "utf8",
      ),
    ].join("\n");
  }
  const subDirs =
    relative === "ui/src/cockpit/miniTopo.ts"
      ? ["ui/src/cockpit/starmap"]
      : relative === "ui/src/cockpit/settingsView.ts"
        ? ["ui/src/cockpit/settings", "ui/src/components/settings"]
        : [];
  if (subDirs.length === 0) return content;
  const parts = subDirs.flatMap((subDir) => {
    const dirPath = path.join(process.cwd(), subDir);
    return fs
      .readdirSync(dirPath)
      .filter((entry) => entry.endsWith(".ts") || entry.endsWith(".tsx"))
      .sort()
      .map((entry) => fs.readFileSync(path.join(dirPath, entry), "utf8"));
  });
  return [content, ...parts].join("\n");
}

test("run badges and attempt pills are localized (2 runs / 2 轮)", () => {
  try {
    setLanguage("en");
    assert.equal(t("graph.runs", { n: 2 }), "2 runs");
    assert.equal(
      t("graph.runsTitle", { n: 2 }),
      "Executed in 2 rounds (including follow-up/resume runs)",
    );
    assert.equal(t("graph.runLabel", { n: 2 }), "Run 2");
    assert.equal(t("popover.attempt", { n: 2 }), "Run 2");

    setLanguage("zh");
    assert.equal(t("graph.runs", { n: 2 }), "2 轮");
    assert.equal(t("graph.runsTitle", { n: 2 }), "共执行 2 轮（含续跑/修复）");
    assert.equal(t("graph.runLabel", { n: 2 }), "第 2 轮");
    assert.equal(t("popover.attempt", { n: 2 }), "第 2 轮");
  } finally {
    setLanguage("zh");
  }
});

test("execution graph and star map use clear labels, never an unexplained ×N", () => {
  const graph = read("ui/src/cockpit/gitGraphView.ts");
  const topo = read("ui/src/cockpit/miniTopo.ts");
  for (const source of [graph, topo]) {
    assert.doesNotMatch(source, /×\$\{[^}]*attempt/i);
    assert.doesNotMatch(source, /`[^`]*×\$\{[^}]*\}[^`]*`/);
  }
  assert.match(graph, /graph\.runs/);
  assert.match(graph, /graph\.runsTitle/);
  assert.match(graph, /graph\.runLabel/);
  assert.match(topo, /graph\.runsTitle/);
  assert.match(topo, /graph\.runs/);
  // The 12px SVG dot does not carry a redundant micro-label.
  assert.doesNotMatch(graph, /gi-lane-attempt/);
});

function pendingItem(id: string, title: string): CockpitPendingCompletion {
  return {
    id,
    jobId: id,
    title,
    executor: "codex",
    completedAt: null,
    wakeDeferredAt: null,
  };
}

test("Star Map pending capsule is prominent, localized, and multi-item actionable", () => {
  try {
    setLanguage("en");
    const single = pendingCapsuleMarkup([pendingItem("a", "Fix the ledger")]);
    assert.match(single, /1 completed · awaiting action/);
    assert.match(single, /Fix the ledger/);
    assert.match(single, /Report to Brain/);
    assert.match(single, /data-pending-act="dismiss"/);
    assert.match(single, /data-star-pending-card/);

    const many = pendingCapsuleMarkup(
      [pendingItem("a", "Fix <b>ledger</b>"), pendingItem("b", "Verify refunds")],
      { expanded: true },
    );
    assert.match(many, /2 completed · awaiting action/);
    assert.match(many, /Fix &lt;b&gt;ledger&lt;\/b&gt;/);
    assert.match(many, /Verify refunds/);
    assert.match(many, /Report all/);
    assert.match(many, /Dismiss all/);
    assert.match(many, /data-pending-all="1"/);
    assert.match(many, /data-pending-act="report"/);
    assert.match(many, /data-pending-act="dismiss"/);

    setLanguage("zh");
    const zh = pendingCapsuleMarkup([pendingItem("a", "修复账本"), pendingItem("b", "复核退款")], {
      expanded: true,
    });
    assert.match(zh, /2 项已完成待处理/);
    assert.match(zh, /全部汇报/);
    assert.match(zh, /全部忽略/);
  } finally {
    setLanguage("zh");
  }
});

test("single-item capsule uses a two-row layout so text never hits the buttons", () => {
  try {
    setLanguage("en");
    const markup = pendingCapsuleMarkup([pendingItem("a", "Fix the ledger")]);
    // Dedicated single-item two-row structure: head (bell + summary + ×) then
    // body (title + Report). A one-row bar would let the summary text slide
    // under the Report pill at ~325px.
    assert.match(markup, /class="gi-star-pending is-single"/);
    assert.match(markup, /gi-star-pending-single-head/);
    assert.match(markup, /gi-star-pending-single-body/);
    const head = markup.slice(markup.indexOf("gi-star-pending-single-head"));
    const body = markup.slice(markup.indexOf("gi-star-pending-single-body"));
    // Row 1 owns the dismiss ×, row 2 owns the Report button — never both in
    // one shared flex line.
    assert.match(head.slice(0, head.indexOf("gi-star-pending-single-body")), /data-pending-act="dismiss"/);
    assert.doesNotMatch(head.slice(0, head.indexOf("gi-star-pending-single-body")), /data-pending-act="report"/);
    assert.match(body, /data-pending-act="report"/);
    assert.doesNotMatch(head, /gi-star-pending-actions/);
    assert.match(markup, /1 completed · awaiting action/);
    assert.match(markup, /Fix the ledger/);

    // Multi-item mode keeps its compact toggle row (no single wrapper).
    const many = pendingCapsuleMarkup([pendingItem("a", "A"), pendingItem("b", "B")]);
    assert.match(many, /class="gi-star-pending is-multi"/);
    assert.doesNotMatch(many, /gi-star-pending-single-head/);
    assert.match(many, /data-pending-toggle/);

    // The narrow-width contract is enforced in CSS: the copy columns truncate
    // and the action buttons never shrink.
    const css = read("ui/src/cockpit/cockpit.css");
    assert.match(css, /\.gi-star-pending-single-head,\s*\n\.gi-star-pending-single-body \{[\s\S]*?min-width: 0/);
    assert.match(
      css,
      /\.gi-star-pending-single \.gi-star-pending-title \{[\s\S]*?min-width: 0;[\s\S]*?text-overflow: ellipsis;[\s\S]*?white-space: nowrap/,
    );
    assert.match(
      css,
      /\.gi-star-pending-single \.gi-star-pending-name \{[\s\S]*?min-width: 0;[\s\S]*?text-overflow: ellipsis;[\s\S]*?white-space: nowrap/,
    );
    assert.match(
      css,
      /\.gi-star-pending-single \.gi-star-pending-dismiss,\s*\n\.gi-star-pending-single \.gi-star-pending-report \{[\s\S]*?flex: 0 0 auto;[\s\S]*?white-space: nowrap/,
    );
  } finally {
    setLanguage("zh");
  }
});
})();

(() => {
// Cockpit UX polish (#1-#7) and get_task_details slimming (#8).
/// <reference lib="dom" />



function tmp(prefix = "brawn-polish-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

function git(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
}

function initRepo(): string {
  const root = tmp("brawn-polish-repo-");
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(root, "tracked.txt"), "one\n", "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "init"]);
  return root;
}

/* ------------------------------------------------------------------ *
 * #2 per-file diff stats
 * ------------------------------------------------------------------ */

test("#2 git diff summary exposes per-file numstat additions/deletions", () => {
  const repo = initRepo();
  try {
    fs.writeFileSync(path.join(repo, "tracked.txt"), "one\ntwo\nthree\n", "utf8");
    fs.writeFileSync(path.join(repo, "fresh.txt"), "a\nb\n", "utf8");
    const summary = getDiffSummary(repo, false);
    const stats = new Map((summary.changed_file_stats ?? []).map((entry) => [entry.path, entry]));
    assert.deepEqual(stats.get("tracked.txt"), { path: "tracked.txt", additions: 2, deletions: 0 });
    assert.deepEqual(stats.get("fresh.txt"), { path: "fresh.txt", additions: 2, deletions: 0 });
  } finally {
    cleanup(repo);
  }
});

test("#2 cockpit nodes merge changed_file_stats and diff_stat fallbacks into files", () => {
  const fromStats = normalizeCockpitState({
    priority_state: "done",
    dashboard: {
      capabilities: { dsh: true, claude: true, codex: true, agentapi: true },
      jobs: [
        {
          job_id: "stats-job",
          executor: "codex",
          role: "implementer",
          status: "completed",
          exit_code: 0,
          task_title: "统计改动",
          changed_files: [" M src/app.ts", "?? src/new.ts"],
          changed_file_stats: [
            { path: "src/app.ts", additions: 7, deletions: 3 },
            { path: "src/new.ts", additions: 12, deletions: 0 },
          ],
          diff_stat: " src/app.ts | 10 +++++---",
        },
      ],
    },
  });
  const files = fromStats.nodes.find((node) => node.jobId === "stats-job")?.files ?? [];
  const byPath = new Map(files.map((file) => [file.path, file]));
  assert.deepEqual(byPath.get("src/app.ts"), { path: "src/app.ts", additions: 7, deletions: 3, outside: false });
  assert.deepEqual(byPath.get("src/new.ts"), { path: "src/new.ts", additions: 12, deletions: 0, outside: false });

  // No changed_file_stats: parse the `--stat` body instead of showing +0 -0.
  const fromStat = normalizeCockpitState({
    priority_state: "done",
    dashboard: {
      jobs: [
        {
          job_id: "stat-job",
          executor: "codex",
          status: "completed",
          changed_files: [" M docs/readme.md"],
          diff_stat: " docs/readme.md | 9 +++++++--",
        },
      ],
    },
  });
  const parsed = fromStat.nodes.find((node) => node.jobId === "stat-job")?.files[0];
  assert.equal(parsed?.path, "docs/readme.md");
  assert.equal(parsed?.additions, 7);
  assert.equal(parsed?.deletions, 2);
});

/* ------------------------------------------------------------------ *
 * #1 benign stderr folding
 * ------------------------------------------------------------------ */

test("#1 benign CLI stderr noise is folded only for successful jobs", () => {
  const lines = [
    "codex_core::tools::router: error=unsupported call: update_plan",
    "codex_core::tools::router: error=failed to parse function arguments",
    "[claude-code:unrecognized_model] using fallback",
    "real failure detail",
  ];
  assert.deepEqual(filterBenignLogLines(lines, true), ["real failure detail"]);
  assert.deepEqual(filterBenignLogLines(lines, false), lines);

  const state = normalizeCockpitState({
    priority_state: "done",
    dashboard: {
      jobs: [
        {
          job_id: "ok-job",
          status: "completed",
          exit_code: 0,
          stderr_tail: lines.join("\n"),
        },
      ],
    },
  });
  const node = state.nodes.find((candidate) => candidate.jobId === "ok-job");
  assert.deepEqual(node?.logTail, ["real failure detail"]);
});

/* ------------------------------------------------------------------ *
 * #3 stall vs out-of-scope evidence
 * ------------------------------------------------------------------ */

test("#3 out-of-scope diff stays informational evidence, never a gate badge", () => {
  const state = normalizeCockpitState({
    dashboard: {
      jobs: [
        {
          job_id: "scope-warn",
          executor: "codex",
          status: "completed",
          exit_code: 0,
          idle_sec: 0,
          idle_state: "warn",
          orb_state: "completed",
          task_title: "改动范围越界",
          verification: {
            diff_scope: {
              files_changed: 1,
              insertions: 4,
              deletions: 0,
              outside_allowed_paths: ["docs/x.md"],
            },
          },
        },
      ],
    },
  });
  // A completed, exit-0 job is `done`. Paths outside `allowed_paths` are
  // reported as evidence only; they never manufacture a warning badge or a
  // gate-pill state machine.
  assert.equal(state.lifecycle, "done");
  assert.doesNotMatch(state.pulseText, /门禁提醒|验收未通过/);
  assert.doesNotMatch(state.pulseTip, /0 秒|没有新的输出/);

  const node = state.nodes.find((candidate) => candidate.jobId === "scope-warn");
  assert.equal(node?.tone, "pass");
  assert.equal(node?.pill, "✓ 已通过");
  // No residual gate fields survive on the normalized payload.
  assert.equal("gateStatus" in (node as any), false);
  assert.equal("gates" in (node as any), false);
  assert.doesNotMatch(node?.activity ?? "", /门禁提醒|验收未通过/);
  assert.doesNotMatch(node?.activity ?? "", /没有新的输出/);
});

test("#3 a finished job can never render a stall tip even with idle fields set", () => {
  const state = normalizeCockpitState({
    priority_state: "done",
    dashboard: {
      jobs: [
        {
          job_id: "done-idle",
          status: "completed",
          exit_code: 0,
          idle_sec: 0,
          idle_state: "stalled",
          orb_state: "completed",
          task_title: "已完成",
        },
      ],
    },
  });
  assert.equal(state.lifecycle, "done");
  const node = state.nodes.find((candidate) => candidate.jobId === "done-idle");
  assert.ok(node);
  assert.doesNotMatch(`${node?.pill} ${node?.activity}`, /没有新的输出|卡顿/);
});

/* ------------------------------------------------------------------ *
 * #6 brain standby + live timer helpers
 * ------------------------------------------------------------------ */

test("#6 AGY brain stays calm/queued while workers are running", () => {
  const state = normalizeCockpitState({
    priority_state: "running",
    dashboard: {
      jobs: [
        {
          job_id: "worker-run",
          executor: "codex",
          status: "running",
          orb_state: "executing",
          task_title: "执行中",
        },
      ],
    },
  });
  const brain = state.nodes.find((node) => node.id === "brain");
  assert.equal(brain?.orbState, "queued");
  assert.equal(brain?.tone, "queued");
  assert.equal(brain?.pill, "等待汇报 · 0 Token");

  // Provided topology payloads get the same calm standby treatment.
  const provided = normalizeCockpitState({
    priority_state: "running",
    topology: {
      nodes: [
        { id: "brain", kind: "brain", orb_state: "thinking", activity: "调度中", status: "running" },
        { id: "w", kind: "worker", job_id: "w", status: "running", orb_state: "executing" },
      ],
    },
    dashboard: { jobs: [{ job_id: "w", executor: "codex", status: "running", task_title: "W" }] },
  });
  const providedBrain = provided.nodes.find((node) => node.id === "brain");
  assert.equal(providedBrain?.orbState, "queued");
  assert.equal(providedBrain?.tone, "queued");
  assert.equal(providedBrain?.pill, "等待汇报 · 0 Token");
});

function readSource(relative: string): string {
  const full = path.join(process.cwd(), relative);
  const content = fs.readFileSync(full, "utf8");
  if (relative === "ui/src/cockpit/scorecard.ts") {
    return [
      content,
      fs.readFileSync(
        path.join(process.cwd(), "ui/src/cockpit/scorecardMath.ts"),
        "utf8",
      ),
      fs.readFileSync(
        path.join(process.cwd(), "ui/src/components/DualBarScorecard.tsx"),
        "utf8",
      ),
    ].join("\n");
  }
  const subDirs =
    relative === "ui/src/cockpit/miniTopo.ts"
      ? ["ui/src/cockpit/starmap"]
      : relative === "ui/src/cockpit/settingsView.ts"
        ? ["ui/src/cockpit/settings", "ui/src/components/settings"]
        : [];
  if (subDirs.length === 0) return content;
  const parts = subDirs.flatMap((subDir) => {
    const dirPath = path.join(process.cwd(), subDir);
    return fs
      .readdirSync(dirPath)
      .filter((entry) => entry.endsWith(".ts") || entry.endsWith(".tsx"))
      .sort()
      .map((entry) => fs.readFileSync(path.join(dirPath, entry), "utf8"));
  });
  return [content, ...parts].join("\n");
}

test("#6 elapsed timer formatting and live detection", () => {
  assert.equal(formatElapsed(0), "00:00");
  assert.equal(formatElapsed(65), "01:05");
  assert.equal(formatElapsed(3725), "1:02:05");
  assert.equal(isLiveNode({ status: "running", tone: "run" }), true);
  assert.equal(isLiveNode({ status: "completed", tone: "pass" }), false);

  // The per-agent timer is rendered on every worker and ticks client-side.
  const topo = readSource("ui/src/cockpit/miniTopo.ts");
  assert.match(topo, /data-star-timer/);
  assert.match(topo, /setInterval\(\(\) => this\.tickTimers\(\), 1000\)/);
  assert.match(topo, /clearInterval\(this\.timerInterval\)/);
  assert.doesNotMatch(topo, /scrollIntoView/);
});

/* ------------------------------------------------------------------ *
 * #4 / #5 / #7 copy, quota card, and collapsed context drawer
 * ------------------------------------------------------------------ */

test("#4 takeover copy exists for the graph while the hover popover stays read-only", () => {
  assert.equal(TAKEOVER_LABEL, "交由大脑修复");
  assert.match(TAKEOVER_TITLE, /AGY 主大脑/);
  const topo = readSource("ui/src/cockpit/miniTopo.ts");
  assert.doesNotMatch(topo, /data-pop-takeover|data-pop-dismiss|data-pop-pin/);
  assert.match(topo, /failureBannerMarkup\(node, "popover"\)/);
});

test("#5 the legacy standalone monitor surface stays retired", () => {
  // The orphaned Context & Usage view (and its unreachable settings drawer) was
  // deleted; telemetry is rendered by the Cockpit's Brain Orb.
  assert.equal(
    fs.existsSync(path.join(process.cwd(), "ui/src/monitorView.ts")),
    false,
    "ui/src/monitorView.ts must stay retired",
  );
  const cockpit = fs.readFileSync(path.join(process.cwd(), "ui/src/cockpit/cockpitView.ts"), "utf8");
  assert.doesNotMatch(cockpit, /USAGE_ALLOCATION_IN_EMBEDDED_COCKPIT/);
});

test("#7 the standalone Context card is gone; telemetry lives on the Brain Orb", () => {
  assert.equal(CONTEXT_DRAWER_DEFAULT_OPEN, false);
  const view = fs.readFileSync(path.join(process.cwd(), "ui/src/cockpit/cockpitView.ts"), "utf8");
  assert.doesNotMatch(view, /data-page-monitor/);
  assert.doesNotMatch(view, /data-ctx-chip/);
  const topo = readSource("ui/src/cockpit/miniTopo.ts");
  assert.match(topo, /gi-context-arc/);
  assert.match(topo, /data-context-badge/);
  assert.match(topo, /data-context-ttl/);
  assert.match(topo, /contextPopoverHtml/);
  const i18n =
    fs.readFileSync(path.join(process.cwd(), "ui/src/i18n/zh.ts"), "utf8") +
    fs.readFileSync(path.join(process.cwd(), "ui/src/i18n/en.ts"), "utf8");
  assert.match(i18n, /上下文已过预警线/);
  assert.match(i18n, /\/compact/);
});

/* ------------------------------------------------------------------ *
 * #8 get_task_details slimming + byte caps
 * ------------------------------------------------------------------ */

function makeJob(manager: JobManager, jobId: string, meta: Record<string, unknown>, stdout: string, stderr = ""): void {
  const jobDir = path.join(manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, "stdout.log"), stdout, "utf8");
  fs.writeFileSync(path.join(jobDir, "stderr.log"), stderr, "utf8");
  manager._save_meta({
    job_id: jobId,
    executor: "codex",
    role: "implementer",
    mode: "read_only",
    created_at: Date.now() / 1000,
    finished_at: Date.now() / 1000,
    exit_code: 0,
    stdout_path: path.join(jobDir, "stdout.log"),
    stderr_path: path.join(jobDir, "stderr.log"),
    last_msg_path: path.join(jobDir, "last_message.md"),
    ...meta,
  });
}

test("#8 get_task_details omits logs by default and caps them when requested", () => {
  const stateDir = tmp();
  try {
    const manager = new JobManager(stateDir);
    const huge = "X".repeat(20_000);
    const lines = Array.from({ length: 40 }, (_, index) => `{"event":${index},"payload":"${huge}"}`);
    makeJob(manager, "big-log", { status: "completed", exit_code: 0 }, lines.join("\n") + "\n");

    const compact = manager.getTaskDetails("big-log");
    assert.equal(compact.stdout_tail, "");
    assert.equal(compact.stderr_tail, "");
    const compactBytes = Buffer.byteLength(JSON.stringify(compact), "utf8");
    assert.ok(compactBytes < 6_000, `default payload should stay compact, got ${compactBytes} bytes`);

    const withLogs = manager.getTaskDetails("big-log", { includeLogs: true });
    assert.ok(withLogs.stdout_tail.length > 0);
    assert.equal(withLogs.stdout_tail_truncated, true);
    assert.ok(Buffer.byteLength(withLogs.stdout_tail, "utf8") <= 8 * 1024 + 64);
    for (const line of String(withLogs.stdout_tail).split(/\r?\n/)) {
      assert.ok(line.length <= 640, `log line should be clipped, got ${line.length}`);
    }

    // Explicit log_tail_lines also opts in.
    const explicit = manager.getTaskDetails("big-log", { logTailLines: 3 });
    assert.ok(String(explicit.stdout_tail).length > 0);
    assert.ok(Buffer.byteLength(String(explicit.stdout_tail), "utf8") <= 8 * 1024 + 64);
  } finally {
    cleanup(stateDir);
  }
});

test("#8 stderr hint only appears by default for failed jobs", () => {
  const stateDir = tmp();
  try {
    const manager = new JobManager(stateDir);
    makeJob(manager, "ok", { status: "completed", exit_code: 0 }, "out\n", "codex_core::tools::router: error=unsupported call: update_plan\n");
    makeJob(manager, "bad", { status: "failed", exit_code: 1 }, "out\n", "real failure\n");

    const ok = manager.getTaskDetails("ok");
    assert.equal(ok.stderr_tail, "");

    const bad = manager.getTaskDetails("bad");
    assert.equal(bad.stdout_tail, "");
    assert.match(String(bad.stderr_tail), /real failure/);
  } finally {
    cleanup(stateDir);
  }
});

test("#8 inspect_task schema documents include_logs default false", () => {
  const tool = TOOL_DEFINITIONS.find((entry) => entry.name === "inspect_task");
  assert.ok(tool);
  const props = (tool as Record<string, any>).inputSchema.properties;
  assert.equal(props.include_logs.type, "boolean");
  assert.equal(props.include_logs.default, false);
  assert.equal(props.log_tail_lines.default, 0);
});

/* ------------------------------------------------------------------ *
 * Unified session cockpit: topbar, scorecard, inbox, card hierarchy
 * ------------------------------------------------------------------ */


test("#9 orb labels shorten CJK/ASCII titles and keep the full title in tooltips", () => {
  assert.equal(shortNodeTitle("Claude · 实现幂等退款入账与冲正"), "实现幂等退款…");
  assert.equal(shortNodeTitle("Implement idempotent refund ledger", 7, 12), "Implement i…");
  assert.equal(shortNodeTitle("短标题"), "短标题");
  const topo = readSource("ui/src/cockpit/miniTopo.ts");
  assert.match(topo, /gi-star-title/);
  assert.match(topo, /refs\.title\.title = node\.title/);
  assert.match(topo, /nodePopoverHtml/);
});

test("#9 floating popover is a read-only conclusion-first preview", () => {
  const topo = readSource("ui/src/cockpit/miniTopo.ts");
  const summary = topo.indexOf("gi-pop-summary");
  const files = topo.indexOf("gi-pop-files-summary");
  assert.ok(summary >= 0 && files > summary, "read-only file summary must follow the conclusion");
  assert.doesNotMatch(topo, /gi-pop-actions|data-pop-files-toggle|private filesOpen = false/);
  assert.match(topo, /popover\.noFiles/);
  assert.match(topo, /contextPopoverHtml/);
});

test("#9 Star Map renders the full settled gem grid with no collapse pill", () => {
  const topo = readSource("ui/src/cockpit/miniTopo.ts");
  assert.doesNotMatch(topo, /data-topo-list/);
  assert.doesNotMatch(topo, /syncTaskList/);
  assert.match(topo, /data-star-gems/);
  assert.doesNotMatch(topo, /data-star-cluster/);
  assert.doesNotMatch(topo, /STAR_MAX_INDIVIDUAL_GEMS/);
  assert.match(topo, /data-star-settled-open/);
  assert.match(topo, /justSettled/);
});

test("#9 cockpit renders the dual-bar scorecard and Star Map pending capsule", () => {
  const view = fs.readFileSync(path.join(process.cwd(), "ui/src/cockpit/cockpitView.ts"), "utf8");
  assert.match(view, /data-page-scorecard/);
  assert.match(view, /renderDualBarScorecard/);
  const scorecard = readSource("ui/src/cockpit/scorecard.ts");
  assert.match(scorecard, /scaleMax/);
  assert.match(scorecard, /gi-dual-cached/);
  assert.match(scorecard, /gi-dual-net/);
  // Pending actions live in the Star Map, not a bottom-of-page inbox.
  assert.doesNotMatch(view, /data-page-pending/);
  assert.match(view, /onReportPending/);
  assert.match(view, /onDismissPending/);
  const topo = readSource("ui/src/cockpit/miniTopo.ts");
  assert.match(topo, /data-star-pending/);
  assert.match(topo, /pendingCapsuleMarkup/);
  assert.match(topo, /data-pending-act="report"/);
  assert.match(topo, /data-pending-act="dismiss"/);
  assert.match(topo, /has-pending/);

  const adapter = fs.readFileSync(path.join(process.cwd(), "ui/src/cockpit/httpAdapter.ts"), "utf8");
  assert.match(adapter, /"report-pending"/);
  assert.match(adapter, /"dismiss-pending"/);
  assert.match(adapter, /scope: scope\.scope \?\? "session"/);
});

test("#9 settings groups replace granularity control and only one gear exists in the panel", () => {
  const settings = readSource("ui/src/cockpit/settingsView.ts");
  assert.doesNotMatch(settings, /data-gran-opt/);
  assert.match(settings, /data-settings-group/);
  const side = fs.readFileSync(path.join(process.cwd(), "ui/src/sidePanel.ts"), "utf8");
  assert.match(side, /data-side-settings/);
  assert.match(side, /data-session-title/);
  assert.doesNotMatch(side, /data-cockpit-view="star"|data-cockpit-view="graph"/);
  assert.doesNotMatch(side, /side-view-toggle|data-side-live/);
  assert.doesNotMatch(side, /data-project-select/);
  assert.doesNotMatch(side, /data-batch-select/);
  assert.doesNotMatch(side, /data-toggle-cockpit/);
  assert.doesNotMatch(side, /data-side-executors/);
  assert.doesNotMatch(side, /⇄/);
  assert.doesNotMatch(side, /currentView|setEmbeddedView|is-embedded-nodes/);
});

test("#9 context health color follows usage only and reuses one icon", () => {
  assert.equal(contextTone(8.3), "");
  assert.equal(contextTone(59.9), "");
  assert.equal(contextTone(60), "warn");
  assert.equal(contextTone(79.9), "warn");
  assert.equal(contextTone(80.1), "bad");
  const view = fs.readFileSync(path.join(process.cwd(), "ui/src/cockpit/cockpitView.ts"), "utf8");
  assert.match(view, /function contextTone\(usedPct: number\)/);
  assert.match(view, /if \(usedPct > 80\) return "bad"/);
  assert.match(view, /if \(usedPct >= 60\) return "warn"/);
  const topo = readSource("ui/src/cockpit/miniTopo.ts");
  assert.match(topo, /dataset\.contextTone/);
  assert.doesNotMatch(topo, /cacheHit !== null && context\.cacheHit < 60/);
});

test("#9 review copy only says 跨审 when cross_reviewed is true", () => {
  const topo = readSource("ui/src/cockpit/miniTopo.ts");
  assert.match(topo, /node\.review\.crossReviewed \?/);
  const i18n =
    fs.readFileSync(path.join(process.cwd(), "ui/src/i18n/zh.ts"), "utf8") +
    fs.readFileSync(path.join(process.cwd(), "ui/src/i18n/en.ts"), "utf8");
  assert.match(i18n, /"status\.crossApproved": "跨审通过"/);
  assert.match(i18n, /"status\.crossRejected": "跨审打回"/);
  const contract = fs.readFileSync(path.join(process.cwd(), "ui/src/cockpit/cockpitContract.ts"), "utf8");
  assert.match(contract, /crossReviewed: job\.review\.crossReviewed === true/);
});
})();
