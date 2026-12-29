import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { TOOL_DEFINITIONS } from "../../src/mcp/server";
import { EXTRA_TOOL_SPECS } from "../../src/mcp/tools";
import { HIGH_TRUST_ORCHESTRATOR_BRIEF } from "../../src/shared/session_orchestration";
import { PLUGIN_ROOT } from "../helpers/pluginRoot";

/// <reference lib="dom" />
// A zero-cost static contract for the resident prompt.
//
// The resident prompt (`rules/AGENTS.md`) is injected into every single turn, so
// letting it grow is a permanent tax on the context window. This suite caps its
// size, asserts that the non-negotiable behavioral invariants survive edits to
// either prompt, rejects retired terminology, and cross-checks every Brawn
// tool/argument the prompts mention against the real MCP schema so the prompt can
// never drift away from the code.



type Dict = Record<string, any>;

const PLUGIN_DIR = PLUGIN_ROOT;
const RULES_PATH = path.join(PLUGIN_DIR, "rules", "AGENTS.md");
const SKILL_PATH = path.join(PLUGIN_DIR, "skills", "brawn", "SKILL.md");
const CODEX_SKILL_PATH = path.join(
  PLUGIN_DIR,
  "codex-plugin",
  "plugins",
  "brawn",
  "skills",
  "brawn",
  "SKILL.md",
);
const SELF_IMPROVE_PATH = path.join(PLUGIN_DIR, ".agents", "skills", "self-improve", "SKILL.md");
const DEVELOPMENT_PATH = path.join(PLUGIN_DIR, "DEVELOPMENT.md");
const README_PATH = path.join(PLUGIN_DIR, "README.md");

// A resident prompt is paid for on every turn. These ceilings are intentionally
// tight enough to catch re-inflation, with a small margin above the current text.
const MAX_RULE_LINES = 32;
const MAX_RULE_CHARS = 3000;
const MIN_RULE_LINES = 16;

const RULES = fs.readFileSync(RULES_PATH, "utf8");
const SKILL = fs.readFileSync(SKILL_PATH, "utf8");
const CODEX_SKILL = fs.readFileSync(CODEX_SKILL_PATH, "utf8");
const PROMPTS: Array<[string, string]> = [
  ["rules/AGENTS.md", RULES],
  ["skills/brawn/SKILL.md", SKILL],
];
const ALL_ORCHESTRATION_PROMPTS: Array<[string, string]> = [
  ...PROMPTS,
  ["HIGH_TRUST_ORCHESTRATOR_BRIEF", HIGH_TRUST_ORCHESTRATOR_BRIEF],
];

const toolByName = new Map<string, Dict>(
  (TOOL_DEFINITIONS as Dict[]).map((tool) => [String(tool.name), tool]),
);
const codexToolByName = new Map<string, Dict>([
  ...toolByName.entries(),
  ...Object.values(EXTRA_TOOL_SPECS).map((spec): [string, Dict] => {
    const schema = z.toJSONSchema(z.object(spec.shape)) as Dict;
    delete schema.$schema;
    return [spec.name, { name: spec.name, description: spec.description, inputSchema: schema }];
  }),
]);

/** Every property name anywhere in a tool's input schema. */
function schemaPropertyNames(tool: Dict): Set<string> {
  const names = new Set<string>();
  const stack: unknown[] = [tool.inputSchema];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      stack.push(...node);
      continue;
    }
    const record = node as Dict;
    for (const [key, value] of Object.entries(record)) {
      if (key === "properties" && value && typeof value === "object") {
        for (const [prop, subSchema] of Object.entries(value as Dict)) {
          names.add(prop);
          stack.push(subSchema);
        }
        continue;
      }
      if (typeof value === "object") stack.push(value);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Resident prompt size
// ---------------------------------------------------------------------------

test("resident rules stay within their line and character budget", () => {
  const lines = RULES.replace(/\n$/, "").split("\n").length;
  assert.ok(
    lines <= MAX_RULE_LINES,
    `rules/AGENTS.md must stay <= ${MAX_RULE_LINES} lines (currently ${lines}); ` +
      "move extra operational detail into skills/brawn/SKILL.md",
  );
  assert.ok(
    lines >= MIN_RULE_LINES,
    `rules/AGENTS.md collapsed to ${lines} lines; it must still carry the non-negotiable core ` +
      `(>= ${MIN_RULE_LINES} lines). Detail belongs in the skill, but principle does not disappear.`,
  );
  assert.ok(
    RULES.length <= MAX_RULE_CHARS,
    `rules/AGENTS.md must stay <= ${MAX_RULE_CHARS} chars (currently ${RULES.length}); ` +
      "every resident character is replayed on every turn",
  );
});

test("brawn skill covers /brawn toggle, delegation triggers, and core tools", () => {
  assert.match(SKILL, /\/brawn/);
  assert.match(SKILL, /\/brawn off/);
  assert.match(SKILL, /Delta Contract/);
  assert.match(SKILL, /\bdsh\b/);
  assert.match(SKILL, /\bclaude\b/i);
  assert.match(SKILL, /\bcodex\b/i);
  assert.match(SKILL, /\bagy\b/i);
  assert.match(SKILL, /use_worktree/);
  assert.match(SKILL, /allowed_paths/);
  assert.match(SKILL, /merge_task/);
  assert.match(SKILL, /cancel_task/);
});

// ---------------------------------------------------------------------------
// Behavioral invariants
// ---------------------------------------------------------------------------

const REQUIRED_INVARIANTS: Array<{ name: string; pattern: RegExp; residentOnly?: boolean }> = [
  { name: "natural voice without PM persona hijack", pattern: /native (?:conversational )?voice|natural (?:partner )?voice/i },
  { name: "execution-noise filtering", pattern: /execution noise/i },
  { name: "intent anchors in Delta Contract", pattern: /intent anchors?/i },
  { name: "taste/UX check on fast_path=ok", pattern: /exit code 0 cannot prove/i },
  { name: "session-scoped orchestration", pattern: /session-scoped/i },
  { name: "dsh is the default executor", pattern: /dsh/ },
  { name: "claude as explicit alternative", pattern: /claude/i },
  { name: "codex as explicit alternative", pattern: /codex/i },
  { name: "agy as explicit alternative", pattern: /\bagy\b/i },
  { name: "end the turn after dispatch", pattern: /end the turn/i },
  { name: "side panel is the default surface", pattern: /side panel/i },
  { name: "objective evidence review", pattern: /diff_scope|telemetry|verification/i },
  { name: "cross-engine review", pattern: /different[- ]engine|cross-engine/i, residentOnly: true },
];

test("both prompts keep every core behavioral invariant", () => {
  for (const [label, text] of PROMPTS) {
    for (const invariant of REQUIRED_INVARIANTS) {
      if (invariant.residentOnly && label !== "rules/AGENTS.md") continue;
      assert.match(text, invariant.pattern, `${label} must keep the "${invariant.name}" invariant`);
    }
  }
});

test("required dispatch metadata is stated in all orchestration prompts", () => {
  for (const [label, text] of ALL_ORCHESTRATION_PROMPTS) {
    for (const field of [
      "task_title",
      "batch_id",
      "phase",
      "depends_on",
      "assignment_reason",
    ]) {
      assert.ok(text.includes(field), `${label} must require the ${field} dispatch field`);
    }
  }
});

test("3-tier PR-Diff Gate is aligned across rules, skill, and injected brief", () => {
  for (const [label, text] of ALL_ORCHESTRATION_PROMPTS) {
    assert.match(text, /details\.verification\.receipt/, `${label} must cite details.verification.receipt`);
    assert.match(text, /details\.commands/, `${label} must cite details.commands`);
    assert.match(text, /details\.git\.diff/, `${label} must cite details.git.diff`);
    assert.match(text, /receipt\.risk_level === "high"/, `${label} must gate reviewer escalation on high-risk receipt`);
    assert.match(text, /depends_on:\s*\[/, `${label} must link high-risk reviewer via depends_on`);
    assert.match(
      text,
      /single-engine|only one (?:local )?engine/i,
      `${label} must keep isolated reviewer review in single-engine setups`,
    );
    assert.match(
      text,
      /UI\/visual feel|copywriting\/creative taste/i,
      `${label} must guard taste/UX deliverables on fast_path=ok`,
    );
    assert.match(
      text,
      /lightweight intent check/i,
      `${label} must require a lightweight intent check before merging taste/UX deliverables`,
    );
  }
  assert.ok(
    HIGH_TRUST_ORCHESTRATOR_BRIEF.length <= 2600,
    `HIGH_TRUST_ORCHESTRATOR_BRIEF must stay compact (currently ${HIGH_TRUST_ORCHESTRATOR_BRIEF.length} chars)`,
  );
});

test("all orchestration prompts preserve natural voice, intent anchors, and reject PM persona hijack", () => {
  const forbiddenPmPhrases = [
    "Contract Manager",
    "Manager PR-Diff Gate",
    "Product-only chat",
    "Speak in product outcomes, options, and risks",
    "Reply in product language",
    "keeping AGY product-facing",
  ];
  const voiceAndTastePrompts: Array<[string, string]> = [
    ...ALL_ORCHESTRATION_PROMPTS,
    ["codex-plugin/plugins/brawn/skills/brawn/SKILL.md", CODEX_SKILL],
  ];
  for (const [label, text] of voiceAndTastePrompts) {
    assert.match(text, /native (?:conversational )?voice/i, `${label} must preserve native voice`);
    assert.match(text, /execution noise/i, `${label} must filter raw execution noise`);
    assert.match(text, /intent anchors?/i, `${label} must require verbatim intent anchors in Delta Contracts`);
    assert.match(
      text,
      /exit code 0 cannot prove/i,
      `${label} must guard non-mechanical deliverables that exit code 0 cannot prove`,
    );
    assert.match(
      text,
      /UI\/visual feel|copywriting\/creative taste/i,
      `${label} must guard taste/UX deliverables on fast_path=ok`,
    );
    assert.match(
      text,
      /lightweight intent check/i,
      `${label} must require a lightweight intent check before merging taste/UX deliverables`,
    );
    for (const phrase of forbiddenPmPhrases) {
      assert.ok(
        !text.includes(phrase),
        `${label} must not contain retired PM-persona phrase "${phrase}"`,
      );
    }
  }
  const development = fs.readFileSync(DEVELOPMENT_PATH, "utf8");
  for (const phrase of forbiddenPmPhrases) {
    assert.ok(
      !development.includes(phrase),
      `DEVELOPMENT.md must not contain retired PM-persona phrase "${phrase}"`,
    );
  }
});

test("prompts forbid the polling and raw-log anti-patterns", () => {
  for (const [label, text] of ALL_ORCHESTRATION_PROMPTS) {
    assert.match(text, /inspect_task/, `${label} must name the inspect_task escape hatch`);
    assert.match(text, /poll/i, `${label} must forbid polling`);
  }
  assert.match(RULES, /stdout\.log|raw (?:executor )?log/i, "rules/AGENTS.md must forbid raw log reads");
});

test("strict delegation opt-outs are documented where agents will read them", () => {
  assert.ok(
    RULES.includes("BRAWN_STRICT_DELEGATE"),
    "rules/AGENTS.md must document the strict-delegation opt-out",
  );
  assert.ok(
    RULES.includes("BRAWN_DIRECT_EDIT_EMERGENCY"),
    "rules/AGENTS.md must document the emergency edit bypass",
  );
});

// ---------------------------------------------------------------------------
// Retired terminology
// ---------------------------------------------------------------------------

const RETIRED_TERMS = ["swarm-offload", "gate_status", "zero runtime npm dependencies"];

test("prompts and shipped docs contain no retired terminology", () => {
  // DEVELOPMENT.md is deliberately excluded: it documents the removal, so it may
  // name a retired term in order to explain it. Live prompts must never carry one.
  const surfaces: Array<[string, string]> = [
    ["rules/AGENTS.md", RULES],
    ["skills/brawn/SKILL.md", SKILL],
    ["codex-plugin/plugins/brawn/skills/brawn/SKILL.md", CODEX_SKILL],
    ["HIGH_TRUST_ORCHESTRATOR_BRIEF", HIGH_TRUST_ORCHESTRATOR_BRIEF],
    [".agents/skills/self-improve/SKILL.md", fs.readFileSync(SELF_IMPROVE_PATH, "utf8")],
    ["README.md", fs.readFileSync(README_PATH, "utf8")],
  ];
  for (const [label, text] of surfaces) {
    for (const term of RETIRED_TERMS) {
      assert.ok(!text.includes(term), `${label} must not mention retired term "${term}"`);
    }
  }
});

test("no retired skills remain and self-improve stays project-level", () => {
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "skills", "swarm-offload")), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "skills", "delegate-and-review")), false);
  assert.ok(fs.existsSync(SELF_IMPROVE_PATH), ".agents/skills/self-improve must exist");
  assert.equal(
    fs.existsSync(path.join(PLUGIN_DIR, "skills", "self-improve")),
    false,
    "self-improve must not be shipped as a user-level skill",
  );
});

test("runtime dependency claims describe a self-contained bundle", () => {
  // The README is product-facing and makes no runtime packaging claim at all;
  // the accurate description belongs in the developer docs.
  for (const [label, text] of [
    ["DEVELOPMENT.md", fs.readFileSync(DEVELOPMENT_PATH, "utf8")],
    [".agents/skills/self-improve/SKILL.md", fs.readFileSync(SELF_IMPROVE_PATH, "utf8")],
  ]) {
    assert.match(
      text,
      /self-contained|no `?node_modules`?/i,
      `${label} must describe the runtime as a self-contained bundle without node_modules`,
    );
  }
});

// ---------------------------------------------------------------------------
// Prompt <-> schema drift
// ---------------------------------------------------------------------------

const REFERENCE_BLOCK = /`([a-z][a-z0-9_]*)\(([^`]*)`/g;

const HOST_WRAPPER_TOOLS = new Set(["call_mcp_tool"]);

/** Extract `tool_name(...)` mentions from a prompt, with the argument text between the parens. */
function toolReferences(text: string): Array<{ tool: string; args: string }> {
  const refs: Array<{ tool: string; args: string }> = [];
  for (const match of text.matchAll(REFERENCE_BLOCK)) {
    if (HOST_WRAPPER_TOOLS.has(match[1])) continue;
    refs.push({ tool: match[1], args: match[2] });
  }
  return refs;
}

/** Extract argument names from both `key=value` and `{key?, ...}` tool reference forms. */
function referencedToolArgs(argsText: string): Set<string> {
  const args = new Set<string>();
  for (const match of argsText.matchAll(/([a-z][a-z0-9_]*)\s*=/g)) {
    args.add(match[1]);
  }
  const trimmed = argsText.trim();
  if (trimmed.startsWith("{")) {
    const stripped = trimmed.replace(/\([^)]*\)/g, "");
    const braceMatch = /^\{([^}]*)\}/.exec(stripped);
    if (braceMatch) {
      for (const entry of braceMatch[1].split(",")) {
        const key = entry.trim().split(":")[0].trim().replace(/\?$/, "");
        if (/^[a-z][a-z0-9_]*$/.test(key)) {
          args.add(key);
        }
      }
    }
  }
  return args;
}

test("every tool named in the prompts exists in TOOL_DEFINITIONS", () => {
  for (const [label, text] of ALL_ORCHESTRATION_PROMPTS) {
    const refs = toolReferences(text);
    assert.ok(refs.length > 0, `${label} should reference at least one Brawn tool`);
    for (const ref of refs) {
      assert.ok(
        toolByName.has(ref.tool),
        `${label} references unknown tool \`${ref.tool}\`; add it to TOOL_DEFINITIONS or fix the prompt`,
      );
    }
  }
});

test("every argument passed in a prompt tool reference exists in that tool's schema", () => {
  for (const [label, text] of ALL_ORCHESTRATION_PROMPTS) {
    for (const ref of toolReferences(text)) {
      const tool = toolByName.get(ref.tool);
      if (!tool) continue; // covered by the previous test
      const properties = schemaPropertyNames(tool);
      const args = referencedToolArgs(ref.args);
      for (const arg of args) {
        assert.ok(
          properties.has(arg),
          `${label} passes \`${arg}\` to \`${ref.tool}\`, which the schema does not define ` +
            `(known: ${[...properties].sort().join(", ")})`,
        );
      }
    }
  }
});

test("the key dispatch parameters the prompts teach are real schema fields", () => {
  const dispatch = toolByName.get("dispatch_task");
  assert.ok(dispatch, "dispatch_task must exist");
  const properties = schemaPropertyNames(dispatch);
  const resume = toolByName.get("resume_task");
  assert.ok(resume, "resume_task must exist");
  const resumeProperties = schemaPropertyNames(resume);

  // The prompts are the model's only parameter reference, so every parameter
  // they teach must exist in the schema the model actually receives.
  const dispatchParams = [
    "task_title",
    "batch_id",
    "phase",
    "depends_on",
    "assignment_reason",
    "use_worktree",
    "timeout_sec",
    "idle_timeout_sec",
    "allowed_paths",
    "max_consecutive_errors",
    "max_turns",
  ];
  for (const param of dispatchParams) {
    assert.ok(properties.has(param), `dispatch_task schema must expose ${param}`);
  }
  for (const param of ["task_id", "prompt", "timeout_sec", "idle_timeout_sec"]) {
    assert.ok(resumeProperties.has(param), `resume_task schema must expose ${param}`);
  }

  // Any argument the prompts teach must exist on some Brawn tool schema. The
  // few names that are job-payload fields rather than tool arguments are listed
  // explicitly so the check stays honest instead of skipping snake_case entirely.
  const known = new Set<string>(["timeout_reason"]);
  for (const tool of TOOL_DEFINITIONS as Dict[]) {
    for (const prop of schemaPropertyNames(tool)) known.add(prop);
  }
  for (const [label, text] of ALL_ORCHESTRATION_PROMPTS) {
    for (const match of text.matchAll(/\b([a-z][a-z0-9_]*)=(?:\d|"|\[)/g)) {
      const name = match[1];
      assert.ok(
        known.has(name),
        `${label} teaches \`${name}=\` but no Brawn tool schema defines that argument`,
      );
    }
  }
});

test("codex SKILL.md references only valid 8-tool Codex schemas and accurate resume_task params", () => {
  const label = "codex-plugin/plugins/brawn/skills/brawn/SKILL.md";
  const refs = toolReferences(CODEX_SKILL);
  assert.ok(refs.length > 0, `${label} should reference at least one Brawn tool`);
  for (const ref of refs) {
    const tool = codexToolByName.get(ref.tool);
    assert.ok(
      tool,
      `${label} references unknown Codex tool \`${ref.tool}\`; expected one of ${[...codexToolByName.keys()].sort().join(", ")}`,
    );
    const properties = schemaPropertyNames(tool);
    for (const arg of referencedToolArgs(ref.args)) {
      assert.ok(
        properties.has(arg),
        `${label} passes \`${arg}\` to \`${ref.tool}\`, which the schema does not define ` +
          `(known: ${[...properties].sort().join(", ")})`,
      );
    }
  }

  const known = new Set<string>(["timeout_reason"]);
  for (const tool of codexToolByName.values()) {
    for (const prop of schemaPropertyNames(tool)) known.add(prop);
  }
  for (const match of CODEX_SKILL.matchAll(/\b([a-z][a-z0-9_]*)=(?:\d|"|\[)/g)) {
    const name = match[1];
    assert.ok(
      known.has(name),
      `${label} teaches \`${name}=\` but no Codex Brawn tool schema defines that argument`,
    );
  }

  const resumeLine = CODEX_SKILL.split("\n").find((line) => line.includes("**`resume_task`**"));
  assert.ok(resumeLine, `${label} must document resume_task`);
  for (const param of ["task_id", "prompt", "conversation_id?", "timeout_sec?", "idle_timeout_sec?"]) {
    assert.ok(resumeLine.includes(param), `${label} resume_task note must list ${param}`);
  }
  assert.ok(!resumeLine.includes("allowed_paths"), `${label} resume_task note must not list stale allowed_paths`);
});

test("prompts never reference the removed context-monitor entrypoint", () => {
  for (const [label, text] of ALL_ORCHESTRATION_PROMPTS) {
    assert.ok(!text.includes("open_context_monitor"), `${label} must not reference open_context_monitor`);
    assert.ok(
      !text.includes("ui://brawn/context-monitor.html"),
      `${label} must not reference the retired context monitor resource`,
    );
  }
});
