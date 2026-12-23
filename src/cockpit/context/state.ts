// Shared configuration, resolved paths and mutable caches for the context
// monitor collaborators.

import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeStdout } from "../../telemetry/telemetry";
import { resolveStateDir } from "../../shared/constants";
import { safeRealpath } from "../../shared/utils";
import { Dict, Signature } from "./types";
import { expandUser, firstNonEmpty, nowLocal } from "./helpers";
import { resolveContextualHostAdapter, type HostAdapter } from "../../adapters";
import type { PanelConversationScope } from "../../shared/panel_session";

/**
 * Minimal manager surface accepted by the monitor options. When available,
 * `loadCockpitMetaSnapshot` lets the monitor reuse JobManager's write-through
 * job index without duplicating `_jobMetaCache`.
 */
export interface MonitorJobManagerLike {
  readonly stateDir: string | URL;
  loadCockpitMetaSnapshot?(): {
    dashboardMetas: Dict[];
    monitorMetas: PreloadedJobMetaEntry[];
  };
}

export interface ContextMonitorOptions {
  antigravityDir?: string | URL;
  pluginsDir?: string | URL;
  stateDir?: string | URL;
  env?: Record<string, string | undefined>;
  jobManager?: MonitorJobManagerLike;
  /** Host adapter providing data/transcript/artifact paths (defaults to active host). */
  hostAdapter?: HostAdapter;
  /** When false, never scan the host data root for transcripts/telemetry. */
  supportsContextTelemetry?: boolean;
  /** Injectable clock; defaults to local `new Date()`. */
  clock?: () => Date | number;
  /** Alias accepted by consumers that prefer a `now` seam. */
  now?: () => Date | number;
  /** Test seam for telemetry backfill caching. */
  analyzeStdout?: typeof analyzeStdout;
}

export interface SnapshotOptions {
  conversationScope?: PanelConversationScope | null;
  unbound?: boolean;
  conversationId?: string | null;
  conversation_id?: string | null;
  window?: string | null;
  projectRoot?: string | null;
  project_root?: string | null;
  /** Preloaded JobManager metas; avoids scanning jobs/ a second time. */
  preloadedMetas?: Array<Dict | PreloadedJobMetaEntry> | null;
  /** Cockpit fast path: omit timeline/daily usage histories nobody reads. */
  skipUsageHistory?: boolean;
}

/** JobManager monitor row: already-parsed meta plus its source directory. */
export interface PreloadedJobMetaEntry {
  meta: Dict;
  jobDir: string;
  jobName: string;
}

/** In-memory job metadata cache keyed by absolute JSON path. */
export interface JobMetaCacheEntry {
  signature: Signature;
  data: Dict;
}

/** In-memory stdout telemetry cache keyed by absolute log path. */
export interface StdoutCacheEntry {
  signature: Signature;
  telemetry: Dict;
}

/** Parsed transcript cache keyed by absolute transcript path. */
export interface TranscriptCacheEntry {
  signature: Signature;
  steps: Dict[];
}

/** Built conversation cache keyed by absolute transcript path. */
export interface ConversationCacheEntry {
  key: string;
  data: Dict;
}

/** MCP schema and skill catalogue staging state. */
export interface ResourceCatalogState {
  signature: string | null;
  data: Dict[];
}

export interface FileTokenCacheEntry {
  mtimeNs: bigint;
  size: number;
  tokens: number;
}

/**
 * Single shared state object for every context collaborator. Holds the
 * resolved directories, injectable seams and the mutable caches that must be
 * shared across collaborators (the transcript cache feeds both transcript
 * parsing and incremental conversation scanning).
 */
export class ContextMonitorState {
  readonly antigravityDir: string;
  readonly pluginsDir: string;
  readonly stateDir: string;
  readonly supportsContextTelemetry: boolean;
  readonly hostAdapter: HostAdapter;
  readonly jobManager: MonitorJobManagerLike | null;

  _clock: () => Date;
  readonly _analyzeStdout: typeof analyzeStdout;

  readonly _jobMetaCache = new Map<string, JobMetaCacheEntry>();
  readonly _stdoutCache = new Map<string, StdoutCacheEntry>();
  readonly _transcriptCache = new Map<string, TranscriptCacheEntry>();
  readonly _convCache = new Map<string, ConversationCacheEntry>();
  readonly _fileTokenCache = new Map<string, FileTokenCacheEntry>();

  _mcp: ResourceCatalogState = { signature: null, data: [] };
  _skills: ResourceCatalogState = { signature: null, data: [] };

  constructor(
    options?: ContextMonitorOptions | string | null,
    pluginsDir?: string,
    stateDir?: string,
    clock?: () => Date | number,
  ) {
    if (typeof options === "string" || options === null || options === undefined) {
      options = {
        antigravityDir: options ?? undefined,
        pluginsDir,
        stateDir,
        clock,
      };
    }
    const home = os.homedir();
    const env = options.env ?? process.env;
    this.hostAdapter =
      options.hostAdapter ??
      resolveContextualHostAdapter({
        env,
        homeDir: home,
        explicitHostDir: options.antigravityDir ?? null,
      });
    this.supportsContextTelemetry =
      options.supportsContextTelemetry !== false;
    const managerState =
      options.jobManager?.stateDir instanceof URL
        ? fileURLToPath(options.jobManager.stateDir)
        : options.jobManager?.stateDir;
    const resolvedDataDir =
      firstNonEmpty(
        options.antigravityDir,
        this.hostAdapter.resolveDataDir?.({ homeDir: home, env }) ?? undefined,
      ) ?? "";
    this.antigravityDir = resolvedDataDir ? path.resolve(expandUser(resolvedDataDir)) : "";
    const resolvedPluginsDir =
      firstNonEmpty(
        options.pluginsDir,
        this.hostAdapter.resolvePluginsDir?.({ homeDir: home, env }) ?? undefined,
      ) ?? "";
    this.pluginsDir = resolvedPluginsDir ? path.resolve(expandUser(resolvedPluginsDir)) : "";
    const defaultStateDir = this.antigravityDir
      ? path.join(this.antigravityDir, "plugin_data", "brawn")
      : resolveStateDir(env);
    this.stateDir = path.resolve(
      expandUser(
        firstNonEmpty(
          options.stateDir,
          managerState,
          env.PLUGIN_DATA,
          env.BRAWN_STATE_DIR,
          defaultStateDir,
        )!,
      ),
    );
    const normalizedManagerState = managerState
      ? safeRealpath(expandUser(managerState))
      : null;
    this.jobManager =
      options.jobManager &&
      typeof options.jobManager.loadCockpitMetaSnapshot === "function" &&
      normalizedManagerState === safeRealpath(this.stateDir)
        ? options.jobManager
        : null;
    const clockFn = options.clock ?? options.now ?? nowLocal;
    this._clock = () => {
      const value = clockFn();
      if (value instanceof Date) {
        return value;
      }
      if (Number.isFinite(value)) {
        // Accept either epoch milliseconds or epoch seconds.
        return new Date(Math.abs(value) < 100_000_000_000 ? value * 1000 : value);
      }
      return new Date(Number.NaN);
    };
    this._analyzeStdout = options.analyzeStdout ?? analyzeStdout;
  }
}
