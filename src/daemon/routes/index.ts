// Public entry barrel for Daemon HTTP routes (decomposed under `./routes/*`).

export {
  DAEMON_VERSION_FALLBACK,
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_PROXY_TIMEOUT_MS,
  HttpError,
  activeJobCount,
  normalizeHookTimestamp,
  readJsonBody,
  reconciledActiveJobs,
  reconciledMeta,
  sendJson,
  type CockpitStateBuilder,
  type DaemonServerDeps,
  type DaemonUpdaterHooks,
  type Dict,
  type McpReadyInfo,
  type McpReadyResult,
} from "./shared";

export { handleDaemonRequest } from "./router";
