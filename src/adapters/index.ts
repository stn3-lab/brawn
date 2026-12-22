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

/** Register (or replace) a factory for a host id (e.g. future `codex` host). */
export function registerHostAdapterFactory(
  hostId: string,
  factory: HostAdapterFactory,
): void {
  const id = hostId.trim().toLowerCase();
  if (id) HOST_FACTORIES.set(id, factory);
}

/** Select a host adapter by explicit id, `BRAWN_HOST`, or environment probe. */
export function createHostAdapter(
  options: CreateHostAdapterOptions = {},
): HostAdapter {
  const env = options.env ?? process.env;
  const requested = String(options.host ?? env.BRAWN_HOST ?? "")
    .trim()
    .toLowerCase();
  if (requested) {
    const factory = HOST_FACTORIES.get(requested);
    return factory ? factory(options) : new GenericHostAdapter();
  }
  const detected = AGY_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim() !== "";
  });
  const factory = HOST_FACTORIES.get(detected ? "agy" : "generic")!;
  return factory(options);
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
