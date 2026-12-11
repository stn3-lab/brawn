// Host adapter selection for the Daemon.

import { AgyHostAdapter, type AgyAdapterOptions } from "./agy_adapter";
import { GenericHostAdapter } from "./generic_adapter";
import type { HostAdapter } from "./types";

export interface CreateHostAdapterOptions extends AgyAdapterOptions {
  /** Force one adapter; omitted means "detect from the environment". */
  host?: "agy" | "generic";
}

const AGY_ENV_KEYS = [
  "ANTIGRAVITY_SIDECAR_WEB_PORT",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_AGENTAPI_EXE",
] as const;

/** Select the Antigravity adapter when its runtime is present. */
export function createHostAdapter(
  options: CreateHostAdapterOptions = {},
): HostAdapter {
  const { host, ...agyOptions } = options;
  if (host === "generic") {
    return new GenericHostAdapter();
  }
  if (host === "agy") {
    return new AgyHostAdapter(agyOptions);
  }
  const env = options.env ?? process.env;
  const detected = AGY_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim() !== "";
  });
  return detected ? new AgyHostAdapter(agyOptions) : new GenericHostAdapter();
}

export type { HostAdapter, AgyAdapterOptions };
export { AgyHostAdapter, GenericHostAdapter };
