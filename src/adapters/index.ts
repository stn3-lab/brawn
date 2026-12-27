// Host adapter selection for the Daemon.

import {
  AGY_HOST_CAPABILITIES,
  AgyHostAdapter,
  type AgyAdapterOptions,
} from "./agy_adapter";
import {
  CODEX_HOST_CAPABILITIES,
  CodexHostAdapter,
  type CodexAdapterOptions,
} from "./codex_adapter";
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
import { hasCodexEnv, resolveCodexHome } from "./codex/platform_discovery";
import { HostAdapterRegistry } from "./registry";

export type KnownHostId = "agy" | "generic" | "codex";

export interface CreateHostAdapterOptions
  extends AgyAdapterOptions,
    CodexAdapterOptions {
  /** Force one adapter; omitted means "detect from the environment". */
  host?: KnownHostId | (string & {});
}

export type HostAdapterFactory = (
  options: CreateHostAdapterOptions,
) => HostAdapter;

const HOST_FACTORIES = new Map<string, HostAdapterFactory>([
  ["agy", (opts) => new AgyHostAdapter(opts)],
  ["codex", (opts) => new CodexHostAdapter(opts)],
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
  if (hasAntigravityEnv(env)) return "agy";
  if (hasCodexEnv(env)) return "codex";
  return "generic";
}

/** Register (or replace) a factory for a host id. */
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
 * Construct a `HostAdapterRegistry` populated with `agy`, `codex`, and
 * `generic` adapters, with the active host selected from `options` / `env`.
 */
export function createDefaultHostRegistry(
  options: CreateHostAdapterOptions = {},
): HostAdapterRegistry {
  const env = options.env ?? process.env;
  const activeHostId = resolveHostKind(env, options.host);
  const resolvedActiveId = HOST_FACTORIES.has(activeHostId)
    ? activeHostId
    : "generic";
  const registry = new HostAdapterRegistry();

  const builtInIds: readonly string[] = ["agy", "codex", "generic"];
  for (const id of builtInIds) {
    const factory = HOST_FACTORIES.get(id);
    if (!factory) continue;
    registry.register(factory(options), { active: id === resolvedActiveId });
  }

  if (!builtInIds.includes(resolvedActiveId)) {
    const customFactory = HOST_FACTORIES.get(resolvedActiveId);
    if (customFactory) {
      registry.register(customFactory(options), { active: true });
    }
  }

  return registry;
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

export type { HostAdapter, HostCapabilities, AgyAdapterOptions, CodexAdapterOptions };
export {
  AGY_HOST_CAPABILITIES,
  AgyHostAdapter,
  CODEX_HOST_CAPABILITIES,
  CodexHostAdapter,
  DEFAULT_HOST_CAPABILITIES,
  GENERIC_HOST_CAPABILITIES,
  GenericHostAdapter,
  HostAdapterRegistry,
  getHostCapabilities,
  hasCodexEnv,
  resolveCodexHome,
};
