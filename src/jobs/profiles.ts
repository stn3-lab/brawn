// Data-driven AgentProfile registry.
//
// Loads built-in default profiles merged with user-defined JSON profiles from
// `<stateDir>/profiles/*.json`. Malformed or invalid files are safely ignored.

import * as fs from "node:fs";
import * as path from "node:path";

import { EXECUTOR_SET } from "./types";

export interface AgentProfile {
  id: string;
  label: string;
  harness: string;
  model?: string;
  reasoning_effort?: string;
  system_prompt?: string;
  skills?: string[];
  allowed_paths?: string[];
  acp_command?: string;
  acp_args?: string[];
}

const VALID_REASONING_EFFORTS = new Set(["low", "medium", "high", "max", "inherit"]);

const BUILTIN_PROFILES: readonly AgentProfile[] = [
  {
    id: "dsh-implementer",
    label: "DeepSeek Implementer",
    harness: "dsh",
    reasoning_effort: "medium",
  },
  {
    id: "claude-reviewer",
    label: "Claude Reviewer",
    harness: "claude",
    reasoning_effort: "high",
  },
  {
    id: "codex-implementer",
    label: "Codex Implementer",
    harness: "codex",
    reasoning_effort: "medium",
  },
  {
    id: "agy-architect",
    label: "Antigravity Architect",
    harness: "agy",
    reasoning_effort: "high",
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneProfile(profile: AgentProfile): AgentProfile {
  return {
    ...profile,
    ...(profile.skills ? { skills: [...profile.skills] } : {}),
    ...(profile.allowed_paths ? { allowed_paths: [...profile.allowed_paths] } : {}),
    ...(profile.acp_args ? { acp_args: [...profile.acp_args] } : {}),
  };
}

function validateStringArray(
  raw: unknown,
  options: { dropEmpty?: boolean } = {},
): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const value = options.dropEmpty ? item.trim() : item;
    if (options.dropEmpty && !value) continue;
    out.push(value);
  }
  return out;
}

/** Validate and normalize a raw JSON object into an `AgentProfile`, or return `null`. */
function validateAgentProfile(raw: unknown): AgentProfile | null {
  if (!isPlainObject(raw)) return null;

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) {
    return null;
  }

  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label) return null;

  const harness = typeof raw.harness === "string" ? raw.harness.trim().toLowerCase() : "";
  if (!harness || (!EXECUTOR_SET.has(harness) && harness !== "acp")) {
    return null;
  }

  const profile: AgentProfile = { id, label, harness };

  if (raw.model !== undefined && raw.model !== null) {
    if (typeof raw.model !== "string" || !raw.model.trim()) return null;
    profile.model = raw.model.trim();
  }

  if (raw.reasoning_effort !== undefined && raw.reasoning_effort !== null) {
    if (typeof raw.reasoning_effort !== "string") return null;
    const effort = raw.reasoning_effort.trim().toLowerCase();
    if (!VALID_REASONING_EFFORTS.has(effort)) return null;
    profile.reasoning_effort = effort;
  }

  if (raw.system_prompt !== undefined && raw.system_prompt !== null) {
    if (typeof raw.system_prompt !== "string") return null;
    const trimmedPrompt = raw.system_prompt.trim();
    if (trimmedPrompt) {
      profile.system_prompt = trimmedPrompt;
    }
  }

  if (raw.skills !== undefined && raw.skills !== null) {
    const skills = validateStringArray(raw.skills, { dropEmpty: true });
    if (skills === null) return null;
    if (skills.length > 0) {
      profile.skills = [...new Set(skills)];
    }
  }

  if (raw.allowed_paths !== undefined && raw.allowed_paths !== null) {
    const allowedPaths = validateStringArray(raw.allowed_paths, { dropEmpty: true });
    if (allowedPaths === null) return null;
    if (allowedPaths.length > 0) {
      profile.allowed_paths = allowedPaths;
    }
  }

  if (raw.acp_command !== undefined && raw.acp_command !== null) {
    if (typeof raw.acp_command !== "string" || !raw.acp_command.trim()) return null;
    profile.acp_command = raw.acp_command.trim();
  }

  if (raw.acp_args !== undefined && raw.acp_args !== null) {
    const acpArgs = validateStringArray(raw.acp_args, { dropEmpty: false });
    if (acpArgs === null) return null;
    profile.acp_args = acpArgs;
  }

  if (harness === "acp" && !profile.acp_command) {
    return null;
  }

  return profile;
}

/**
 * Load all available agent profiles: built-in defaults overlaid with valid
 * `<stateDir>/profiles/*.json` definitions. Malformed files are safely ignored.
 */
export function loadAgentProfiles(stateDir?: string | null): AgentProfile[] {
  const byId = new Map<string, AgentProfile>();
  for (const builtin of BUILTIN_PROFILES) {
    byId.set(builtin.id, cloneProfile(builtin));
  }

  if (typeof stateDir === "string" && stateDir.trim()) {
    const profilesDir = path.join(stateDir.trim(), "profiles");
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(profilesDir).sort();
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith(".json")) continue;
      const fullPath = path.join(profilesDir, entry);
      let rawText: string;
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        rawText = fs.readFileSync(fullPath, "utf8");
      } catch {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        continue;
      }
      const validated = validateAgentProfile(parsed);
      if (validated !== null) {
        byId.set(validated.id, validated);
      }
    }
  }

  return Array.from(byId.values());
}

/** Resolve a single `AgentProfile` by id from built-ins and `<stateDir>/profiles/*.json`. */
export function resolveAgentProfile(
  profileId: string | null | undefined,
  stateDir?: string | null,
): AgentProfile | null {
  const id = typeof profileId === "string" ? profileId.trim() : "";
  if (!id) return null;
  for (const profile of loadAgentProfiles(stateDir)) {
    if (profile.id === id) {
      return profile;
    }
  }
  return null;
}

/** Prepend a profile's `system_prompt` and `skills` context to a task prompt. */
export function formatProfilePrompt(profile: AgentProfile, prompt: string): string {
  const sections: string[] = [];
  if (profile.system_prompt && profile.system_prompt.trim()) {
    sections.push(profile.system_prompt.trim());
  }
  if (Array.isArray(profile.skills) && profile.skills.length > 0) {
    sections.push(
      `[Skills]\n${profile.skills.map((skill) => `- ${skill}`).join("\n")}`,
    );
  }
  if (sections.length === 0) {
    return prompt;
  }
  return `${sections.join("\n\n")}\n\n${prompt}`;
}
