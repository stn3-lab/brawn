// Context-window breakdown, turn summaries and threshold/alert evaluation
// collaborator.

import { roundHalfEven } from "../../shared/utils";
import {
  AUTOCOMPACT_RATIO,
  CONTEXT_CRITICAL_PCT,
  CONTEXT_WARN_PCT,
  DEFAULT_STATIC_OVERHEAD,
  Dict,
  INTERNAL_WINDOW_OVERRIDE,
  MAX_TURNS,
  MonitorSettingsV2,
  TTL_WARNING_ENABLED,
  TTL_WARNING_MINUTES,
} from "./types";
import {
  asInt,
  average,
  estimateTokens,
  isModelTurnStep,
  iso,
  reconcileContextBuckets,
  sessionUsageFromSteps,
  windowLimitFor,
} from "./helpers";
import type { HostContextProvider } from "../../adapters/types";
import { ResourcesMonitor } from "./resources";

// -- contexts ----------------------------------------------------------

export function measureMessages(
  activeSteps: Dict[],
  latestCheckpoint: Dict | null,
  provider?: HostContextProvider | null,
): number {
  let total = 0;
  for (const step of activeSteps) {
    if (step.type === "USER_INPUT") {
      total += estimateTokens(step.content);
    } else if (isModelTurnStep(step, provider)) {
      total += estimateTokens(step.content);
      total += estimateTokens(step.thinking);
      if (step.tool_calls.length > 0) {
        total += estimateTokens(JSON.stringify(step.tool_calls));
      }
    } else if (step.type === "GENERIC" || step.type === "SYSTEM_MESSAGE") {
      total += estimateTokens(step.content);
    }
  }
  if (latestCheckpoint !== null && activeSteps.length > 0 && activeSteps[0] === latestCheckpoint) {
    const summaryTokens = Math.max(
      estimateTokens(latestCheckpoint.content),
      Math.max(0, asInt(latestCheckpoint.output_tokens)),
    );
    total += summaryTokens > 0 ? summaryTokens : 2_000;
  }
  return total;
}

export function publicTurn(turn: Dict): Dict {
  return {
    step_index: turn.step_index,
    turn_number: turn.turn_number,
    kind: turn.kind,
    created_at: turn.created_at,
    model: turn.model,
    model_tier: turn.model_tier,
    label: turn.label,
    input_tokens: turn.input_tokens,
    cache_read_tokens: turn.cache_read_tokens,
    output_tokens: turn.output_tokens,
    total_prompt_tokens: turn.total_prompt_tokens,
    cache_hit_rate: turn.cache_hit_rate,
    is_cold_start: turn.is_cold_start,
    gap_sec: turn.gap_sec,
    in_active_window: turn.in_active_window,
  };
}

export function turnSummary(turns: Dict[]): Dict {
  const modelTurns = turns.filter((turn) => turn.kind === "turn");
  const active = modelTurns.filter((turn) => turn.in_active_window);
  const allCold = modelTurns.filter((turn) => turn.is_cold_start);
  const latest = active.length > 0 ? active[active.length - 1] : null;
  return {
    active_turns: active.length,
    active_avg_cache_hit_rate: average(active.map((turn) => turn.cache_hit_rate)),
    active_cold_starts: active.filter((turn) => turn.is_cold_start).length,
    all_turns: modelTurns.length,
    all_avg_cache_hit_rate: average(modelTurns.map((turn) => turn.cache_hit_rate)),
    all_cold_starts: allCold.length,
    all_cold_start_tokens: allCold.reduce((sum, turn) => sum + turn.input_tokens, 0),
    latest_cache_hit_rate: latest ? latest.cache_hit_rate : 0,
    latest_is_cold_start: Boolean(latest && latest.is_cold_start),
  };
}

/**
 * Folds conversation state into the context-window payload. Resource
 * discovery is delegated to the injected resources collaborator.
 */
export class ContextBuilderMonitor {
  constructor(readonly resources: ResourcesMonitor) {}

  emptyContext(_settings: MonitorSettingsV2): Dict {
    const limit = windowLimitFor("", INTERNAL_WINDOW_OVERRIDE);
    const ttlWindowSec = TTL_WARNING_MINUTES * 60;
    return {
      conversation_id: null,
      title: "",
      project_name: "",
      model: "",
      model_tier: "other",
      total_used_tokens: 0,
      window_limit: limit,
      used_pct: 0,
      autocompact_buffer_tokens: roundHalfEven(limit * AUTOCOMPACT_RATIO),
      autocompact_buffer_pct: roundHalfEven(AUTOCOMPACT_RATIO * 100, 2),
      free_space_tokens: limit,
      free_space_pct: 100,
      compaction_count: 0,
      last_compaction_at: null,
      last_activity_at: null,
      idle_sec: 0,
      buckets: [
        ["messages", "消息"],
        ["system_prompt", "系统提示"],
        ["system_tools", "系统工具"],
        ["mcp_tools", "MCP 工具"],
        ["skills", "技能"],
        ["memory_files", "规则与记忆"],
        ["host_context", "宿主上下文"],
      ].map(([key, label]) => ({
        key,
        label,
        tokens: 0,
        pct: 0,
        estimated: key !== "messages",
        expandable: ["mcp_tools", "skills", "memory_files"].includes(key),
        count: 0,
      })),
      deferred: [
        { key: "mcp_tools_deferred", label: "MCP 工具 (延迟加载)", tokens: 0, count: 0 },
        { key: "skills_unloaded", label: "技能 (未加载)", tokens: 0, count: 0 },
      ],
      details: {
        mcp_tools: { total_count: 0, loaded_count: 0, servers: [] },
        skills: { total_count: 0, loaded_count: 0, items: [] },
        memory_files: { total_count: 0, items: [] },
      },
      turns: [],
      turn_summary: turnSummary([]),
      warn_pct: CONTEXT_WARN_PCT,
      critical_pct: CONTEXT_CRITICAL_PCT,
      ttl_warning_enabled: TTL_WARNING_ENABLED,
      ttl_window_sec: ttlWindowSec,
      ttl_remaining_sec: ttlWindowSec,
      ttl_risk: false,
      active_project_root: null,
      session_usage: sessionUsageFromSteps([]),
      main_session_usage: sessionUsageFromSteps([]),
    };
  }

  buildContext(
    conversation: Dict | null,
    settings: MonitorSettingsV2,
    now: Date,
  ): Dict {
    if (conversation === null) {
      return this.emptyContext(settings);
    }

    const steps: Dict[] = conversation.steps;
    let latestCheckpointPos = -1;
    let latestCheckpoint: Dict | null = null;
    for (let position = 0; position < steps.length; position += 1) {
      const step = steps[position];
      if (step.type === "CHECKPOINT") {
        latestCheckpointPos = position;
        latestCheckpoint = step;
      }
    }
    const activeSteps = latestCheckpointPos >= 0 ? steps.slice(latestCheckpointPos) : steps;

    const latestUsage: Dict | null = conversation.latest_usage_step;
    let totalUsed = latestUsage
      ? latestUsage.input_tokens + latestUsage.cache_read_tokens
      : 0;
    const stepContextWindow = asInt(
      latestUsage?.contextWindow ??
        latestUsage?.context_window ??
        conversation.context_window,
      0,
    );
    const limit =
      stepContextWindow > 0
        ? stepContextWindow
        : windowLimitFor(conversation.model, INTERNAL_WINDOW_OVERRIDE);
    const autocompactBuffer = roundHalfEven(limit * AUTOCOMPACT_RATIO);

    const convHostId =
      typeof conversation.host_id === "string" && conversation.host_id.trim()
        ? conversation.host_id.trim()
        : null;
    const { adapter: convAdapter } = this.resources.state.resolveAdapterForHost(convHostId);
    const mcp = this.resources.mcpContext(this.resources.scanMcp(convHostId), activeSteps);
    const skills = this.resources.skillsContext(this.resources.scanSkills(convHostId), activeSteps);
    const memoryItems = this.resources.memoryFiles(conversation.project_root, convHostId);
    const memoryTotal = memoryItems.reduce((sum, item) => sum + item.tokens, 0);
    const skillsTotal = skills.index_tokens + skills.loaded_tokens;
    const mcpLoaded = mcp.loaded_tokens;

    const provider = convAdapter.getContextProvider?.() ?? null;
    const firstModel =
      steps.find(
        (step) =>
          isModelTurnStep(step, provider) &&
          step.input_tokens + step.cache_read_tokens > 0,
      ) ?? null;
    const firstUser = steps.find((step) => step.type === "USER_INPUT") ?? null;
    let staticOverhead: number;
    if (firstModel === null) {
      staticOverhead = DEFAULT_STATIC_OVERHEAD;
    } else {
      const firstPrompt = firstModel.input_tokens + firstModel.cache_read_tokens;
      const firstUserTokens = firstUser ? estimateTokens(firstUser.content) : 0;
      const residual = firstPrompt - firstUserTokens - skillsTotal - memoryTotal - mcpLoaded;
      staticOverhead = Math.max(
        2_000,
        Math.min(residual, Math.max(2_000, Math.min(firstPrompt, 200_000))),
      );
    }
    if (totalUsed === 0 && latestCheckpoint !== null && Boolean(firstUser?.content_truncated)) {
      // Pre-compaction turn 1 can include truncated huge attachments that inflate
      // `residual`; clamp synthesized static overhead only when turn-1 input was truncated.
      staticOverhead = Math.min(staticOverhead, 25_000);
    }
    const systemPrompt = roundHalfEven(staticOverhead * 0.55);
    const systemTools = staticOverhead - systemPrompt;

    const rawMessages = measureMessages(activeSteps, latestCheckpoint, provider);
    const bucketTokens: Dict = {
      messages: rawMessages,
      system_prompt: systemPrompt,
      system_tools: systemTools,
      mcp_tools: mcpLoaded,
      skills: skillsTotal,
      memory_files: memoryTotal,
      host_context: 0,
    };
    if (totalUsed > 0) {
      // `totalUsed` is the authoritative prompt occupancy from the latest
      // model turn (`input_tokens + cache_read_tokens`). The heuristic
      // buckets can be a few K short (host-injected instructions, tool schemas
      // we do not enumerate, attachments) or, after compaction, slightly over.
      // The helper attributes the residual to `host_context` and trims fixed
      // buckets proportionally when they exceed the authoritative total, so the
      // returned buckets always sum to exactly `totalUsed`.
      totalUsed = reconcileContextBuckets(bucketTokens, totalUsed);
    } else if (latestCheckpoint !== null) {
      totalUsed =
        bucketTokens.messages +
        bucketTokens.system_prompt +
        bucketTokens.system_tools +
        bucketTokens.mcp_tools +
        bucketTokens.skills +
        bucketTokens.memory_files +
        bucketTokens.host_context;
    } else {
      // A pending first turn has no authoritative prompt usage yet: report a
      // clean zero rather than inventing heuristic buckets.
      for (const key of Object.keys(bucketTokens)) {
        bucketTokens[key] = 0;
      }
    }

    const definitions: Array<[string, string, number, boolean, boolean]> = [
      ["messages", "消息", activeSteps.length, false, false],
      ["system_prompt", "系统提示", 0, true, false],
      ["system_tools", "系统工具", 0, true, false],
      ["mcp_tools", "MCP 工具", mcp.loaded_count, true, true],
      ["skills", "技能", skills.total_count, true, true],
      ["memory_files", "规则与记忆", memoryItems.length, true, true],
      ["host_context", "宿主上下文", 0, true, false],
    ];
    const buckets = definitions.map(([key, label, count, estimated, expandable]) => ({
      key,
      label,
      tokens: bucketTokens[key],
      pct:
        limit > 0
          ? roundHalfEven((bucketTokens[key] / limit) * 100, 2)
          : 0,
      estimated,
      expandable,
      count,
    }));

    const deferred = [
      {
        key: "mcp_tools_deferred",
        label: "MCP 工具 (延迟加载)",
        tokens: mcp.deferred_tokens,
        count: mcp.deferred_count,
      },
      {
        key: "skills_unloaded",
        label: "技能 (未加载)",
        tokens: skills.deferred_tokens,
        count: Math.max(0, skills.total_count - skills.loaded_count),
      },
    ];

    const turns: Dict[] = conversation.turns;
    const publicTurns = turns.slice(-MAX_TURNS).map(publicTurn);
    const lastActivity: Date = conversation.updated_dt;
    const idleSec = Math.max(0, (now.getTime() - lastActivity.getTime()) / 1000);
    const freeTokens = Math.max(0, limit - totalUsed - autocompactBuffer);
    const ttlWindowSec = TTL_WARNING_MINUTES * 60;
    const ttlWarnSec = Math.min(90, ttlWindowSec * 0.35);
    const ttlRemainingSec = Math.max(0, ttlWindowSec - idleSec);
    const ttlRisk =
      TTL_WARNING_ENABLED &&
      totalUsed >= 100_000 &&
      ttlRemainingSec <= ttlWarnSec;

    return {
      conversation_id: conversation.id,
      ...(convHostId ? { host_id: convHostId } : {}),
      title: conversation.title,
      project_name: conversation.project_name,
      model: conversation.model,
      model_tier: conversation.model_tier,
      total_used_tokens: totalUsed,
      window_limit: limit,
      used_pct: limit > 0 ? roundHalfEven((totalUsed / limit) * 100, 2) : 0,
      autocompact_buffer_tokens: autocompactBuffer,
      autocompact_buffer_pct:
        limit > 0 ? roundHalfEven((autocompactBuffer / limit) * 100, 2) : 0,
      free_space_tokens: freeTokens,
      free_space_pct: limit > 0 ? roundHalfEven((freeTokens / limit) * 100, 2) : 0,
      compaction_count: steps.filter((step) => step.type === "CHECKPOINT").length,
      last_compaction_at: latestCheckpoint ? iso(latestCheckpoint.created_at) : null,
      last_activity_at: iso(lastActivity),
      idle_sec: roundHalfEven(idleSec, 1),
      buckets,
      deferred,
      details: {
        mcp_tools: {
          total_count: mcp.total_count,
          loaded_count: mcp.loaded_count,
          servers: mcp.servers,
        },
        skills: {
          total_count: skills.total_count,
          loaded_count: skills.loaded_count,
          items: skills.items,
        },
        memory_files: {
          total_count: memoryItems.length,
          items: memoryItems,
        },
      },
      turns: publicTurns,
      turn_summary: turnSummary(turns),
      warn_pct: CONTEXT_WARN_PCT,
      critical_pct: CONTEXT_CRITICAL_PCT,
      ttl_warning_enabled: TTL_WARNING_ENABLED,
      ttl_window_sec: ttlWindowSec,
      ttl_remaining_sec: roundHalfEven(ttlRemainingSec, 1),
      ttl_risk: ttlRisk,
      active_project_root: conversation.project_root ?? null,
      session_usage: sessionUsageFromSteps(steps, provider),
      main_session_usage: sessionUsageFromSteps(steps, provider),
    };
  }
}
