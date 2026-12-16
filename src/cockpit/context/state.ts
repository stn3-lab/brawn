// Shared configuration, resolved paths and mutable caches for the context
// monitor collaborators.

import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { TrajectoryStats, TrajectoryTurn } from "../../../shared/contracts/trajectory";
import { analyzeStdout } from "../../telemetry/telemetry";
import { AgyTimingTable } from "../agy_timing";
import { Dict, Signature } from "./types";
import { expandUser, firstNonEmpty, nowLocal } from "./helpers";
import { resolveAntigravityDataDir } from "../../adapters/agy/platform_discovery";

/**
 * Minimal manager surface accepted by the monitor options. The monitor never
 * calls the manager: it scans `state_dir/jobs` directly.
 */
export interface MonitorJobManagerLike {
  readonly stateDir: string | URL;
}

export interface ContextMonitorOptions {
  antigravityDir?: string | URL;
  pluginsDir?: string | URL;
  stateDir?: string | URL;
  jobManager?: MonitorJobManagerLike;
  /** When false, never scan the AGY data root for transcripts/telemetry. */
  supportsContextTelemetry?: boolean;
  /** Injectable clock; defaults to local `new Date()`. */
  clock?: () => Date | number;
  /** Alias accepted by consumers that prefer a `now` seam. */
  now?: () => Date | number;
  /** Test seam for telemetry backfill caching. */
  analyzeStdout?: typeof analyzeStdout;
  /** Test seam for native AGY step timing. */
  agyTiming?: (conversationId: string) => AgyTimingTable;
}

export interface SnapshotOptions {
  conversationId?: string | null;
  conversation_id?: string | null;
  window?: string | null;
  projectRoot?: string | null;
  project_root?: string | null;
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

/** On-disk trajectory projection mirror keyed by cache file path. */
export interface TrajectoryDiskCacheEntry {
  key: string;
  turns: TrajectoryTurn[];
  stats: TrajectoryStats;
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

  _clock: () => Date;
  readonly _analyzeStdout: typeof analyzeStdout;
  readonly _agyTimingReader:
    | ((conversationId: string) => AgyTimingTable)
    | null;
  readonly _trajectoryDiskCacheDir: string;

  readonly _jobMetaCache = new Map<string, JobMetaCacheEntry>();
  readonly _stdoutCache = new Map<string, StdoutCacheEntry>();
  readonly _transcriptCache = new Map<string, TranscriptCacheEntry>();
  readonly _convCache = new Map<string, ConversationCacheEntry>();
  readonly _trajectoryDiskCache = new Map<string, TrajectoryDiskCacheEntry>();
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
    this.supportsContextTelemetry =
      options.supportsContextTelemetry !== false;
    const managerState =
      options.jobManager?.stateDir instanceof URL
        ? fileURLToPath(options.jobManager.stateDir)
        : options.jobManager?.stateDir;
    this.antigravityDir = path.resolve(
      expandUser(
        firstNonEmpty(
          options.antigravityDir,
          process.env.ANTIGRAVITY_DIR,
          resolveAntigravityDataDir({ homedir: home }),
        )!,
      ),
    );
    this.pluginsDir = path.resolve(
      expandUser(
        firstNonEmpty(
          options.pluginsDir,
          process.env.ANTIGRAVITY_PLUGINS_DIR,
          path.join(home, ".gemini", "config", "plugins"),
        )!,
      ),
    );
    const defaultStateDir = path.join(this.antigravityDir, "plugin_data", "brawn");
    this.stateDir = path.resolve(
      expandUser(
        firstNonEmpty(
          options.stateDir,
          managerState,
          process.env.PLUGIN_DATA,
          process.env.BRAWN_STATE_DIR,
          defaultStateDir,
        )!,
      ),
    );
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
    this._agyTimingReader = options.agyTiming ?? null;
    this._trajectoryDiskCacheDir = path.join(this.stateDir, "trajectory-cache");
  }
}
