export function writeTarGz(
  files: Iterable<[string, Uint8Array]>,
  destination: string,
  mtime: number,
): void;

export function readTarGz(archivePath: string): Map<string, Buffer>;

export function extractTarGz(archivePath: string, destDir: string): number;

export function writeZip(
  files: Iterable<[string, Uint8Array]>,
  destination: string,
  mtime: number,
): void;

export function readZip(archivePath: string): Map<string, Buffer>;

export function extractZip(archivePath: string, destDir: string): number;
