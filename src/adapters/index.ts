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
import { HostAdapterRegistry } from "./registry";

export type KnownHostId = "agy" | "generic" | "codex";

export interface CreateHostAdapterOptions extends AgyAdapterOptions {
  /** Force one adapter; omitted means "detect from the environment". */
  host?: KnownHostId | (string & {});
}

export type HostAdapterFactory = (
  options: CreateHostAdapterOptions,
) => HostAdapter;

const AGY_ENV_KEYS = [
  "ANTIGRAVITY_SIDECAR_WEB_PORT",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_AGENTAPI_EXE",
] as const;

const HOST_FACTORIES = new Map<string, HostAdapterFactory>([
  ["agy", (opts) => new AgyHostAdapter(opts)],
  ["generic", () => new GenericHostAdapter()],
]);

/** Resolve the host id from explicit `host`, `BRAWN_HOST`, or AGY env probes. */
export function resolveHostKind(
  env: Record<string, string | undefined> = process.env,
  explicitHost?: string | null,
): string {
  const requested = String(explicitHost ?? env.BRAWN_HOST ?? "")
    .trim()
    .toLowerCase();
  if (requested) return requested;
  const detected = AGY_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim() !== "";
  });
  return detected ? "agy" : "generic";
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
