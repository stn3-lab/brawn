// SHA-256 verification and safe pure-JS archive extraction (`fflate` + ustar).

import { createHash, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync, unzipSync } from "fflate";

export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const filename = path.basename(match[2].trim());
    if (filename) sums.set(filename, digest);
  }
  return sums;
}

export function verifySha256(buffer: Buffer, expectedHex: string): boolean {
  const expected = expectedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) return false;
  const actual = createHash("sha256").update(buffer).digest("hex");
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function safeExtractPath(destRoot: string, rawEntryName: string): string | null {
  const normalized = rawEntryName.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.endsWith("/")) return null;
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Unsafe absolute path in archive: ${rawEntryName}`);
  }
  const parts = normalized.split("/");
  if (parts.some((part) => part === "..")) {
    throw new Error(`Path traversal detected in archive: ${rawEntryName}`);
  }
  const resolvedRoot = path.resolve(destRoot);
  const target = path.resolve(resolvedRoot, normalized);
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Archive entry escapes destination: ${rawEntryName}`);
  }
  return target;
}

export function extractTarGzToDir(archiveBuffer: Buffer, destDir: string): void {
  const tar = Buffer.from(gunzipSync(archiveBuffer));
  let offset = 0;
  while (offset + 512 <= tar.length) {
    if (tar[offset] === 0) break;
    const name = tar.toString("utf8", offset, offset + 100).replace(/\0.*$/, "");
    const prefix = tar.toString("utf8", offset + 345, offset + 500).replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeRaw = tar
      .toString("ascii", offset + 124, offset + 136)
      .replace(/\0.*$/, "")
      .trim();
    const size = Number.parseInt(sizeRaw || "0", 8);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`Invalid tar entry size for ${fullName}`);
    }
    const typeFlag = String.fromCharCode(tar[offset + 156] || 0x30);
    offset += 512;
    const content = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (typeFlag === "5") {
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error(`Unsupported tar entry type '${typeFlag}' for ${fullName}`);
    }
    const target = safeExtractPath(destDir, fullName);
    if (!target) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

export function extractZipToDir(archiveBuffer: Buffer, destDir: string): void {
  const entries = unzipSync(archiveBuffer);
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/")) continue;
    const target = safeExtractPath(destDir, name);
    if (!target) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}
