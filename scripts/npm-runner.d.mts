import type {
  SpawnSyncOptions,
  SpawnSyncOptionsWithBufferEncoding,
  SpawnSyncOptionsWithStringEncoding,
  SpawnSyncReturns,
} from "node:child_process";

export function npmInvocation(
  args: string[],
  env?: NodeJS.ProcessEnv,
): { command: string; args: string[] };

export function spawnNpmSync(
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string>;
export function spawnNpmSync(
  args: string[],
  options?: SpawnSyncOptionsWithBufferEncoding,
): SpawnSyncReturns<Buffer>;
export function spawnNpmSync(
  args: string[],
  options?: SpawnSyncOptions,
): SpawnSyncReturns<string | Buffer>;
