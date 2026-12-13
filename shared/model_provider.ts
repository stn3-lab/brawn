// Shared model-provider classification for backend telemetry and the orb UI.
//
// Providers are inferred from the resolved model id, never from the executor
// harness. Returning "" means "unknown" so consumers can hide a model badge
// instead of guessing the vendor.

export type ModelProvider = "anthropic" | "openai" | "google" | "deepseek" | "";

const OPENAI_MARKER_RE = /(?:^|[^a-z0-9])(?:gpt|codex|openai)(?=$|[^a-z])/;
const OPENAI_O_SERIES_RE = /(?:^|[^a-z0-9])o[1-4](?=$|[^a-z0-9])/;

/** Infer a provider from a model id; unknown ids yield "". */
export function classifyModelProvider(value: string | null | undefined): ModelProvider {
  const model = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!model) return "";
  if (model === "anthropic") return "anthropic";
  if (model === "google") return "google";
  if (model === "openai") return "openai";
  if (model === "deepseek") return "deepseek";
  if (model.includes("deepseek")) return "deepseek";
  if (model.includes("claude")) return "anthropic";
  if (model.includes("gemini") || model.includes("gemma")) return "google";
  if (OPENAI_MARKER_RE.test(model) || OPENAI_O_SERIES_RE.test(model)) return "openai";
  return "";
}
