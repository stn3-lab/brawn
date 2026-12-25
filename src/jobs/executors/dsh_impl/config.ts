// DeepSeek Harness (`dsh`) model parsing, profile readiness, and patch generation.

import * as fs from "node:fs";
import * as path from "node:path";

import { lookupWindowsEnv } from "../../../shared/executable";
import { normalizeDshReasoningEffort } from "../../../shared/settings";
import { PRIVATE_FILE_MODE, applyPrivateFileMode, readBoundedFile } from "../../../shared/utils";
import {
  resolveDshHomeDirs,
  resolveDshPatch,
  resolveDshProfile,
  type DshProfileReadOptions,
} from "./bin";

export interface DshModelOverride {
  provider: string | null;
  model: string;
}

/** Split `provider::model`; a bare model keeps the profile's provider intact. */
export function parseDshModel(value: string): DshModelOverride | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const separator = trimmed.indexOf("::");
  if (separator > 0) {
    const provider = trimmed.slice(0, separator).trim();
    const model = trimmed.slice(separator + 2).trim();
    if (provider && model) {
      return { provider, model };
    }
  }
  return { provider: null, model: trimmed };
}

function yamlDoubleQuote(value: string): string {
  return JSON.stringify(value);
}

const DSH_PROFILE_CONFIG_MAX_BYTES = 128 * 1024;

export interface DshProfileModelConfig {
  provider: string | null;
  model: string | null;
  reasoningEffort: string | null;
}

export interface DshProfileModelCapabilities {
  /** Effort levels the profile's selected model explicitly declares. */
  reasoningEfforts: string[] | null;
}

export type DshReadinessStatus = "ready" | "needs_setup";
export type DshReadinessReason = "desktop_account_only" | "missing_api_key";

export interface DshReadinessResult {
  status: DshReadinessStatus;
  reason: DshReadinessReason | null;
}

function unquoteDshYamlScalar(raw: string): string {
  const text = raw.trim();
  if (!text || text.startsWith("#")) return "";
  if (text.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < text.length; i += 1) {
      const ch = text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const quoted = text.slice(0, i + 1);
        try {
          const parsed = JSON.parse(quoted);
          return typeof parsed === "string" ? parsed.trim() : "";
        } catch {
          return text.slice(1, i).trim();
        }
      }
    }
    return text.slice(1).trim();
  }
  if (text.startsWith("'")) {
    let out = "";
    for (let i = 1; i < text.length; i += 1) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i += 1;
          continue;
        }
        return out.trim();
      }
      out += text[i];
    }
    return out.trim();
  }
  const commentIdx = text.search(/\s+#/);
  const bare = commentIdx >= 0 ? text.slice(0, commentIdx) : text;
  return bare.trim();
}

/**
 * Parse ONLY the non-secret `agent-default-model` block (`provider`, `model`,
 * `reasoningEffort`) from a Cordis YAML config/patch text. All other entries
 * and fields (such as API keys or tokens) are ignored.
 */
export function parseDshAgentDefaultModelConfig(
  yamlText: string,
): DshProfileModelConfig | null {
  let resolvedProvider: string | null = null;
  let resolvedModel: string | null = null;
  let resolvedEffort: string | null = null;

  let curItemIndent = -1;
  let curIsAgentDefault = false;
  let curConfigIndent: number | null = null;
  let curConfigChildIndent: number | null = null;
  let curProvider: string | null = null;
  let curModel: string | null = null;
  let curEffort: string | null = null;

  const flush = (): void => {
    if (curIsAgentDefault) {
      if (curProvider) resolvedProvider = curProvider;
      if (curModel) resolvedModel = curModel;
      if (curEffort) resolvedEffort = curEffort;
    }
    curItemIndent = -1;
    curIsAgentDefault = false;
    curConfigIndent = null;
    curConfigChildIndent = null;
    curProvider = null;
    curModel = null;
    curEffort = null;
  };

  const applyItemKey = (key: string, rest: string, keyIndent: number): void => {
    if (key === "id") {
      if (unquoteDshYamlScalar(rest) === "agent-default-model") {
        curIsAgentDefault = true;
      }
      return;
    }
    if (key === "config") {
      const scalar = unquoteDshYamlScalar(rest);
      if (!scalar) {
        curConfigIndent = keyIndent;
        curConfigChildIndent = null;
      }
    }
  };

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trimStart();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - trimmed.length;

    const itemMatch = /^-\s*(.*)$/.exec(trimmed);
    if (itemMatch) {
      flush();
      curItemIndent = indent;
      const afterDash = itemMatch[1] ?? "";
      const inlineKey = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(afterDash);
      if (inlineKey) {
        const keyIndent = indent + (trimmed.length - afterDash.length);
        applyItemKey(inlineKey[1], inlineKey[2] ?? "", keyIndent);
      }
      continue;
    }

    if (curItemIndent < 0) continue;
    if (indent <= curItemIndent) {
      flush();
      continue;
    }

    if (curConfigIndent !== null && indent <= curConfigIndent) {
      curConfigIndent = null;
      curConfigChildIndent = null;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1];
    const rest = kv[2] ?? "";

    if (curConfigIndent === null) {
      applyItemKey(key, rest, indent);
      continue;
    }

    if (curConfigChildIndent === null) {
      curConfigChildIndent = indent;
    }
    if (indent !== curConfigChildIndent) {
      continue;
    }
    if (key === "model") {
      const value = unquoteDshYamlScalar(rest);
      if (value) curModel = value;
    } else if (key === "provider") {
      const value = unquoteDshYamlScalar(rest);
      if (value) curProvider = value;
    } else if (key === "reasoningEffort") {
      const value = unquoteDshYamlScalar(rest);
      if (value) curEffort = value;
    }
  }
  flush();

  if (!resolvedProvider && !resolvedModel && !resolvedEffort) {
    return null;
  }
  return {
    provider: resolvedProvider,
    model: resolvedModel,
    reasoningEffort: resolvedEffort,
  };
}

export function readBoundedDshProfileFile(filePath: string): string | null {
  const text = readBoundedFile(filePath, DSH_PROFILE_CONFIG_MAX_BYTES);
  return text && text.length > 0 ? text : null;
}

/**
 * Bounded (<=128 KB) reader for ONLY the non-secret `agent-default-model` block
 * (`provider`, `model`, `reasoningEffort`) in a `dsh` profile's `cordis.yml` /
 * `cordis.patch.yml`. Never reads `.credentials.yaml` or any secret fields.
 */
export function readDshProfileAgentDefaultModel(
  profile: string,
  options: DshProfileReadOptions = {},
): DshProfileModelConfig | null {
  const cleanProfile = profile.trim();
  if (
    !cleanProfile ||
    cleanProfile.includes("/") ||
    cleanProfile.includes("\\") ||
    cleanProfile.includes("..")
  ) {
    return null;
  }

  for (const dshHome of resolveDshHomeDirs(options)) {
    const profileDir = path.join(dshHome, "profiles", cleanProfile);
    const baseText = readBoundedDshProfileFile(path.join(profileDir, "cordis.yml"));
    const patchText = readBoundedDshProfileFile(
      path.join(profileDir, "cordis.patch.yml"),
    );
    const base = baseText ? parseDshAgentDefaultModelConfig(baseText) : null;
    const patch = patchText ? parseDshAgentDefaultModelConfig(patchText) : null;
    if (base || patch) {
      return {
        provider: patch?.provider ?? base?.provider ?? null,
        model: patch?.model ?? base?.model ?? null,
        reasoningEffort: patch?.reasoningEffort ?? base?.reasoningEffort ?? null,
      };
    }
  }
  return null;
}

/**
 * Parse ONLY the effort capability names for the selected model in a Cordis
 * config/patch text. Credential and provider fields are never retained.
 */
export function parseDshModelReasoningEfforts(
  yamlText: string,
  model: string | null,
): string[] | null {
  if (!model || !model.trim()) {
    return null;
  }
  const target = model.trim();
  const efforts: string[] = [];
  let inTarget = false;
  let inEfforts = false;
  let effortsIndent = -1;
  let modelIndent = -1;

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trimStart();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - trimmed.length;

    if (inTarget && inEfforts) {
      if (indent <= effortsIndent) {
        inEfforts = false;
      } else {
        const effortMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:(.*)$/.exec(
          trimmed,
        );
        if (effortMatch) {
          const key = (effortMatch[1] ?? effortMatch[2] ?? effortMatch[3] ?? "").trim();
          if (key) efforts.push(key.toLowerCase());
        }
        continue;
      }
    }

    if (inTarget && indent <= modelIndent) {
      inTarget = false;
    }

    const itemMatch = /^-\s*(.*)$/.exec(trimmed);
    if (itemMatch) {
      inTarget = false;
      inEfforts = false;
      const afterDash = itemMatch[1] ?? "";
      const kv = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(afterDash);
      if (kv && kv[1] === "id") {
        const value = unquoteDshYamlScalar(kv[2] ?? "");
        if (value === target) {
          inTarget = true;
          modelIndent = indent;
        }
      }
      continue;
    }

    if (!inTarget) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed);
    if (!kv) continue;
    if (kv[1] === "reasoningEfforts") {
      inEfforts = true;
      effortsIndent = indent;
    }
  }

  return efforts.length > 0 ? Array.from(new Set(efforts)) : null;
}

/**
 * Bounded capability read for the profile's selected model. Only model ids and
 * reasoning effort keys are parsed; secrets are never read into the result.
 */
export function readDshProfileModelCapabilities(
  profile: string,
  model: string | null,
  options: DshProfileReadOptions = {},
): DshProfileModelCapabilities {
  const cleanProfile = profile.trim();
  if (!cleanProfile || !model || !model.trim()) {
    return { reasoningEfforts: null };
  }
  if (
    cleanProfile.includes("/") ||
    cleanProfile.includes("\\") ||
    cleanProfile.includes("..")
  ) {
    return { reasoningEfforts: null };
  }

  const seen = new Set<string>();
  for (const dshHome of resolveDshHomeDirs(options)) {
    const profileDir = path.join(dshHome, "profiles", cleanProfile);
    for (const fileName of ["cordis.patch.yml", "cordis.yml"]) {
      const text = readBoundedDshProfileFile(path.join(profileDir, fileName));
      if (!text) continue;
      const found = parseDshModelReasoningEfforts(text, model);
      if (found) {
        for (const effort of found) seen.add(effort);
      }
    }
    if (seen.size > 0) {
      return { reasoningEfforts: [...seen] };
    }
  }
  return { reasoningEfforts: null };
}

/**
 * Resolve a requested effort against the selected model's declared levels.
 *
 * `medium` falls back to `low` only for reviewers. Other unsupported levels are
 * omitted so a profile never receives an invalid dsh overlay.
 */
export function resolveDshModelReasoningEffort(
  profile: string,
  model: string | null,
  requestedEffort: string | null | undefined,
  options: DshProfileReadOptions & { role?: string | null } = {},
): string | null {
  const effort = typeof requestedEffort === "string" ? requestedEffort.trim().toLowerCase() : "";
  if (
    !effort ||
    effort === "inherit" ||
    !["low", "medium", "high", "max"].includes(effort) ||
    !model ||
    !model.trim()
  ) {
    return null;
  }
  const capabilities = readDshProfileModelCapabilities(profile, model, options);
  if (capabilities.reasoningEfforts === null) {
    return effort;
  }
  const supported = new Set(capabilities.reasoningEfforts);
  if (supported.has(effort)) {
    return effort;
  }
  if (effort === "medium" && options.role === "reviewer" && supported.has("low")) {
    return "low";
  }
  return null;
}

/**
 * Resolve the safe reviewer default for the selected dsh profile/model.
 * Returns null when no provider/model can anchor the overlay.
 */
export function resolveDshReviewerReasoningEffort(
  model: string | null | undefined,
  options: DshProfileReadOptions = {},
): string | null {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const profile = resolveDshProfile({ env });
  const requestedModel = typeof model === "string" && model.trim() ? model.trim() : null;
  const requestedProvider = requestedModel
    ? parseDshModel(requestedModel)?.provider ?? null
    : null;
  const profileModel = readDshProfileAgentDefaultModel(profile, { ...options, env });
  const patchModel = requestedModel ?? profileModel?.model ?? null;
  const patchProvider = requestedProvider ?? profileModel?.provider ?? null;
  if (!patchModel || !patchProvider) {
    return null;
  }
  const modelName = parseDshModel(patchModel)?.model ?? patchModel;
  return resolveDshModelReasoningEffort(profile, modelName, "medium", {
    ...options,
    env,
    role: "reviewer",
  });
}

function isNonEmptyCredentialScalar(raw: string): boolean {
  const text = raw.trim();
  if (!text || text.startsWith("#")) return false;
  if (text === "{}" || text === "[]") return false;
  const unquoted = unquoteDshYamlScalar(text);
  if (!unquoted) return false;
  const lower = unquoted.toLowerCase();
  if (lower === "null" || lower === "~") return false;
  return true;
}

/**
 * Inspect ONLY provider key names and non-empty presence inside a bounded
 * `.credentials.yaml` file. Never retains, logs, or returns any secret value.
 */
function inspectDshCredentialsKeys(yamlText: string): {
  hasNonAccountProvider: boolean;
  hasDeepseekAccount: boolean;
} {
  let hasNonAccountProvider = false;
  let hasDeepseekAccount = false;

  let currentProvider: string | null = null;
  let currentNonEmpty = false;

  const flush = (): void => {
    if (currentProvider && currentNonEmpty) {
      if (currentProvider.toLowerCase() === "deepseek-account") {
        hasDeepseekAccount = true;
      } else {
        hasNonAccountProvider = true;
      }
    }
    currentProvider = null;
    currentNonEmpty = false;
  };

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trimStart();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - trimmed.length;

    if (indent === 0) {
      flush();
      const topMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:(.*)$/.exec(
        trimmed,
      );
      if (!topMatch) continue;
      const key = (topMatch[1] ?? topMatch[2] ?? topMatch[3] ?? "").trim();
      if (!key) continue;
      currentProvider = key;
      currentNonEmpty = isNonEmptyCredentialScalar(topMatch[4] ?? "");
      continue;
    }

    if (!currentProvider || currentNonEmpty) continue;
    const nestedKv = /^(?:"[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*:(.*)$/.exec(trimmed);
    if (nestedKv) {
      if (isNonEmptyCredentialScalar(nestedKv[1] ?? "")) {
        currentNonEmpty = true;
      }
      continue;
    }
    const listItem = /^-\s+(.*)$/.exec(trimmed);
    if (listItem && isNonEmptyCredentialScalar(listItem[1] ?? "")) {
      currentNonEmpty = true;
    }
  }
  flush();

  return { hasNonAccountProvider, hasDeepseekAccount };
}

function isDeepseekAccountProvider(provider: string | null | undefined): boolean {
  return typeof provider === "string" && provider.trim().toLowerCase() === "deepseek-account";
}

/**
 * Lightweight, zero-network, zero-secret-value readiness check for `dsh`
 * headless execution. Reads at most 128 KB per config/credentials file and
 * never returns or logs credential values.
 */
export function inspectDshReadiness(
  options: DshProfileReadOptions = {},
): DshReadinessResult {
  const env = options.env ?? (process.env as Record<string, string | undefined>);

  if (resolveDshPatch({ env })) {
    return { status: "ready", reason: null };
  }
  if (lookupWindowsEnv(env, "DEEPSEEK_API_KEY").trim()) {
    return { status: "ready", reason: null };
  }

  const profile = resolveDshProfile({ env });
  const profileConfig = readDshProfileAgentDefaultModel(profile, options);
  if (profileConfig && !isDeepseekAccountProvider(profileConfig.provider)) {
    return { status: "ready", reason: null };
  }

  let sawDeepseekAccount = isDeepseekAccountProvider(profileConfig?.provider);
  const dshHomes = resolveDshHomeDirs(options);
  for (const dshHome of dshHomes) {
    const credCandidates = [path.join(dshHome, ".credentials.yaml")];
    if (profile && profile !== "desktop") {
      credCandidates.push(path.join(dshHome, "profiles", profile, ".credentials.yaml"));
    }
    for (const candidate of credCandidates) {
      const text = readBoundedDshProfileFile(candidate);
      if (!text) continue;
      const inspected = inspectDshCredentialsKeys(text);
      if (inspected.hasNonAccountProvider) {
        return { status: "ready", reason: null };
      }
      if (inspected.hasDeepseekAccount) {
        sawDeepseekAccount = true;
      }
    }
  }

  if (!sawDeepseekAccount) {
    const desktopConfig = readDshProfileAgentDefaultModel("desktop", options);
    if (isDeepseekAccountProvider(desktopConfig?.provider)) {
      sawDeepseekAccount = true;
    }
  }
  if (!sawDeepseekAccount) {
    for (const dshHome of dshHomes) {
      const desktopCreds = readBoundedDshProfileFile(
        path.join(dshHome, "profiles", "desktop", ".credentials.yaml"),
      );
      if (desktopCreds && inspectDshCredentialsKeys(desktopCreds).hasDeepseekAccount) {
        sawDeepseekAccount = true;
        break;
      }
    }
  }

  return {
    status: "needs_setup",
    reason: sawDeepseekAccount ? "desktop_account_only" : "missing_api_key",
  };
}

interface DshAgentPatchOptions {
  provider?: string | null;
  model?: string | null;
  /** `dsh` 0.2.2-rc.5 exposes `reasoningEffort` on `agent-default-model`. */
  reasoningEffort?: string | null;
}

/**
 * Build the per-job `agent-default-model` overlay.
 *
 * `inherit` (or an unknown value) emits no effort key, so the profile/model
 * default is untouched. Returns null when there is nothing to override.
 */
export function buildDshAgentPatch(options: DshAgentPatchOptions): string | null {
  const model = options.model && options.model.trim() ? options.model : null;
  const parsed = model ? parseDshModel(model) : null;
  const fallbackProvider =
    options.provider && options.provider.trim() ? options.provider.trim() : null;
  const provider = parsed?.provider ?? fallbackProvider;
  const effort = normalizeDshReasoningEffort(options.reasoningEffort);
  const effortLevel =
    effort && effort !== "inherit" ? effort : null;
  if (!provider && !parsed && !effortLevel) {
    return null;
  }
  const lines = ["- id: agent-default-model", "  config:"];
  if (provider) {
    lines.push(`    provider: ${yamlDoubleQuote(provider)}`);
  }
  if (parsed) {
    lines.push(`    model: ${yamlDoubleQuote(parsed.model)}`);
  }
  if (effortLevel) {
    lines.push(`    reasoningEffort: ${yamlDoubleQuote(effortLevel)}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Write `<jobDir>/dsh-model-patch.yml` (or the requested path).
 * Returns null when there is no model, provider, or effort override to apply.
 */
export function writeDshModelPatch(
  outputPath: string,
  model?: string | null,
  reasoningEffort?: string | null,
  provider?: string | null,
): string | null {
  const patch = buildDshAgentPatch({ provider, model, reasoningEffort });
  if (patch === null) {
    return null;
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, patch, {
    encoding: "utf8",
    mode: PRIVATE_FILE_MODE,
  });
  applyPrivateFileMode(outputPath);
  return outputPath;
}
