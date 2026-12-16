/**
 * Curated offline datasets and stateful mock MCP responder for the standalone
 * UI Workbench. Scenarios declare only the values that make them interesting;
 * the factories below build the full dashboard, cockpit, and monitor payload
 * shapes used by the real UI.
 */
const BASE_NOW = new Date("2026-11-29T17:30:00+08:00");
const NOW_SEC = BASE_NOW.getTime() / 1000;
const round = Math.round;
const percent = (part, whole) => (whole > 0 ? round((part / whole) * 10_000) / 100 : 0);
const isoMinus = (minutes) => new Date(BASE_NOW.getTime() - minutes * 60_000).toISOString();
const three = (value) => round(value * 1000) / 1000;
const sum = (rows, pick) => rows.reduce((total, row) => total + (pick(row) ?? 0), 0);
const MODEL_HYDROGEN = "gemini-4-hydrogen-high";
const MODEL_NEON = "gemini-4-neon-high";
const PROJECT_APP = { root: "/workspace/acme-app", name: "acme-app" };
const PROJECT_PAY = { root: "/workspace/acme-pay", name: "acme-pay" };
const EXECUTORS = {
  claude: { model: "claude-sonnet-4-5", provider: "anthropic" },
  codex: { model: "gpt-5-codex", provider: "openai" },
  dsh: { model: "deepseek-v4.1-flash", provider: "deepseek" },
};
function buildDailyCells(intensity = 1, coldFactor = 1) {
  const cells = [];
  const baseDay = new Date(BASE_NOW);
  baseDay.setHours(0, 0, 0, 0);
  for (let offset = 34; offset >= 0; offset -= 1) {
    const day = new Date(baseDay);
    day.setDate(day.getDate() - offset);
    const weekday = (day.getDay() + 6) % 7;
    const wave = (Math.sin((34 - offset) * 0.55) + 1.15) * (weekday >= 5 ? 0.45 : 1);
    const active = offset % 6 === 4 ? 0 : wave * intensity;
    const uncached = round(active * 68_000);
    const coldCount = active > 1.2 ? round(coldFactor * (offset % 3 === 0 ? 4 : 2)) : active > 0 ? 1 : 0;
    const execTotal = active > 0.8 ? round(active * 180_000) : 0;
    cells.push({
      date_key: `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`,
      label: `${day.getMonth() + 1}/${day.getDate()}`, weekday, uncached_input_tokens: uncached, cached_input_tokens: round(active * 540_000),
      output_tokens: round(active * 12_500), cold_start_tokens: coldCount * 38_000, cold_start_count: coldCount,
      calls: active > 0 ? Math.max(2, round(active * 14)) : 0, executor_tokens: execTotal, executor_uncached_tokens: round(execTotal * 0.22),
    });
  }
  return cells;
}
function buildTimeline(windowKey, scale = 1) {
  const hourly = ["5h", "today", "since_reset"].includes(windowKey);
  const count = hourly ? 12 : 10;
  const rows = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const dt = new Date(BASE_NOW.getTime() - i * (hourly ? 3600_000 : 86_400_000));
    const factor = ((count - i) / count + 0.35) * scale;
    const uncached = round(factor * 42_000);
    rows.push({
      bucket_key: `${windowKey}-${i}`, label: hourly ? `${String(dt.getHours()).padStart(2, "0")}:00` : `${dt.getMonth() + 1}/${dt.getDate()}`,
      uncached_input_tokens: uncached, cached_input_tokens: round(factor * 290_000), output_tokens: round(factor * 6_400),
      cold_start_tokens: i % 4 === 1 ? round(uncached * 0.55) : 0, calls: Math.max(1, round(factor * 9)),
    });
  }
  return rows;
}
const WINDOW_SCALE = {
  "5h": { label: "近 5 小时", scale: 0.45, startIso: isoMinus(300) },
  since_reset: { label: "本周重置起 (周四 06:00)", scale: 1.0, startIso: isoMinus(60 * 78) },
  today: { label: "今天", scale: 0.65, startIso: isoMinus(60 * 11) },
  "7d": { label: "近 7 天", scale: 1.45, startIso: isoMinus(60 * 24 * 7) },
  all: { label: "全部时间", scale: 2.3, startIso: isoMinus(60 * 24 * 28) },
};
const mcpTool = (name, loaded, tokens) => ({ name, loaded, tokens });
const mcpServer = (server, total, loaded, loadedTokens, deferred, tools) => ({
  server, total_tools: total, loaded_tools: loaded, loaded_tokens: loadedTokens, deferred_tokens: deferred, tools,
});
const SHARED_DETAILS = {
  mcp_tools: {
    total_count: 14, loaded_count: 3,
    servers: [
      mcpServer("acme_bridge", 8, 2, 1_940, 4_820, [
        mcpTool("dispatch_task", true, 1_120), mcpTool("get_task_details", true, 820),
        mcpTool("merge_worktree", false, 780), mcpTool("manage_job", false, 640),
      ]),
      mcpServer("docs_search", 6, 1, 680, 3_110, [mcpTool("search_docs", true, 680), mcpTool("read_schema", false, 590)]),
    ],
  },
  skills: {
    total_count: 6, loaded_count: 2,
    items: [
      { name: "delegate-and-review", source: "plugin", loaded: true, tokens: 1_850, path: "skills/delegate-and-review/SKILL.md" },
      { name: "web-perf", source: "plugin", loaded: true, tokens: 1_420, path: "skills/web-perf/SKILL.md" },
      { name: "api-migration", source: "builtin", loaded: false, tokens: 2_300, path: "builtin/skills/api-migration/SKILL.md" },
    ],
  },
  memory_files: {
    total_count: 3,
    items: [
      { name: "AGENTS.md", kind: "workspace", tokens: 1_640, path: "/workspace/acme-app/AGENTS.md" },
      { name: "orchestration-policy.md", kind: "rule", tokens: 980, path: "rules/orchestration-policy.md" },
      { name: "architecture-notes.md", kind: "knowledge", tokens: 1_180, path: "knowledge/architecture-notes.md" },
    ],
  },
};
const EMPTY_DETAILS = {
  mcp_tools: { total_count: 0, loaded_count: 0, servers: [] },
  skills: { total_count: 0, loaded_count: 0, items: [] },
  memory_files: { total_count: 0, items: [] },
};
const bucket = (key, label, tokens, count = 0, { estimated = true, expandable = false } = {}) => ({
  key, label, tokens, pct: round(tokens / 100) / 100, estimated, expandable, count,
});
const BUCKET_SPECS = [
  ["messages", "消息", false], ["system_prompt", "系统提示", false], ["system_tools", "系统工具", false],
  ["mcp_tools", "MCP 工具", true], ["skills", "技能", true], ["memory_files", "规则与记忆", true],
];
const bucketsFor = (tokens, counts, { messagesEstimated = true } = {}) =>
  BUCKET_SPECS.map(([key, label, expandable], index) => bucket(
    key, label, tokens[index],
    [counts[0], 0, 0, counts[1], counts[2], counts[3]][index],
    { estimated: key === "messages" ? messagesEstimated : true, expandable },
  ));
const monitorTurn = (step_index, turn_number, kind, minutesAgo, label, { input, cache = 0, output, cold = false, gap = 18, active = false, model = MODEL_HYDROGEN }) => ({
  step_index, turn_number, kind, created_at: isoMinus(minutesAgo), model, model_tier: "high", label,
  input_tokens: input, cache_read_tokens: cache, output_tokens: output, total_prompt_tokens: input + cache,
  cache_hit_rate: three(cache / Math.max(1, input + cache)), is_cold_start: cold, gap_sec: gap, in_active_window: active,
});
const makeConversation = ({ id, title, project, model, total, compaction = 0, lastCompaction = null, idle, buckets, alerts = [], turns }) => ({
  id, title, project_name: project.name, project_root: project.root, model, total_used_tokens: total,
  window_limit: 1_000_000, compaction_count: compaction, last_compaction_at: lastCompaction, idle_sec: idle, buckets, alerts, turns,
});
const alert = (id, severity, title, detail, actionHint) => ({ id, severity, title, detail, action_hint: actionHint });
const CONVERSATION_BANK = {
  "conv-compact": makeConversation({
    id: "conv-compact", title: "重构上下文压缩统计与切换防抖", project: PROJECT_APP, model: MODEL_HYDROGEN,
    total: 31_240, compaction: 1, lastCompaction: isoMinus(1), idle: 35,
    buckets: bucketsFor([7_420, 6_600, 5_400, 2_620, 5_400, 3_800], [4, 3, 6, 3]),
    turns: [
      monitorTurn(10, 8, "turn", 28, "排查 Context 桶缩放误差", { input: 24_000, cache: 382_000, output: 1_800 }),
      monitorTurn(12, 8, "checkpoint", 1, "上下文压缩检查点", { input: 425_121, output: 5_400, gap: 1620, active: true }),
      monitorTurn(14, 9, "turn", 0.5, "核对压缩后的摘要窗口大小", { input: 30_560, output: 680, gap: 30, active: true }),
    ],
  }),
  "conv-heavy": makeConversation({
    id: "conv-heavy", title: "大型订单引擎迁移与全链路联调", project: PROJECT_APP, model: MODEL_HYDROGEN,
    total: 425_121, idle: 1680,
    buckets: bucketsFor([396_301, 7_200, 5_900, 4_120, 6_900, 4_700], [64, 5, 6, 3], { messagesEstimated: false }),
    alerts: [
      alert("context_critical", "critical", "上下文过高，强烈建议 /compact", "当前上下文 425,121 tokens，已超过严重阈值 (350,000)。继续长任务可能触发强制压缩或缓存失效。", "尽快执行 /compact，或拆分为子任务后继续。"),
      alert("cold_start_latest", "warning", "上一轮发生缓存冷启动", "上一轮缓存读取为 0，425,121 tokens 按新输入重新计费。", "保持连续对话节奏，避免长时间静默后继续同一会话。"),
      alert("cache_ttl_risk", "warning", "上下文较重且已静默 28 分钟，缓存可能即将失效", "当前上下文 425,121 tokens，缓存 TTL 通常为 5~60 分钟，过期后继续会全量重算提示词。", "继续前建议 /compact，或在缓存过期后重新开始任务。"),
    ],
    turns: [
      monitorTurn(40, 22, "turn", 48, "编辑: order_settlement.ts", { input: 18_400, cache: 342_000, output: 2_210, gap: 14, active: true }),
      monitorTurn(43, 23, "turn", 28, "运行结算集成测试并核对失败用例", { input: 425_121, output: 3_480, cold: true, gap: 1200, active: true }),
    ],
  }),
  "conv-swarm": makeConversation({
    id: "conv-swarm", title: "并行实现支付网关与跨模型审查", project: PROJECT_PAY, model: MODEL_NEON, total: 128_600, idle: 42,
    buckets: bucketsFor([104_800, 6_600, 5_400, 2_620, 5_380, 3_800], [19, 3, 6, 3], { messagesEstimated: false }),
    turns: [
      monitorTurn(12, 6, "turn", 4, "分派后端适配器与前端对账视图", { input: 6_200, cache: 112_400, output: 940, gap: 22, active: true, model: MODEL_NEON }),
      monitorTurn(15, 7, "turn", 0.7, "派发 Claude 跨模型审查", { input: 4_100, cache: 124_500, output: 580, gap: 40, active: true, model: MODEL_NEON }),
    ],
  }),
  "conv-complex": makeConversation({
    id: "conv-complex", title: "退款账本重构与跨执行器发布审查", project: PROJECT_PAY, model: MODEL_NEON, total: 83_400, idle: 24,
    buckets: bucketsFor([67_800, 3_200, 3_000, 2_600, 3_600, 3_200], [31, 4, 6, 3], { messagesEstimated: false }),
    turns: [
      monitorTurn(18, 9, "turn", 38, "拆解退款账本重构为四段执行链", { input: 8_600, cache: 168_000, output: 1_240, gap: 26, active: true, model: MODEL_NEON }),
      monitorTurn(22, 11, "turn", 11, "两条实现支线完成后，并行启动回归与审查", { input: 5_900, cache: 180_500, output: 860, gap: 19, active: true, model: MODEL_NEON }),
      monitorTurn(24, 12, "turn", 0.5, "汇总卡顿原因并准备向用户汇报", { input: 3_400, cache: 186_400, output: 420, gap: 11, active: true, model: MODEL_NEON }),
    ],
  }),
};
const jobTelemetry = ({ input, cached, creation = 0, output, turns, calls, errors = 0, cost, hit }) => ({
  input_tokens: input, cached_input_tokens: cached, cache_creation_tokens: creation,
  output_tokens: output, total_tokens: input + output,
  cache_hit_rate: hit ?? three(cached / Math.max(1, input)),
  turns, tool_calls: calls, total_errors: errors, cost_usd: cost,
});
const review = (status, reviewerExecutor, cross = false) => ({
  status, reviewer_executor: reviewerExecutor, ...(cross ? { cross_reviewed: true } : {}),
});
const diffScope = (changedFiles, { diff, outside = [] } = {}) =>
  diff
    ? { files_changed: diff[0], insertions: diff[1], deletions: diff[2], outside_allowed_paths: outside }
    : {
        files_changed: changedFiles.length,
        insertions: sum(changedFiles, (entry) => entry.additions),
        deletions: sum(changedFiles, (entry) => entry.deletions),
        outside_allowed_paths: outside,
      };
const logs = (stdout = [], stderr = []) => ({ stdout_tail: stdout, stderr_tail: stderr });
const file = (path, additions, deletions = 0) => ({ path, additions, deletions });
function makeJob(spec) {
  const meta = EXECUTORS[spec.executor];
  const files = spec.files ?? [];
  return {
    batch_id: spec.batch, project_root: spec.project?.root ?? PROJECT_PAY.root, project_name: spec.project?.name ?? PROJECT_PAY.name,
    job_id: spec.id, executor: spec.executor, role: spec.role, phase: spec.phase,
    ...((spec.deps ?? []).length > 0 ? { depends_on: spec.deps } : {}),
    task_title: spec.title, status: spec.status ?? "completed", stage: spec.stage ?? "done",
    orb_state: spec.orb ?? "completed", orb_status_text: spec.orbText ?? "已完成",
    vendor: spec.executor, resolved_model: meta.model, model_provider: meta.provider,
    activity_label: spec.activity, stage_progress: spec.progress ?? 4, idle_sec: spec.idle ?? 0,
    ...(spec.finished != null ? { finished_at: isoMinus(spec.finished) } : {}),
    created_at: isoMinus(spec.created), started_at: isoMinus(spec.started), changed_files: files,
    summary: spec.summary, telemetry: spec.telemetry,
    verification: { diff_scope: diffScope(files, { diff: spec.diff, outside: spec.outside }), review: spec.review ?? null },
    logs: spec.logs ?? logs(), ...(spec.extra ?? {}),
  };
}
const v5Executor = (executor, index) => ({ executor, batch: `wave-${Math.floor(index / 5) + 1}` });
/** Twenty older settled tasks so the v5 micro-gem grid wraps into three rows. */
function makeV5HistoricalJobs() {
  return Array.from({ length: 20 }, (_, index) => {
    const n = index + 1;
    const id = `v5-hist-${String(n).padStart(2, "0")}`;
    const older = 300 - index * 8;
    const cancelled = index === 4 || index === 13;
    const superseded = index === 7;
    const dismissed = index === 16;
    const retry = index === 10;
    const failed = cancelled || superseded || dismissed || retry;
    const { executor, batch } = v5Executor(["claude", "codex", "dsh"][index % 3], index);
    const resolvedAt = NOW_SEC - older * 60;
    const resolved = (by, byJob = id) => ({ active: false, code: "failed", source_job_id: id, resolved: true, resolved_by: by, resolved_by_job_id: byJob, resolved_at: resolvedAt });
    const attention = superseded
      ? { ...resolved("superseded"), code: "superseded" }
      : dismissed ? resolved("dismissed") : retry ? resolved("retry")
      : cancelled ? resolved("downstream", `v5-hist-${String(n + 1).padStart(2, "0")}`)
      : { active: false, code: "", source_job_id: "", resolved: false, resolved_by: "", resolved_by_job_id: "", resolved_at: null };
    return makeJob({
      id, executor, role: "implementer", phase: "execute", title: `${batch.toUpperCase()} · 历史任务 ${n}`, batch,
      status: cancelled ? "cancelled" : "completed", orb: cancelled ? "failed" : "completed", orbText: cancelled ? "已取消" : "已完成", activity: cancelled ? "批次收口时取消" : "已交付并归档",
      created: older + 5, started: older + 4.6, finished: older, files: failed ? [] : [file(`src/legacy/wave-${n}.ts`, 12 + n, 2)],
      summary: cancelled ? "批次收口时主动取消，已保留分支供后续复用。" : superseded ? "旧批次已被新拓扑取代，仅保留归档记录。" : dismissed ? "主脑确认无回归风险后忽略该告警。" : retry ? "首次执行失败后通过重试恢复并完成交付。" : `完成历史批次 ${batch} 的第 ${n} 个改动并归档。`,
      telemetry: { input_tokens: 24_000 + n * 800, cached_input_tokens: 18_000 + n * 500, output_tokens: 2_400, total_tokens: 30_000 + n * 900, cache_hit_rate: 0.72, turns: 3, tool_calls: 8, total_errors: failed ? 1 : 0, cost_usd: 0.12 },
      diff: failed ? [0, 0, 0] : [1, 6 + n, 1], logs: logs([`archived ${id}`]),
      extra: { depends_on: index === 0 || index % 6 === 0 ? [] : [`v5-hist-${String(n - 1).padStart(2, "0")}`], attention },
    });
  });
}
function makeComplexJobs() {
  const batch = "refund-ledger-v3";
  return [
    makeJob({
      id: "codex-3101-a1", executor: "codex", role: "explorer", phase: "explore", title: "梳理退款账本与对账服务的边界", batch,
      orbText: "已交付", activity: "已交付调用链与风险清单", created: 62, started: 61.5, finished: 54,
      files: [file("docs/refund-ledger-map.md", 96)], summary: "梳理了退款申请、账本记账、日终对账三条链路，标出 3 处跨服务事务边界。",
      telemetry: jobTelemetry({ input: 62_000, cached: 48_000, creation: 4_200, output: 8_400, turns: 7, calls: 18, cost: 0.31 }),
      logs: logs(["Mapped refund -> ledger -> settlement", "Found 3 cross-service boundaries"]),
    }),
    makeJob({
      id: "claude-3102-b2", executor: "claude", role: "implementer", phase: "execute", title: "实现幂等退款入账与冲正", batch,
      orbText: "已验收", activity: "单测与类型检查已通过", created: 52, started: 51.5, finished: 38, deps: ["codex-3101-a1"],
      files: [file("src/ledger/refund.ts", 168, 22), file("tests/refund-ledger.test.ts", 210)],
      summary: "以退款单号做幂等键，新增冲正分录并补齐重复投递与并发入账测试。",
      telemetry: jobTelemetry({ input: 148_000, cached: 112_000, creation: 9_800, output: 19_600, turns: 14, calls: 31, errors: 1, cost: 0.74 }),
      review: review("approved", "codex", true), logs: logs(["PASS tests/refund-ledger.test.ts (36 cases)", "tsc --noEmit: clean"]),
    }),
    makeJob({
      id: "codex-3103-c3", executor: "codex", role: "implementer", phase: "execute", title: "接入日终对账与差异告警", batch,
      orbText: "已验收", activity: "对账聚合与差异告警已交付", created: 35, started: 34.6, finished: 28, deps: ["codex-3101-a1"],
      files: [file("src/ledger/reconcile.ts", 74, 6)], summary: "完成退款账本与支付网关的日终差异聚合，并为金额不一致生成可追踪告警。",
      telemetry: jobTelemetry({ input: 86_000, cached: 61_000, creation: 5_400, output: 7_200, turns: 8, calls: 19, cost: 0.39 }),
      logs: logs(["PASS tests/reconcile.test.ts (18 cases)", "Reconcile diff alert verified"]),
    }),
    makeJob({
      id: "claude-3104-d4", executor: "claude", role: "tester", phase: "verify", title: "退款链路端到端回归", batch,
      status: "running", stage: "verify", orb: "stalled", orbText: "静默 6m", activity: "等待隔离数据库快照就绪",
      progress: 2, idle: 372, created: 22, started: 21.5, deps: ["claude-3102-b2", "codex-3103-c3"],
      summary: "端到端夹具已启动，等待隔离数据库恢复到目标快照后执行退款回归。",
      telemetry: jobTelemetry({ input: 58_000, cached: 39_000, output: 2_600, turns: 5, calls: 12, errors: 2, cost: 0.26 }),
      logs: logs(["Waiting for database snapshot: refund-ledger-v3"], ["snapshot restore taking longer than expected"]),
      extra: { idle_state: "warning", loop_health: "warning", loop_warning_reason: "测试环境准备阶段连续等待超过 6 分钟" },
    }),
    makeJob({
      id: "dsh-3105-e5", executor: "dsh", role: "reviewer", phase: "review", title: "跨执行器发布前审查", batch,
      status: "running", stage: "review", orb: "verifying", orbText: "审查中", activity: "核对金额精度与事务边界",
      progress: 2, idle: 9, created: 12, started: 11.6, deps: ["claude-3102-b2", "codex-3103-c3"],
      summary: "正在核对金额舍入、冲正顺序与跨服务事务边界，等待端到端结果补齐。",
      telemetry: jobTelemetry({ input: 42_000, cached: 31_000, creation: 2_100, output: 1_800, turns: 4, calls: 7, cost: 0.18 }),
      logs: logs(["Reviewing refund-ledger-v3 diff", "Checking rounding and reversal ordering"]),
    }),
  ];
}
function makePostCompactJobs() {
  return [makeJob({
    id: "codex-1042-a1", executor: "codex", role: "implementer", phase: "execute", title: "修复压缩后上下文重算与防抖切换",
    batch: "ctx-polish", project: PROJECT_APP, orbText: "已验收", activity: "等待合并", progress: 1, created: 32, started: 31.5, finished: 24,
    files: [file("src/context_monitor.ts", 28, 4), file("ui/src/monitorView.ts", 42, 12)], summary: "已完成压缩上下文估值修正与请求序列号防抖。",
    telemetry: jobTelemetry({ input: 48_200, cached: 34_100, creation: 2_800, output: 6_140, turns: 6, calls: 11, cost: 0.24 }),
    review: review("approved", "claude"), diff: [3, 190, 40], logs: logs(["[test] 42 passed, 0 failed", "[build] side-panel.html ready"]),
  })];
}
function makeParallelJobs() {
  return [
    makeJob({
      id: "codex-2081-b2", executor: "codex", role: "implementer", phase: "execute", title: "实现异步幂等回调与签名校验",
      batch: "pay-gateway-v2", activity: "已完成", progress: 1, created: 14, started: 13.8, finished: 5,
      files: [file("src/webhook/verify.ts", 84, 11), file("tests/verify.test.ts", 65)], summary: "已完成 HMAC-SHA256 签名时间窗校验与重放防护测试。",
      telemetry: jobTelemetry({ input: 162_000, cached: 121_000, creation: 9_400, output: 14_200, turns: 11, calls: 24, cost: 0.68 }),
      review: review("approved", "claude"), diff: [2, 88, 12], logs: logs(["PASS tests/verify.test.ts (18 cases)"]),
    }),
    makeJob({
      id: "dsh-2084-d1", executor: "dsh", role: "implementer", phase: "execute", title: "补齐回调重放与边界用例",
      batch: "pay-gateway-v2", status: "running", stage: "working", orb: "executing", orbText: "实现中",
      activity: "补齐重放时间窗与异常签名用例", progress: 0.7, idle: 12, created: 6, started: 5.9, deps: ["codex-2081-b2"],
      summary: "正在补齐重放时间窗与异常签名降级路径的端到端用例。",
      telemetry: jobTelemetry({ input: 126_000, cached: 96_400, creation: 8_100, output: 11_800, turns: 7, calls: 15, cost: 0.54 }),
      review: review("pending", "codex"), diff: [1, 34, 2], logs: logs(["Adding replay-window cases...", "deepseek harness streaming"]),
    }),
    makeJob({
      id: "claude-2082-c9", executor: "claude", role: "reviewer", phase: "review", title: "跨模型安全与边界回归审查",
      batch: "pay-gateway-v2", status: "running", stage: "working", orb: "executing", orbText: "审查中",
      activity: "检查并发重放用例", progress: 0.65, idle: 18, created: 4.8, started: 4.7, deps: ["codex-2081-b2"],
      summary: "正在核对时间窗偏移与异常签名降级路径…",
      telemetry: jobTelemetry({ input: 94_000, cached: 68_500, creation: 12_200, output: 5_120, turns: 4, calls: 9, cost: 0.41 }),
      logs: logs(["Reading src/webhook/verify.ts...", "Checking constant-time compare..."]),
    }),
  ];
}
function makeHeavyJob() {
  return makeJob({
    id: "codex-2083-w7", executor: "codex", role: "tester", phase: "verify", title: "全量压力测试（静默预警演示）",
    batch: "pay-gateway-v2", status: "running", stage: "thinking", orb: "stalled", orbText: "静默 4m",
    activity: "等待数据库锁释放", progress: 0.4, idle: 245, created: 9, started: 8.8, deps: ["codex-2081-b2"],
    summary: "等待测试沙箱端口释放后重试端到端压测。",
    telemetry: jobTelemetry({ input: 72_000, cached: 41_000, output: 2_100, turns: 5, calls: 14, errors: 5, cost: 0.29 }),
    diff: [2, 26, 9], outside: ["docs/bench.md"], logs: logs(["Retrying bind :54321..."], ["EADDRINUSE: port busy"]),
    extra: { idle_state: "warning", loop_health: "warning", loop_warning_reason: "连续 5 次遇到端口占用重试" },
  });
}
function makeJobs(scenario) {
  if (scenario === "empty_standby") return [];
  if (scenario === "v5_showcase" || /^v5_brain_(idle|working|warning|error)$/.test(scenario)) return [...makeComplexJobs(), ...makeV5HistoricalJobs()];
  if (scenario === "complex_swarm") return makeComplexJobs();
  if (scenario === "post_compact") return makePostCompactJobs();
  return scenario === "heavy_alerts" ? [...makeParallelJobs(), makeHeavyJob()] : makeParallelJobs();
}
function defaultConvFor(scenario) {
  return scenario === "complex_swarm" ? "conv-complex" : scenario === "heavy_alerts" ? "conv-heavy" : scenario === "parallel_swarm" ? "conv-swarm" : "conv-compact";
}
const defaultSettings = (override = {}) => ({ compact_warn_tokens: 150_000, reset_mode: "weekly", weekly_reset_weekday: 4, weekly_reset_hour: 6, custom_reset_iso: "", context_window_override: 0, theme: "auto", ...override });
const emptyTurnSummary = makeTurnSummary([]);
function makeTurnSummary(turns) {
  const active = turns.filter((turn) => turn.kind === "turn" && turn.in_active_window), all = turns.filter((turn) => turn.kind === "turn"), cold = all.filter((turn) => turn.is_cold_start);
  return {
    active_turns: active.length, active_avg_cache_hit_rate: sum(active, (turn) => turn.cache_hit_rate) / Math.max(1, active.length),
    active_cold_starts: active.filter((turn) => turn.is_cold_start).length,
    all_turns: all.length, all_avg_cache_hit_rate: sum(all, (turn) => turn.cache_hit_rate) / Math.max(1, all.length),
    all_cold_starts: cold.length, all_cold_start_tokens: sum(cold, (turn) => turn.input_tokens),
    latest_cache_hit_rate: all.at(-1)?.cache_hit_rate ?? 0, latest_is_cold_start: Boolean(all.at(-1)?.is_cold_start),
  };
}
function emptyMonitorSnapshot(windowKey, winMeta, settings) {
  return {
    surface: "context_monitor", generated_at: BASE_NOW.toISOString(), window: windowKey,
    window_label: winMeta.label, window_start_iso: winMeta.startIso, active_conversation_id: null, conversations: [],
    context: {
      conversation_id: null, title: "", project_name: "", model: "", model_tier: "other", total_used_tokens: 0, window_limit: 1_000_000,
      used_pct: 0, autocompact_buffer_tokens: 50_000, autocompact_buffer_pct: 5, free_space_tokens: 950_000, free_space_pct: 95,
      compaction_count: 0, last_compaction_at: null, last_activity_at: null, idle_sec: 0, buckets: [], deferred: [], details: structuredClone(EMPTY_DETAILS),
      turns: [], turn_summary: emptyTurnSummary,
    },
    alerts: [],
    usage: {
      gemini: { calls: 0, uncached_input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_prompt_tokens: 0, total_tokens: 0, cache_hit_rate: 0, cold_start_count: 0, cold_start_tokens: 0, cold_start_share: 0, by_model: [], by_conversation: [], timeline: [], daily: [] },
      executors: { total_jobs: 0, offloaded_total_tokens: 0, input_tokens: 0, uncached_input_tokens: 0, cache_creation_tokens: 0, cached_input_tokens: 0, output_tokens: 0, cache_hit_rate: 0, cost_usd: 0, by_executor: [], by_model: [] },
    },
    settings,
  };
}
function executorUsage(inputBase, cachedBase, creationBase, outputBase, costBase, jobsBase, multiplier) {
  const input = round(inputBase * multiplier), cached = round(cachedBase * multiplier), creation = round(creationBase * multiplier), output = round(outputBase * multiplier);
  return {
    jobs: round(jobsBase * multiplier), input, cached, creation, output,
    uncached: Math.max(0, input - cached - creation), total: input + output,
    rate: cached / Math.max(1, input), cost: round(costBase * multiplier * 100) / 100,
  };
}
const usageRow = (usage, executor, model) => ({
  executor, model, jobs: usage.jobs, input_tokens: usage.input, uncached_input_tokens: usage.uncached,
  cache_creation_tokens: usage.creation, cached_input_tokens: usage.cached, output_tokens: usage.output,
  total_tokens: usage.total, cache_hit_rate: usage.rate, cost_usd: usage.cost,
});
const executorRow = (usage, executor) => { const { model, ...row } = usageRow(usage, executor); return row; };
function makeMonitorSnapshot(scenario, windowKey, requestedConvId, settingsOverride = {}) {
  const settings = defaultSettings(settingsOverride);
  const winMeta = WINDOW_SCALE[windowKey] ?? WINDOW_SCALE.since_reset;
  if (scenario === "empty_standby") return emptyMonitorSnapshot(windowKey, winMeta, settings);
  const conv = CONVERSATION_BANK[requestedConvId && CONVERSATION_BANK[requestedConvId] ? requestedConvId : defaultConvFor(scenario)];
  const limit = settings.context_window_override > 0 ? settings.context_window_override : conv.window_limit;
  const buffer = round(limit * 0.05);
  const free = Math.max(0, limit - conv.total_used_tokens - buffer);
  const s = winMeta.scale * (scenario === "heavy_alerts" ? 1.65 : scenario === "complex_swarm" ? 1.3 : scenario === "parallel_swarm" ? 1.1 : 0.75);
  const gemUncached = round(520_000 * s), gemCached = round(3_420_000 * s), gemOutput = round(64_000 * s);
  const coldCount = scenario === "heavy_alerts" ? Math.max(2, round(6 * winMeta.scale)) : Math.max(1, round(2 * winMeta.scale)), coldTokens = coldCount * 82_000;
  const execMultiplier = Math.max(1, winMeta.scale);
  const dsh = executorUsage(126_000, 96_400, 8_100, 11_800, 0.54, 1, execMultiplier), codex = executorUsage(210_200, 155_100, 12_200, 20_340, 0.92, 2, execMultiplier), claude = executorUsage(94_000, 68_500, 12_200, 5_120, 0.41, 1, execMultiplier);
  return {
    surface: "context_monitor", generated_at: BASE_NOW.toISOString(), window: windowKey,
    window_label: winMeta.label, window_start_iso: winMeta.startIso, active_conversation_id: conv.id,
    conversations: Object.values(CONVERSATION_BANK).map((item) => ({
      id: item.id, title: item.title, project_name: item.project_name, project_root: item.project_root, model: item.model,
      total_used_tokens: item.total_used_tokens, window_limit: limit, used_pct: percent(item.total_used_tokens, limit),
      latest_cache_hit_rate: item.turns.at(-1)?.cache_hit_rate ?? 0,
      turns_count: item.turns.filter((turn) => turn.kind === "turn").length,
      updated_at: item.turns.at(-1)?.created_at ?? BASE_NOW.toISOString(),
    })),
    context: {
      conversation_id: conv.id, title: conv.title, project_name: conv.project_name, model: conv.model, model_tier: "high",
      total_used_tokens: conv.total_used_tokens, window_limit: limit, used_pct: percent(conv.total_used_tokens, limit),
      autocompact_buffer_tokens: buffer, autocompact_buffer_pct: 5, free_space_tokens: free, free_space_pct: percent(free, limit),
      compaction_count: conv.compaction_count, last_compaction_at: conv.last_compaction_at,
      last_activity_at: conv.turns.at(-1)?.created_at ?? BASE_NOW.toISOString(), idle_sec: conv.idle_sec,
      buckets: structuredClone(conv.buckets),
      deferred: [
        { key: "mcp_tools_deferred", label: "MCP 工具 (延迟加载)", tokens: 7_930, count: 11 },
        { key: "skills_unloaded", label: "技能 (未加载)", tokens: 4_850, count: 4 },
      ],
      details: structuredClone(SHARED_DETAILS), turns: structuredClone(conv.turns), turn_summary: makeTurnSummary(conv.turns),
    },
    alerts: structuredClone(conv.alerts),
    usage: {
      gemini: {
        calls: round(48 * s), uncached_input_tokens: gemUncached, cached_input_tokens: gemCached, output_tokens: gemOutput, total_prompt_tokens: gemUncached + gemCached,
        total_tokens: gemUncached + gemCached + gemOutput, cache_hit_rate: gemCached / Math.max(1, gemUncached + gemCached), cold_start_count: coldCount,
        cold_start_tokens: coldTokens, cold_start_share: Math.min(0.92, coldTokens / Math.max(1, gemUncached)),
        by_model: [
          { model: MODEL_HYDROGEN, tier: "high", calls: round(28 * s), uncached_input_tokens: round(gemUncached * 0.62), cached_input_tokens: round(gemCached * 0.68), output_tokens: round(gemOutput * 0.65), cache_hit_rate: 0.879 },
          { model: MODEL_NEON, tier: "high", calls: round(14 * s), uncached_input_tokens: round(gemUncached * 0.28), cached_input_tokens: round(gemCached * 0.24), output_tokens: round(gemOutput * 0.25), cache_hit_rate: 0.842 },
          { model: "gemini-3-flash-preview", tier: "flash", calls: round(6 * s), uncached_input_tokens: round(gemUncached * 0.1), cached_input_tokens: round(gemCached * 0.08), output_tokens: round(gemOutput * 0.1), cache_hit_rate: 0.785 },
        ],
        by_conversation: [
          { conversation_id: "conv-heavy", title: CONVERSATION_BANK["conv-heavy"].title, project_name: PROJECT_APP.name, calls: round(24 * s), uncached_input_tokens: round(gemUncached * 0.56), cached_input_tokens: round(gemCached * 0.52), output_tokens: round(gemOutput * 0.55), cache_hit_rate: 0.83, cold_start_count: coldCount, last_active_at: isoMinus(28) },
          { conversation_id: "conv-swarm", title: CONVERSATION_BANK["conv-swarm"].title, project_name: PROJECT_PAY.name, calls: round(14 * s), uncached_input_tokens: round(gemUncached * 0.29), cached_input_tokens: round(gemCached * 0.34), output_tokens: round(gemOutput * 0.3), cache_hit_rate: 0.94, cold_start_count: 0, last_active_at: isoMinus(1) },
          { conversation_id: "conv-compact", title: CONVERSATION_BANK["conv-compact"].title, project_name: PROJECT_APP.name, calls: round(10 * s), uncached_input_tokens: round(gemUncached * 0.15), cached_input_tokens: round(gemCached * 0.14), output_tokens: round(gemOutput * 0.15), cache_hit_rate: 0.91, cold_start_count: 1, last_active_at: isoMinus(0.5) },
        ],
        timeline: buildTimeline(windowKey, s),
        daily: buildDailyCells(scenario === "heavy_alerts" ? 1.5 : 1.0, scenario === "heavy_alerts" ? 1.4 : 0.8),
      },
      executors: {
        total_jobs: round(4 * execMultiplier), offloaded_total_tokens: dsh.input + dsh.output + codex.input + codex.output + claude.input + claude.output,
        input_tokens: dsh.input + codex.input + claude.input, uncached_input_tokens: dsh.uncached + codex.uncached + claude.uncached,
        cache_creation_tokens: dsh.creation + codex.creation + claude.creation, cached_input_tokens: dsh.cached + codex.cached + claude.cached,
        output_tokens: dsh.output + codex.output + claude.output,
        cache_hit_rate: (dsh.cached + codex.cached + claude.cached) / Math.max(1, dsh.input + codex.input + claude.input),
        cost_usd: round((0.54 + 0.92 + 0.41) * execMultiplier * 100) / 100,
        by_executor: [executorRow(dsh, "dsh"), executorRow(codex, "codex"), executorRow(claude, "claude")],
        by_model: [usageRow(dsh, "dsh", EXECUTORS.dsh.model), usageRow(codex, "codex", EXECUTORS.codex.model), usageRow(claude, "claude", EXECUTORS.claude.model)],
      },
    },
    settings,
  };
}
function makeDashboardSnapshot(scenario, surface = "side_panel", granularity = "balanced") {
  const jobs = makeJobs(scenario), running = jobs.filter((job) => job.status === "running").length, completed = jobs.filter((job) => job.status === "completed").length;
  const activeRoot = ["parallel_swarm", "heavy_alerts", "complex_swarm"].includes(scenario) ? PROJECT_PAY.root : PROJECT_APP.root, activeName = activeRoot.split("/").pop();
  const focusBatch = jobs[0]?.batch_id ?? null, empty = scenario === "empty_standby", loopWarnings = jobs.filter((job) => job.loop_health === "warning").length;
  return {
    generated_at: NOW_SEC, surface, delegation_granularity: granularity,
    capabilities: { dsh: true, claude: true, codex: true, agentapi: true }, active_project: empty ? { project_root: "__all__", project_name: "全部项目" } : { project_root: activeRoot, project_name: activeName },
    projects: empty ? [] : [
      { project_root: PROJECT_PAY.root, project_name: PROJECT_PAY.name, total: scenario === "complex_swarm" ? 5 : 2, running },
      { project_root: PROJECT_APP.root, project_name: PROJECT_APP.name, total: 1, running: 0 },
    ],
    batches: focusBatch ? [{ batch_id: focusBatch, title: focusBatch, project_root: activeRoot, running, completed, failed: 0, created_at: isoMinus(15), updated_at: isoMinus(1) }] : [],
    focus_batch_id: focusBatch, focus_job_id: jobs[0]?.job_id ?? null, summary: { total: jobs.length, running, completed, failed: 0, cancelled: 0 },
    health_summary: { total_jobs: jobs.length, running_jobs: running, loop_tripped_jobs: 0, loop_warning_jobs: loopWarnings },
    project_health_summary: { total_jobs: jobs.length, running_jobs: running, loop_tripped_jobs: 0, loop_warning_jobs: loopWarnings },
    jobs,
  };
}
const noAttention = () => ({ active: false, code: "", source_job_id: "", resolved: false, resolved_by: "", resolved_by_job_id: "", resolved_at: null });
const activeAttention = (code, jobId, by = "", byJob = "", at = null) => ({ active: true, code, source_job_id: jobId, resolved: false, resolved_by: by, resolved_by_job_id: byJob, resolved_at: at });
const nodeAttention = (job, scenario, dismissed) => {
  if (job.attention && (job.attention.resolved || job.attention.active)) return job.attention;
  if (dismissed.has(job.job_id)) return { active: false, code: "failed", source_job_id: job.job_id, resolved: true, resolved_by: "dismissed", resolved_by_job_id: job.job_id, resolved_at: NOW_SEC - 20 };
  if (scenario === "complex_swarm" && job.job_id === "claude-3104-d4") return { active: true, code: "stalled", source_job_id: job.job_id, resolved: false, resolved_by: "", resolved_by_job_id: "", resolved_at: null };
  if (scenario === "complex_swarm" && job.job_id === "codex-3101-a1") {
    return { active: false, code: "failed", source_job_id: job.job_id, resolved: true, resolved_by: "downstream", resolved_by_job_id: "codex-3103-c3", resolved_at: NOW_SEC - 2400 };
  }
  return /fail|error|cancel/.test(String(job.status)) ? activeAttention("failed", job.job_id) : noAttention();
};
const mainUsage = (mon) => ({
  uncached_input_tokens: mon.usage.gemini.uncached_input_tokens, cached_tokens: mon.usage.gemini.cached_input_tokens, output_tokens: mon.usage.gemini.output_tokens,
  input_total_tokens: mon.usage.gemini.total_prompt_tokens, total_tokens: mon.usage.gemini.total_tokens, cache_hit_rate: mon.usage.gemini.cache_hit_rate,
  calls: mon.usage.gemini.calls, has_data: mon.usage.gemini.calls > 0,
});
const usageWindow = (mon) => ({
  total_tokens: mon.usage.gemini.total_tokens, input_tokens: mon.usage.gemini.total_prompt_tokens, output_tokens: mon.usage.gemini.output_tokens,
  cache_hit_rate: mon.usage.gemini.cache_hit_rate, cold_start_count: mon.usage.gemini.cold_start_count, local_tokens: mon.usage.executors.offloaded_total_tokens,
  local_cost_usd: mon.usage.executors.cost_usd, total_jobs: mon.usage.executors.total_jobs,
});
function makeJobNode(job, index, scenario, runtimeState) {
  const files = job.changed_files ?? [];
  const diffStat = files.map((entry) => ` ${entry.path} | ${(entry.additions ?? 0) + (entry.deletions ?? 0)} ${"+".repeat(Math.min(12, entry.additions ?? 0))}${"-".repeat(Math.min(12, entry.deletions ?? 0))}`).join("\n");
  return {
    id: job.job_id, kind: job.role === "reviewer" ? "reviewer" : "worker", title: job.task_title, executor: job.executor,
    model_provider: job.model_provider, model: job.resolved_model, status: job.status, orb_state: job.orb_state, activity: job.activity_label,
    diff_scope: job.verification?.diff_scope ?? { files_changed: 0, insertions: 0, deletions: 0, outside_allowed_paths: [] },
    review: job.verification?.review ?? null, changed_files: files.map((entry) => entry.path),
    changed_file_stats: files.map((entry) => ({ path: entry.path, additions: entry.additions ?? 0, deletions: entry.deletions ?? 0 })),
    diff_stat: diffStat, summary_excerpt: job.summary ?? "", elapsed_sec: 120, depends_on: job.depends_on ?? [],
    created_at: job.created_at ?? null, started_at: job.started_at ?? null, ended_at: job.finished_at ?? null,
    batch_id: job.batch_id ?? null, col: job.role === "reviewer" ? 2 : 1, row: job.role === "reviewer" ? 0 : index,
    effective_cwd: job.project_root, project_root: job.project_root, attention: nodeAttention(job, scenario, runtimeState.dismissed ?? new Set()),
  };
}
function makeBrainNode(priority, dash) {
  return {
    id: "brain", kind: "brain", title: "AGY 大脑", executor: "agy", model_provider: "google", model: MODEL_NEON,
    status: priority === "warn" || priority === "running" ? "running" : priority === "done" ? "completed" : "idle",
    orb_state: priority === "warn" ? "slow_warn" : priority === "running" ? "thinking" : priority === "done" ? "completed" : "queued",
    activity: priority === "warn" ? "处理卡点并调度后续任务" : priority === "running" ? "调度中" : "规划与汇总",
    diff_scope: { files_changed: 0, insertions: 0, deletions: 0, outside_allowed_paths: [] }, review: null, changed_files: [], diff_stat: "", summary_excerpt: "",
    elapsed_sec: 0, depends_on: [], created_at: null, started_at: null, ended_at: null, batch_id: dash.focus_batch_id ?? null, col: 0, row: 0,
    effective_cwd: dash.active_project.project_root, project_root: dash.active_project.project_root, attention: noAttention(),
  };
}
function makeEdges(jobs) {
  const edges = [], nodeIds = new Set(["brain", ...jobs.map((job) => job.job_id)]), seen = new Set();
  const addEdge = (from, to) => {
    if (from === to || !nodeIds.has(from) || !nodeIds.has(to) || seen.has(`${from}|${to}`)) return;
    seen.add(`${from}|${to}`); edges.push({ from, to });
  };
  const reviewerJobId = jobs.find((job) => job.role === "reviewer")?.job_id ?? null;
  const jobIds = new Set(jobs.map((job) => job.job_id));
  for (const job of jobs) {
    const deps = (job.depends_on ?? []).filter((dep) => dep !== job.job_id && jobIds.has(dep));
    if (deps.length > 0) for (const dep of deps) addEdge(dep, job.job_id);
    else if (job.role === "reviewer" && reviewerJobId) {
      for (const worker of jobs.filter((entry) => entry.role !== "reviewer")) addEdge(worker.job_id, job.job_id);
    } else addEdge("brain", job.job_id);
  }
  return edges;
}
function makeScorecard(jobs, mon, pending) {
  const completed = jobs.filter((job) => job.status === "completed"), running = jobs.filter((job) => job.status === "running"), failed = jobs.filter((job) => job.status === "failed" || job.status === "cancelled");
  const tokens = sum(jobs, (job) => job.telemetry?.total_tokens), cached = sum(jobs, (job) => job.telemetry?.cached_input_tokens);
  const input = sum(jobs, (job) => job.telemetry?.input_tokens), netNew = sum(jobs, (job) => job.telemetry?.net_new_input_tokens);
  const toolCalls = sum(jobs, (job) => job.telemetry?.tool_calls), brainTokens = mon.context.total_used_tokens;
  const byExecutor = { dsh: { tasks: 0, tokens: 0 }, claude: { tasks: 0, tokens: 0 }, codex: { tasks: 0, tokens: 0 } };
  for (const job of jobs) { if (!(job.executor in byExecutor)) continue; byExecutor[job.executor].tasks += 1; byExecutor[job.executor].tokens += job.telemetry?.total_tokens ?? 0; }
  for (const key of Object.keys(byExecutor)) byExecutor[key].token_share = tokens > 0 ? round((byExecutor[key].tokens / tokens) * 1000) / 10 : 0;
  return {
    tasks_total: jobs.length, tasks_completed: completed.length, tasks_running: running.length, tasks_failed: failed.length, subagent_tokens_total: tokens, subagent_cached_tokens: cached,
    subagent_cache_hit_rate: input > 0 ? round((cached / input) * 10_000) / 100 : 0,
    subagent_tool_calls: toolCalls, subagent_wall_ms: jobs.reduce((total, job) => total + round((job.elapsed_sec ?? 0) * 1000), 0), by_executor: byExecutor, brain_context_tokens: brainTokens, brain_context_limit: mon.context.window_limit,
    brain_used_pct: mon.context.used_pct, offload_ratio: tokens + brainTokens > 0 ? round((tokens / (tokens + brainTokens)) * 1000) / 10 : 0,
    offload_ratio_basis: "子代理总 token / (子代理总 token + 当前会话主脑上下文 token)，单位百分比。", estimated_brain_tokens_saved: netNew,
    estimated_brain_tokens_saved_basis: "保守下限：子代理遥测中的净新增输入 token 合计（不含输出与主脑重放成本）。", pending_completions_count: pending.length,
    comparison: {
      main: mainUsage(mon),
      subagents: {
        uncached_input_tokens: netNew, cached_tokens: cached, output_tokens: sum(jobs, (job) => job.telemetry?.output_tokens),
        total_tokens: jobs.reduce((total, job) => total + (job.telemetry?.input_tokens ?? 0) + (job.telemetry?.output_tokens ?? 0), 0),
        cache_hit_rate: input > 0 ? cached / input : null, job_count: jobs.length, tool_calls: toolCalls, has_data: jobs.length > 0,
      },
    },
    inputs: { brain_tokens_in_window: mon.usage.gemini.total_tokens, subagent_net_new_input_tokens: netNew, measured_at: NOW_SEC },
  };
}
function makeCockpitSnapshot(scenario, windowKey, convId, surface, runtimeState) {
  const dash = makeDashboardSnapshot(scenario, surface, runtimeState.granularity), mon = makeMonitorSnapshot(scenario, windowKey, convId, runtimeState.settings);
  const jobs = dash.jobs, running = jobs.filter((job) => job.status === "running").length;
  const priority = jobs.some((job) => job.loop_health === "warning") ? "warn" : running > 0 ? "running" : jobs.length > 0 ? "done" : "idle";
  const nodes = [makeBrainNode(priority, dash), ...jobs.map((job, index) => makeJobNode(job, index, scenario, runtimeState))], edges = makeEdges(jobs);
  for (const job of jobs) {
    if (job.telemetry && job.telemetry.net_new_input_tokens === undefined) {
      job.telemetry.net_new_input_tokens = Math.max(0, (job.telemetry.input_tokens ?? 0) - (job.telemetry.cached_input_tokens ?? 0));
    }
  }
  const completedJobs = jobs.filter((job) => job.status === "completed"), runningJobs = jobs.filter((job) => job.status === "running");
  const pending = scenario === "complex_swarm" && completedJobs[0] ? [{
    id: completedJobs[0].job_id, job_id: completedJobs[0].job_id, task_title: completedJobs[0].task_title,
    executor: completedJobs[0].executor, completed_at: NOW_SEC - 120, wake_deferred_at: NOW_SEC - 30,
  }] : [];
  const scorecard = makeScorecard(jobs, mon, pending), forcedBrain = ({ v5_brain_idle: "idle", v5_brain_working: "working", v5_brain_warning: "warning", v5_brain_error: "error" })[scenario] ?? null;
  const attentionOpen = nodes.filter((node) => node.attention?.active === true).length;
  const brainState = forcedBrain ?? (runningJobs.length > 0 ? "working" : attentionOpen > 0 ? "error" : mon.context.used_pct >= (runtimeState.settings.context_warn_pct ?? 60) || pending.length > 0 ? "warning" : "idle");
  const brainSubagents = forcedBrain ? (forcedBrain === "working" ? Math.max(1, runningJobs.length) : 0) : runningJobs.length;
  const hotspotJob = jobs.find((entry) => entry.loop_health === "warning");
  const hotspot = hotspotJob ? { job_id: hotspotJob.job_id, title: "任务停滞预警", severity: "warning", message: hotspotJob.loop_warning_reason || hotspotJob.activity_label || "任务长时间没有新输出" } : null;
  return {
    generated_at: dash.generated_at,
    brain: { state: brainState, brain_active: forcedBrain ? forcedBrain === "working" : false, active_subagents: brainSubagents, source: brainState === "working" ? "subagents" : "idle", reason: brainState === "idle" ? null : `ui_fixture:${brainState}` },
    project_root: dash.active_project.project_root, project_name: dash.active_project.project_name, capabilities: dash.capabilities, delegation_granularity: dash.delegation_granularity, priority_state: priority,
    pulse: { tone: priority, label: running > 0 ? `${running} 个子任务运行中` : jobs.length ? "本批已完成" : "待命中", active_count: running, completed_count: dash.summary.completed, total_count: jobs.length, hotspot },
    topology: { batch_id: dash.focus_batch_id, nodes, edges },
    context: {
      conversation_id: mon.active_conversation_id, total_tokens: mon.context.total_used_tokens, window_limit: mon.context.window_limit, used_pct: mon.context.used_pct,
      warn_tokens: mon.settings.compact_warn_tokens, cache_hit_rate: mon.context.turn_summary.latest_cache_hit_rate, is_latest_cold_start: mon.context.turn_summary.latest_is_cold_start, idle_sec: mon.context.idle_sec,
      ttl_risk: mon.context.total_used_tokens >= 100_000 && mon.context.idle_sec >= 210, ttl_remaining_sec: Math.max(0, 300 - mon.context.idle_sec),
      buckets: mon.context.buckets, recent_turns: mon.context.turns.slice(-12), turns: mon.context.turns, turn_summary: mon.context.turn_summary,
      deferred: mon.context.deferred, details: mon.context.details, conversations: mon.conversations, alerts: mon.alerts,
      usage_5h: usageWindow(mon), usage_since_reset: usageWindow(mon), usage_windows: {}, usage_window: mon.window, usage_window_label: mon.window_label, usage_window_start_iso: mon.window_start_iso,
      brain_tokens: mon.usage.gemini.total_tokens, brain_turns: mon.usage.gemini.calls, local_tokens: mon.usage.executors.offloaded_total_tokens,
      local_turns: sum(jobs, (job) => job.telemetry?.turns), local_cost_usd: mon.usage.executors.cost_usd, offload_pct: 28,
      saved_tokens_estimate: Math.max(0, mon.usage.executors.offloaded_total_tokens), settings: mon.settings,
      total_used_tokens: mon.context.total_used_tokens, ttl_warning_enabled: runtimeState.settings.ttl_warning_enabled ?? true, ttl_window_sec: (runtimeState.settings.ttl_warning_minutes ?? 5) * 60,
      ttl_remaining_sec: Math.max(0, (runtimeState.settings.ttl_warning_minutes ?? 5) * 60 - mon.context.idle_sec),
      warn_pct: runtimeState.settings.context_warn_pct ?? 60, critical_pct: runtimeState.settings.context_critical_pct ?? 80,
      active_project_root: dash.active_project.project_root, session_usage: mainUsage(mon), main_session_usage: mainUsage(mon),
    },
    dashboard: dash, session: { conversation_id: mon.active_conversation_id, title: mon.context.title, scoped: true },
    pending_completions: pending, pending_completions_count: pending.length, session_scorecard: scorecard, project_name: dash.active_project.project_name,
    settings: {
      delegation_granularity: runtimeState.granularity, default_executor: runtimeState.defaultExecutor || "dsh", context_warn_pct: runtimeState.settings.context_warn_pct ?? 60,
      context_critical_pct: runtimeState.settings.context_critical_pct ?? 80, ttl_warning_enabled: runtimeState.settings.ttl_warning_enabled ?? true,
      ttl_warning_minutes: runtimeState.settings.ttl_warning_minutes ?? 5, language: runtimeState.settings.language ?? "auto",
    },
    executors: runtimeState.executors || [
      { name: "dsh", available: true, path: "/usr/local/bin/dsh", version: "4.1.2", is_default: runtimeState.defaultExecutor === "dsh" }, { name: "claude", available: true, path: "/usr/local/bin/claude", version: "2.1.0", is_default: runtimeState.defaultExecutor === "claude" },
      { name: "codex", available: true, path: "/usr/local/bin/codex", version: "5.3.1", is_default: runtimeState.defaultExecutor === "codex" },
    ],
    doctor: {
      platform: "darwin", arch: "arm64", node_version: "v22.14.0",
      git_available: true, git_version: "git version 2.43.0",
      sqlite_mode: "node:sqlite", data_dir_writable: true,
      wake_status: "ready", wake_detail: "1 live hub",
      default_executor: runtimeState.defaultExecutor || "dsh",
      executors: [
        { name: "dsh", available: true, version: "4.1.2", path_redacted: "~/bin/dsh" },
        { name: "claude", available: scenario !== "empty_standby", version: "2.1.0", path_redacted: "~/bin/claude" },
        { name: "codex", available: scenario !== "empty_standby", version: "5.3.1", path_redacted: "~/bin/codex" },
      ],
      storage: { total_bytes: 184_320_000 + jobs.length * 42_000, jobs_count: 126 + jobs.length, orphan_worktrees_count: scenario === "empty_standby" ? 0 : 2 },
      checked_at: BASE_NOW.toISOString(),
    },
    attention_open_count: nodes.filter((node) => node.attention?.active === true).length,
    default_executor: runtimeState.defaultExecutor || "dsh",
  };
}
const ok = (structuredContent, text = structuredContent) => ({ content: [{ type: "text", text: JSON.stringify(text) }], structuredContent, isError: false });
export function createFixtureResponder(customPayload = null) {
  const runtimeState = { granularity: "balanced", settings: {}, dismissed: new Set(), defaultExecutor: "dsh", executors: null };
  return function handleTool(scenario, surface, rawToolName, args = {}) {
    const toolName =
      rawToolName === "cockpit_state"
        ? "app_job_action"
        : rawToolName === "job_action"
          ? "app_job_action"
          : rawToolName === "context_monitor_action"
            ? "app_context_monitor_action"
            : rawToolName;
    if (scenario === "custom_json" && customPayload) {
      if (toolName === "app_context_monitor_action" && customPayload.context) return ok(customPayload, { ok: true });
      if (customPayload.dashboard && customPayload.topology) return ok(customPayload, { ok: true });
    }
    const windowKey = args.window || "since_reset", convId = args.conversation_id || null;
    if (toolName === "app_context_monitor_action") {
      if (args.action === "update_settings" && args.settings) Object.assign(runtimeState.settings, args.settings);
      const mon = makeMonitorSnapshot(scenario, windowKey, convId, runtimeState.settings);
      return ok(mon, { window: mon.window, total_used_tokens: mon.context.total_used_tokens });
    }
    if (toolName === "app_job_action") {
      if (args.action === "set_granularity" && args.granularity) runtimeState.granularity = args.granularity;
      if (args.action === "update_monitor_settings" && args.settings) Object.assign(runtimeState.settings, args.settings);
      if (args.action === "update_settings" && args.settings) {
        Object.assign(runtimeState.settings, args.settings);
        if (args.settings.delegation_granularity) runtimeState.granularity = args.settings.delegation_granularity;
        if (args.settings.default_executor) runtimeState.defaultExecutor = args.settings.default_executor;
      }
      if (args.action === "dismiss_attention" && args.job_id) {
        runtimeState.dismissed.add(args.job_id);
        return ok({ ok: true, action: "dismiss_attention", attention_open_count: 0 }, { ok: true, action: "dismiss_attention" });
      }
      if (args.action === "cleanup_storage") {
        const cockpit = makeCockpitSnapshot(scenario, windowKey, convId, surface, runtimeState);
        const reclaimed = cockpit.doctor.storage.total_bytes;
        const removedWorktrees = cockpit.doctor.storage.orphan_worktrees_count;
        cockpit.doctor.storage = { total_bytes: 0, jobs_count: cockpit.doctor.storage.jobs_count, orphan_worktrees_count: 0 };
        return ok(cockpit, {
          ok: true, action: "cleanup_storage", removed_jobs: 0, removed_worktrees: removedWorktrees,
          reclaimed_bytes: reclaimed, storage: cockpit.doctor.storage,
        });
      }
      if (args.action === "probe_executors") {
        const available = scenario !== "empty_standby";
        runtimeState.executors = [
          { name: "dsh", available: true, path: "/usr/local/bin/dsh", version: "4.1.2", is_default: runtimeState.defaultExecutor === "dsh" },
          { name: "claude", available, path: "/usr/local/bin/claude", version: "2.1.0", is_default: runtimeState.defaultExecutor === "claude" },
          { name: "codex", available, path: "/usr/local/bin/codex", version: "5.3.1", is_default: runtimeState.defaultExecutor === "codex" },
        ];
        return ok({ ok: true, action: "probe_executors", executors: runtimeState.executors }, { ok: true, action: "probe_executors" });
      }
      if (["get_cockpit_state", "set_granularity", "update_monitor_settings", "update_settings"].includes(args.action)) {
        const cockpit = makeCockpitSnapshot(scenario, windowKey, convId, surface, runtimeState);
        return ok(cockpit, { ok: true, priority_state: cockpit.priority_state });
      }
      if (args.action === "get_details") {
        const jobs = makeJobs(scenario), found = jobs.find((job) => job.job_id === args.job_id) ?? jobs[0] ?? {};
        return ok({ details: found }, found);
      }
      const dash = makeDashboardSnapshot(scenario, surface, runtimeState.granularity);
      return ok(dash, { jobs: dash.summary.total });
    }
    if (["app_get_dashboard_state", "open_side_panel"].includes(toolName)) {
      const dash = makeDashboardSnapshot(scenario, surface, runtimeState.granularity);
      return ok(dash, { jobs: dash.summary.total });
    }
    return { content: [{ type: "text", text: "{}" }], isError: false };
  };
}
