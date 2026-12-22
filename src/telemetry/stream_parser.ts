// Parse Claude Code stream-json, Codex --json, and DeepSeek Harness --json
// output into dashboard steps.
//
// Thin re-export barrel preserving all public parser, model, activity, and
// command symbols while delegating implementation to `src/telemetry/parsers/*`.

export { DETAIL_LIMIT, type Dict } from "./parsers/helpers";

export {
  MODEL_SCAN_BYTES,
  normalizeModelName,
  extractModel,
  extractModelFromSnapshot,
  extractDshProfileModel,
  extractAgyTranscriptModel,
  vendor,
  modelProvider,
  type PreloadedModelText,
  type DshModelLookupOptions,
  type AgyModelLookupOptions,
} from "./parsers/model";

export {
  summarizeActivity,
  orbState,
  orbStatusText,
  type ActivitySummary,
  type OrbOptions,
} from "./parsers/activity";

export {
  unwrapCommand,
  extractExecutedCommands,
  type ExecutedCommandRecord,
} from "./parsers/commands";

export {
  MAX_STEPS,
  StreamTracker,
  parseText,
  clearSnapshotCache,
  seedSnapshotCache,
  parseStdout,
  type Step,
  type Snapshot,
} from "./parsers/tracker";
