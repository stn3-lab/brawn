// Host adapter selection for the Daemon.

import {
  AGY_HOST_CAPABILITIES,
  AgyHostAdapter,
  type AgyAdapterOptions,
} from "./agy_adapter";
import {
  GENERIC_HOST_CAPABILITIES,
  GenericHostAdapter,
} from "./generic_adapter";
import {
  DEFAULT_HOST_CAPABILITIES,
  getHostCapabilities,
  type HostAdapter,
  type HostCapabilities,
} from "./types";
import { isAgyHookWirePayload } from "./agy/hook_protocol";
import { hasAntigravityEnv } from "./agy/platform_discovery";
import { HostAdapterRegistry } from "./registry";

export type KnownHostId = "agy" | "generic" | "codex";

export interface CreateHostAdapterOptions extends AgyAdapterOptions {
  /** Force one adapter; omitted means "detect from the environment". */
  host?: KnownHostId | (string & {});
}

export type HostAdapterFactory = (
  options: CreateHostAdapterOptions,
) => HostAdapter;

const HOST_FACTORIES = new Map<string, HostAdapterFactory>([
  ["agy", (opts) => new AgyHostAdapter(opts)],
  ["generic", () => new GenericHostAdapter()],
]);

/** Resolve the host id from explicit `host`, `BRAWN_HOST`, or host env probes. */
export function resolveHostKind(
  env: Record<string, string | undefined> = process.env,
  explicitHost?: string | null,
): string {
  const requested = String(explicitHost ?? env.BRAWN_HOST ?? "")
    .trim()
    .toLowerCase();
  if (requested) return requested;
  return hasAntigravityEnv(env) ? "agy" : "generic";
}

/** Register (or replace) a factory for a host id (e.g. future `codex` host). */
export function registerHostAdapterFactory(
  hostId: string,
  factory: HostAdapterFactory,
): void {
  const id = hostId.trim().toLowerCase();
  if (id) {
    HOST_FACTORIES.set(id, factory);
  }
}

/** Select a host adapter by explicit id, `BRAWN_HOST`, or environment probe. */
export function createHostAdapter(
  options: CreateHostAdapterOptions = {},
): HostAdapter {
  const env = options.env ?? process.env;
  const hostId = resolveHostKind(env, options.host);
  const factory = HOST_FACTORIES.get(hostId);
  return factory ? factory(options) : new GenericHostAdapter();
}

/**
 * Default host adapter for core modules when no explicit `HostAdapter` is
 * injected. Delegates directly to `createHostAdapter({ env })` so registered
 * factories and live `env` changes always take effect without stale caching.
 */
export function getDefaultHostAdapter(
  env: Record<string, string | undefined> = process.env,
): HostAdapter {
  return createHostAdapter({ env });
}

/**
 * Resolve the host adapter for modules that also accept an optional legacy
 * host data directory (e.g. `antigravityDir` / `daemonDir` in fixtures) or a
 * raw hook payload when neither `BRAWN_HOST` nor an explicit `HostAdapter`
 * was provided.
 */
export function resolveContextualHostAdapter(options: {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  explicitHostDir?: string | URL | null;
  hookPayload?: Record<string, any> | null;
} = {}): HostAdapter {
  const env = options.env ?? process.env;
  const resolved = createHostAdapter({ env, homeDir: options.homeDir });
  if (resolved.name !== "generic") return resolved;
  if (String(env.BRAWN_HOST ?? "").trim()) return resolved;
  if (
    options.explicitHostDir ||
    (options.hookPayload !== undefined && isAgyHookWirePayload(options.hookPayload, env))
  ) {
    const factory = HOST_FACTORIES.get("agy");
    if (factory) return factory({ env, homeDir: options.homeDir });
  }
  return resolved;
}

export type { HostAdapter, HostCapabilities, AgyAdapterOptions };
export {
  AGY_HOST_CAPABILITIES,
  AgyHostAdapter,
  DEFAULT_HOST_CAPABILITIES,
  GENERIC_HOST_CAPABILITIES,
  GenericHostAdapter,
  HostAdapterRegistry,
  getHostCapabilities,
};
