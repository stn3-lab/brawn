import { test } from "vitest";
import {
  normalizeCockpitState,
  normalizeHostCapabilities,
  resolveHostCapabilities,
  resolveHostId,
  filterBenignLogLines,
} from "./cockpitContract";
import type {
  CockpitPendingCompletion,
} from "./cockpitContract";
import assert from "node:assert/strict";
import {
  shortNodeTitle,
  formatElapsed,
  isLiveNode,
  syntheticBrain,
} from "./miniTopo";
import { starTierFor } from "./topoLayout";
import { resolveOrbFamily } from "../orbFamily";
import {
  createHappyDom,
  h,
  render,
  renderPendingCapsuleHtml as pendingCapsuleMarkup,
} from "../../../tests/helpers/happyDom";
import { DualBarScorecard } from "../components/DualBarScorecard";
import { ContextPopover } from "../components/starmap/NodePopover";
import { PendingCapsule } from "../components/starmap/PendingCapsule";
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
} from "../components/CockpitView";
import { getDiffSummary } from "../../../src/jobs/git_ops";
import { JobManager } from "../../../src/jobs/manager";
import { TOOL_DEFINITIONS } from "../../../src/mcp/tools";
import { rmWithRetry } from "../../../src/shared/utils";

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
        buckets: [
          { key: "system_prompt", label: "系统提示", tokens: 4_000, pct: 0.4 },
          { key: "system_tools", label: "系统工具", tokens: 1_000, pct: 40 },
        ],
      },
    });

    assert.equal(state.context.usedPct, usedPct);
    assert.equal(state.context.buckets.find((bucket) => bucket.key === "system_prompt")?.pct, 0.4);
    assert.equal(state.context.buckets.find((bucket) => bucket.key === "system_tools")?.pct, 40);
  }
});

test("normalizeCockpitState exposes CLI capabilities", () => {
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

  const dshOnly = normalizeCockpitState({
    lifecycle: "idle",
    capabilities: { dsh: true, claude: false, codex: false, agentapi: false },
  });
  assert.equal(dshOnly.capabilities.dsh, true);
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

test("B1 pending-completion titles are HTML-escaped before innerHTML", async () => {
  const { host, cleanup } = createHappyDom();
  try {
    render(
      h(PendingCapsule, {
        items: [
          {
            id: "xss",
            jobId: "xss",
            title: "<img src=x onerror=alert(1)>",
            executor: "dsh",
            completedAt: null,
            wakeDeferredAt: null,
          },
        ] as never,
      }),
      host,
    );
    assert.equal(host.querySelector("img"), null);
    assert.equal(
      host.querySelector(".gi-star-pending-name")?.textContent,
      "<img src=x onerror=alert(1)>",
    );
    assert.match(host.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  } finally {
    render(null, host);
    await cleanup();
  }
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
  const node = state.nodes.find((candidate) => candidate.id === "loop-root");
  assert.equal(node?.tone, "pass");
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

test("contract parity: context tokens, logs, chain-attempt hydration, folded logTail, and 20 recent sessions", () => {
  // 1. Prefer total_used_tokens over total_tokens.
  const ctxState = normalizeCockpitState({
    context: { total_used_tokens: 42_000, total_tokens: 10_000, window_limit: 512_000 },
  });
  assert.equal(ctxState.context.tokens, 42_000);
  assert.equal(ctxState.context.totalUsedTokens, 42_000);

  // 2. Hydrate logTail from logs.stdout / logs.stderr even when entry.logs is empty.
  const logState = normalizeCockpitState({
    topology: {
      nodes: [{ id: "job-log", kind: "worker", job_id: "job-log", status: "failed", logs: {} }],
    },
    dashboard: {
      jobs: [{ job_id: "job-log", status: "failed", logs: { stdout: ["line-out"], stderr: ["line-err"] } }],
    },
  });
  assert.deepEqual(logState.nodes.find((n) => n.id === "job-log")?.logTail, ["line-out", "line-err"]);

  // 3. Folded duplicate topology nodes preserve logTail from the latest attempt.
  const foldedState = normalizeCockpitState({
    dashboard: {
      jobs: [
        { job_id: "f-root", status: "failed", created_at: 1, logs: { stderr: ["attempt-1-err"] } },
        { job_id: "f-retry", parent_job_id: "f-root", root_job_id: "f-root", status: "failed", created_at: 2 },
      ],
    },
    topology: {
      nodes: [
        { id: "f-root", kind: "worker", job_id: "f-root", status: "failed", attempts: [{ job_id: "f-root", attempt_index: 0, status: "failed", log_tail: ["attempt-1-err"] }] },
        { id: "f-retry", kind: "worker", job_id: "f-retry", status: "failed", attempts: [{ job_id: "f-retry", attempt_index: 1, status: "failed", log_tail: ["attempt-2-err"] }] },
      ],
    },
  });
  assert.deepEqual(foldedState.nodes.find((n) => n.id === "f-root")?.logTail, ["attempt-2-err"]);

  // 4. chain.attempts fallback hydrates omitted duplicated fields on the latest attempt from parent node.
  const chainState = normalizeCockpitState({
    dashboard: {
      jobs: [
        { job_id: "c-root", status: "failed", created_at: 1 },
        { job_id: "c-retry", parent_job_id: "c-root", root_job_id: "c-root", status: "completed", created_at: 2 },
      ],
    },
    topology: {
      nodes: [
        {
          id: "c-root",
          kind: "worker",
          job_id: "c-retry",
          status: "completed",
          summary_excerpt: "Parent summary",
          diff_stat: "1 file changed",
          changed_files: ["src/a.ts"],
          review: { status: "approved", reviewer_executor: "codex", cross_reviewed: true },
          attempts: [],
        },
      ],
    },
  });
  const latestAttempt = chainState.nodes.find((n) => n.id === "c-root")?.attempts[1];
  assert.equal(latestAttempt?.summary, "Parent summary");
  assert.equal(latestAttempt?.diffStat, "1 file changed");
  assert.deepEqual(latestAttempt?.files.map((f) => f.path), ["src/a.ts"]);
  assert.equal(latestAttempt?.review?.status, "approved");

  // 5. recent_sessions preserves up to 20 entries.
  const recent = Array.from({ length: 25 }, (_, i) => ({ conversation_id: `conv-${i}`, title: `S${i}`, updated_at: i }));
  const sessState = normalizeCockpitState({ session: { recent_sessions: recent } });
  assert.equal(sessState.session.recentSessions.length, 20);
  assert.equal(sessState.session.recentSessions[19]?.conversationId, "conv-19");
});
})();

(() => {
// Localized execution-graph run labels: no bare ×N badge remains.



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
    assert.match(single, />Report</);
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
  for (const dir of dirs) rmWithRetry(dir);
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

test("#2 git diff summary exposes per-file numstat additions/deletions", async () => {
  const repo = initRepo();
  try {
    fs.writeFileSync(path.join(repo, "tracked.txt"), "one\ntwo\nthree\n", "utf8");
    fs.writeFileSync(path.join(repo, "fresh.txt"), "a\nb\n", "utf8");
    const summary = await getDiffSummary(repo, false);
    const stats = new Map((summary.changed_file_stats ?? []).map((entry) => [entry.path, entry]));
    assert.deepEqual(stats.get("tracked.txt"), { path: "tracked.txt", additions: 2, deletions: 0 });
    assert.deepEqual(stats.get("fresh.txt"), { path: "fresh.txt", additions: 2, deletions: 0 });
  } finally {
    cleanup(repo);
  }
});

test("#2 cockpit nodes merge structured changed_file_stats into files without ASCII diff_stat estimation", () => {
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

  // Without structured changed_file_stats, do not fabricate line counts from ASCII +/- bars.
  const withoutStats = normalizeCockpitState({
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
  const uncounted = withoutStats.nodes.find((node) => node.jobId === "stat-job")?.files[0];
  assert.equal(uncounted?.path, "docs/readme.md");
  assert.equal(uncounted?.additions, 0);
  assert.equal(uncounted?.deletions, 0);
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

test("#6 elapsed timer formatting and live detection", () => {
  assert.equal(formatElapsed(0), "00:00");
  assert.equal(formatElapsed(65), "01:05");
  assert.equal(formatElapsed(3725), "1:02:05");
  assert.equal(isLiveNode({ status: "running", tone: "run" }), true);
  assert.equal(isLiveNode({ status: "completed", tone: "pass" }), false);
});

/* ------------------------------------------------------------------ *
 * #7 collapsed context drawer
 * ------------------------------------------------------------------ */

test("#7 context drawer defaults to closed", () => {
  assert.equal(CONTEXT_DRAWER_DEFAULT_OPEN, false);
});

/* ------------------------------------------------------------------ *
 * #8 get_task_details slimming + byte caps
 * ------------------------------------------------------------------ */

function makeJob(manager: JobManager, jobId: string, meta: Record<string, unknown>, stdout: string, stderr = ""): void {
  const jobDir = path.join(manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, "stdout.log"), stdout, "utf8");
  fs.writeFileSync(path.join(jobDir, "stderr.log"), stderr, "utf8");
  manager.saveMeta({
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

test("#8 get_task_details omits logs by default and caps them when requested", async () => {
  const stateDir = tmp();
  try {
    const manager = new JobManager(stateDir);
    const huge = "X".repeat(20_000);
    const lines = Array.from({ length: 40 }, (_, index) => `{"event":${index},"payload":"${huge}"}`);
    makeJob(manager, "big-log", { status: "completed", exit_code: 0 }, lines.join("\n") + "\n");

    const compact = await manager.getTaskDetails("big-log");
    assert.equal(compact.stdout_tail, "");
    assert.equal(compact.stderr_tail, "");
    const compactBytes = Buffer.byteLength(JSON.stringify(compact), "utf8");
    assert.ok(compactBytes < 6_000, `default payload should stay compact, got ${compactBytes} bytes`);

    const withLogs = await manager.getTaskDetails("big-log", { includeLogs: true });
    assert.ok(withLogs.stdout_tail.length > 0);
    assert.equal(withLogs.stdout_tail_truncated, true);
    assert.ok(Buffer.byteLength(withLogs.stdout_tail, "utf8") <= 8 * 1024 + 64);
    for (const line of String(withLogs.stdout_tail).split(/\r?\n/)) {
      assert.ok(line.length <= 640, `log line should be clipped, got ${line.length}`);
    }

    // Explicit log_tail_lines also opts in.
    const explicit = await manager.getTaskDetails("big-log", { logTailLines: 3 });
    assert.ok(String(explicit.stdout_tail).length > 0);
    assert.ok(Buffer.byteLength(String(explicit.stdout_tail), "utf8") <= 8 * 1024 + 64);
  } finally {
    cleanup(stateDir);
  }
});

test("#8 stderr hint only appears by default for failed jobs", async () => {
  const stateDir = tmp();
  try {
    const manager = new JobManager(stateDir);
    makeJob(manager, "ok", { status: "completed", exit_code: 0 }, "out\n", "codex_core::tools::router: error=unsupported call: update_plan\n");
    makeJob(manager, "bad", { status: "failed", exit_code: 1 }, "out\n", "real failure\n");

    const ok = await manager.getTaskDetails("ok");
    assert.equal(ok.stderr_tail, "");

    const bad = await manager.getTaskDetails("bad");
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


test("#9 orb labels shorten CJK/ASCII titles", () => {
  assert.equal(shortNodeTitle("Claude · 实现幂等退款入账与冲正"), "实现幂等退款…");
  assert.equal(shortNodeTitle("Implement idempotent refund ledger", 7, 12), "Implement i…");
  assert.equal(shortNodeTitle("短标题"), "短标题");
});

test("#9 context health color follows usage thresholds", () => {
  assert.equal(contextTone(8.3), "");
  assert.equal(contextTone(59.9), "");
  assert.equal(contextTone(60), "warn");
  assert.equal(contextTone(79.9), "warn");
  assert.equal(contextTone(80.1), "bad");
});

test("UI derives brain identity dynamically from host_adapter and brain.provider without hardcoding agy", () => {
  const codexState = normalizeCockpitState({
    host_adapter: "codex",
    brain: { state: "idle", brain_active: false, provider: "codex" },
    jobs: [{ job_id: "j-codex", executor: "dsh", status: "running" }],
  });
  assert.equal(codexState.hostAdapter, "codex");
  assert.equal(codexState.brain.provider, "codex");
  const codexBrain = codexState.nodes.find((n) => n.id === "brain");
  assert.equal(codexBrain?.vendor, "codex");
  assert.equal(codexBrain?.provider, "openai");
  assert.equal(codexBrain?.model, "codex");

  const genericState = normalizeCockpitState({
    host_adapter: "generic",
    brain: { state: "idle", brain_active: false, provider: "generic" },
    jobs: [{ job_id: "j-gen", executor: "dsh", status: "completed" }],
  });
  assert.equal(genericState.hostAdapter, "generic");
  const genericBrain = genericState.nodes.find((n) => n.id === "brain");
  assert.equal(genericBrain?.vendor, "generic");
  assert.equal(genericBrain?.provider, "");
  assert.equal(genericBrain?.model, "");

  const agyState = normalizeCockpitState({
    host_adapter: "agy",
    brain: { state: "working", brain_active: true, provider: "agy" },
    jobs: [{ job_id: "j-agy", executor: "dsh", status: "running" }],
  });
  const agyBrain = agyState.nodes.find((n) => n.id === "brain");
  assert.equal(agyBrain?.vendor, "agy");
  assert.equal(agyBrain?.provider, "google");
  assert.equal(agyBrain?.model, "gemini");

  assert.equal(syntheticBrain("codex").vendor, "codex");
  assert.equal(syntheticBrain("generic").vendor, "generic");
  assert.equal(syntheticBrain("agy").vendor, "agy");
  assert.equal(resolveOrbFamily("queued", "generic").harness, "generic");
  assert.equal(starTierFor({ id: "brain", kind: "brain" }), "brain");
});

test("UI brain titles, scorecard, and context popover render dynamic non-AGY labels without leaking AGY", () => {
  const { host, cleanup } = createHappyDom();
  try {
    const comparison = {
      main: {
        totalTokens: 12_000,
        cachedTokens: 8_000,
        uncachedInputTokens: 3_000,
        outputTokens: 1_000,
        cacheHitRate: 72.7,
        calls: 2,
        hasData: true,
      },
      subagents: {
        totalTokens: 40_000,
        cachedTokens: 25_000,
        uncachedInputTokens: 10_000,
        outputTokens: 5_000,
        cacheHitRate: 71.4,
        jobCount: 1,
        toolCalls: 4,
        hasData: true,
      },
    };
    const context = normalizeCockpitState({
      context: { total_used_tokens: 102_400, window_limit: 512_000, used_pct: 20 },
    }).context;

    // English labels
    setLanguage("en");
    assert.equal(
      normalizeCockpitState({
        host_adapter: "agy",
        jobs: [{ job_id: "j1", executor: "dsh", status: "running" }],
      }).nodes.find((n) => n.id === "brain")?.title,
      "AGY Brain",
    );
    assert.equal(
      normalizeCockpitState({
        host_adapter: "codex",
        jobs: [{ job_id: "j1", executor: "dsh", status: "running" }],
      }).nodes.find((n) => n.id === "brain")?.title,
      "Codex Brain",
    );
    assert.equal(
      normalizeCockpitState({
        host_adapter: "generic",
        jobs: [{ job_id: "j1", executor: "dsh", status: "running" }],
      }).nodes.find((n) => n.id === "brain")?.title,
      "Brain",
    );
    assert.equal(syntheticBrain("codex").title, "Codex Brain");
    assert.equal(syntheticBrain("claude").title, "Claude Brain");
    assert.equal(syntheticBrain("generic").title, "Brain");
    assert.equal(syntheticBrain("agy").title, "AGY Brain");

    render(h(DualBarScorecard, { comparison, brainProvider: "codex" }), host);
    assert.equal(host.querySelector('[data-score-row="brain"] .gi-dual-label')?.textContent, "Brain · Codex");
    assert.doesNotMatch(host.textContent ?? "", /\bAGY\b/);

    render(h(DualBarScorecard, { comparison, brainProvider: "generic" }), host);
    assert.equal(host.querySelector('[data-score-row="brain"] .gi-dual-label')?.textContent, "Brain");
    assert.doesNotMatch(host.textContent ?? "", /\bAGY\b/);

    render(h(DualBarScorecard, { comparison, brainProvider: "agy" }), host);
    assert.equal(host.querySelector('[data-score-row="brain"] .gi-dual-label')?.textContent, "Brain · AGY");

    render(h(ContextPopover, { context, brainProvider: "codex" }), host);
    assert.match(host.querySelector(".gi-pop-head strong")?.textContent ?? "", /^Brain · Codex ·/);
    assert.doesNotMatch(host.textContent ?? "", /\bAGY\b/);

    render(h(ContextPopover, { context, brainProvider: "generic" }), host);
    assert.match(host.querySelector(".gi-pop-head strong")?.textContent ?? "", /^Brain ·/);
    assert.doesNotMatch(host.textContent ?? "", /\bAGY\b/);

    render(h(ContextPopover, { context, brainProvider: "agy" }), host);
    assert.match(host.querySelector(".gi-pop-head strong")?.textContent ?? "", /^Brain · AGY ·/);

    // Chinese labels
    setLanguage("zh");
    assert.equal(syntheticBrain("agy").title, "AGY 大脑");
    assert.equal(syntheticBrain("codex").title, "Codex 大脑");
    assert.equal(syntheticBrain("claude").title, "Claude 大脑");
    assert.equal(syntheticBrain("generic").title, "主脑");

    render(h(DualBarScorecard, { comparison, brainProvider: "codex" }), host);
    assert.equal(host.querySelector('[data-score-row="brain"] .gi-dual-label')?.textContent, "主脑 · Codex");
    assert.doesNotMatch(host.textContent ?? "", /AGY/);

    render(h(DualBarScorecard, { comparison, brainProvider: "generic" }), host);
    assert.equal(host.querySelector('[data-score-row="brain"] .gi-dual-label')?.textContent, "主脑");
    assert.doesNotMatch(host.textContent ?? "", /AGY/);

    render(h(DualBarScorecard, { comparison, brainProvider: "agy" }), host);
    assert.equal(host.querySelector('[data-score-row="brain"] .gi-dual-label')?.textContent, "主脑 · AGY");

    render(h(ContextPopover, { context, brainProvider: "generic" }), host);
    assert.match(host.querySelector(".gi-pop-head strong")?.textContent ?? "", /^主脑 ·/);
    assert.doesNotMatch(host.textContent ?? "", /AGY/);
  } finally {
    setLanguage("zh");
    cleanup();
  }
});

test("resolveHostCapabilities defaults by hostId (agy, codex, generic/unknown) and explicit fields always win", () => {
  // Legacy omitted hostId and explicit agy preserve true defaults.
  const agyExpected = {
    supportsSidecar: true,
    supportsNativeWake: true,
    supportsContextTelemetry: true,
    supportsSidebarTitle: true,
    supportsHookInjection: true,
  };
  assert.deepEqual(resolveHostCapabilities(undefined), agyExpected);
  assert.deepEqual(resolveHostCapabilities(undefined, "agy"), agyExpected);
  assert.deepEqual(resolveHostCapabilities(null, "antigravity"), agyExpected);

  // Codex defaults: no sidecar/native wake/sidebar/hooks, but real context telemetry = true.
  assert.deepEqual(resolveHostCapabilities(undefined, "codex"), {
    supportsSidecar: false,
    supportsNativeWake: false,
    supportsContextTelemetry: true,
    supportsSidebarTitle: false,
    supportsHookInjection: false,
  });

  // Generic and unknown hosts default to all false.
  const allFalse = {
    supportsSidecar: false,
    supportsNativeWake: false,
    supportsContextTelemetry: false,
    supportsSidebarTitle: false,
    supportsHookInjection: false,
  };
  assert.deepEqual(resolveHostCapabilities(undefined, "generic"), allFalse);
  assert.deepEqual(resolveHostCapabilities(undefined, "cursor"), allFalse);

  // Explicit boolean fields from the backend payload always win over host defaults.
  assert.deepEqual(
    resolveHostCapabilities({ supportsNativeWake: true, supportsContextTelemetry: false }, "codex"),
    {
      supportsSidecar: false,
      supportsNativeWake: true,
      supportsContextTelemetry: false,
      supportsSidebarTitle: false,
      supportsHookInjection: false,
    },
  );
  assert.deepEqual(
    resolveHostCapabilities({ supportsSidecar: false }, "agy"),
    {
      supportsSidecar: false,
      supportsNativeWake: true,
      supportsContextTelemetry: true,
      supportsSidebarTitle: true,
      supportsHookInjection: true,
    },
  );
  assert.deepEqual(
    normalizeHostCapabilities({ supports_context_telemetry: true }, "generic"),
    {
      supportsSidecar: false,
      supportsNativeWake: false,
      supportsContextTelemetry: true,
      supportsSidebarTitle: false,
      supportsHookInjection: false,
    },
  );
});

test("normalizeCockpitState supports host_id symmetrically for agy and codex including provided bare brain nodes", () => {
  try {
    setLanguage("en");
    const codexState = normalizeCockpitState({
      host_id: "codex",
      topology: {
        nodes: [
          { id: "brain", kind: "brain" },
          { id: "w1", kind: "worker", job_id: "w1", status: "running" },
        ],
      },
    });
    assert.equal(codexState.hostId, "codex");
    assert.equal(codexState.hostAdapter, "codex");
    assert.equal(resolveHostId(codexState), "codex");
    assert.equal(codexState.brain.provider, "codex");
    const codexBrain = codexState.nodes.find((n) => n.id === "brain");
    assert.equal(codexBrain?.title, "Codex Brain");
    assert.equal(codexBrain?.subtitle, "Codex");
    assert.equal(codexBrain?.vendor, "codex");

    const agyState = normalizeCockpitState({
      host_id: "agy",
      topology: {
        nodes: [
          { id: "brain", kind: "brain" },
          { id: "w1", kind: "worker", job_id: "w1", status: "running" },
        ],
      },
    });
    assert.equal(agyState.hostId, "agy");
    assert.equal(resolveHostId(agyState), "agy");
    const agyBrain = agyState.nodes.find((n) => n.id === "brain");
    assert.equal(agyBrain?.title, "AGY Brain");
    assert.equal(agyBrain?.subtitle, "AGY");
    assert.equal(agyBrain?.vendor, "agy");
  } finally {
    setLanguage("zh");
  }
});
})();
