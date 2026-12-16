// SHA-256 verification and safe pure-JS archive extraction (`fflate` + ustar).

import { createHash, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { unzipSync } from "fflate";

/** Maximum cumulative uncompressed payload allowed from a single release archive (256 MiB). */
export const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;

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

function parsePaxPath(content: Buffer): string | null {
  let pos = 0;
  let pathOverride: string | null = null;
  while (pos < content.length) {
    const spaceIdx = content.indexOf(0x20, pos);
    if (spaceIdx === -1) break;
    const lenStr = content.toString("ascii", pos, spaceIdx).trim();
    const recordLen = Number.parseInt(lenStr, 10);
    if (
      !Number.isFinite(recordLen) ||
      recordLen <= spaceIdx - pos + 1 ||
      pos + recordLen > content.length
    ) {
      break;
    }
    const recordEnd = pos + recordLen;
    const payloadEnd = content[recordEnd - 1] === 0x0a ? recordEnd - 1 : recordEnd;
    const record = content.toString("utf8", spaceIdx + 1, payloadEnd);
    const eqIdx = record.indexOf("=");
    if (eqIdx !== -1 && record.slice(0, eqIdx) === "path") {
      pathOverride = record.slice(eqIdx + 1);
    }
    pos = recordEnd;
  }
  return pathOverride;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

export function extractTarGzToDir(
  archiveBuffer: Buffer,
  destDir: string,
  maxBytes = MAX_EXTRACTED_BYTES,
): void {
  // Bound native gzip inflation so a decompression bomb cannot exhaust memory
  // before the tar entry loop inspects header sizes.
  const maxTarBytes = maxBytes + Math.min(maxBytes, 64 * 1024 * 1024) + 64 * 1024;
  let tar: Buffer;
  try {
    tar = gunzipSync(archiveBuffer, { maxOutputLength: maxTarBytes });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_OUT_OF_BOUNDS") {
      throw new Error(`Archive exceeds maximum extracted size of ${maxBytes} bytes`);
    }
    throw error;
  }
  let offset = 0;
  let nextEntryPath: string | null = null;
  let totalExtractedBytes = 0;
  while (offset + 512 <= tar.length) {
    if (isZeroBlock(tar, offset)) break;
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
    if (offset + size > tar.length) {
      throw new Error(`Truncated tar entry for ${fullName}`);
    }
    const content = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (typeFlag === "g") {
      continue;
    }
    if (typeFlag === "x") {
      const paxPath = parsePaxPath(content);
      if (paxPath !== null) {
        nextEntryPath = paxPath;
      }
      continue;
    }
    if (typeFlag === "L") {
      const longName = content.toString("utf8").replace(/\0.*$/, "");
      if (longName) {
        nextEntryPath = longName;
      }
      continue;
    }
    const entryPath = nextEntryPath ?? fullName;
    nextEntryPath = null;
    if (typeFlag === "5") {
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error(`Unsupported tar entry type '${typeFlag}' for ${entryPath}`);
    }
    const target = safeExtractPath(destDir, entryPath);
    if (!target) continue;
    totalExtractedBytes += size;
    if (totalExtractedBytes > maxBytes) {
      throw new Error(`Archive exceeds maximum extracted size of ${maxBytes} bytes`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

export function extractZipToDir(
  archiveBuffer: Buffer,
  destDir: string,
  maxBytes = MAX_EXTRACTED_BYTES,
): void {
  let declaredBytes = 0;
  const entries = unzipSync(archiveBuffer, {
    filter(file) {
      if (file.name.endsWith("/")) return false;
      safeExtractPath(destDir, file.name);
      declaredBytes += file.originalSize;
      if (declaredBytes > maxBytes) {
        throw new Error(`Archive exceeds maximum extracted size of ${maxBytes} bytes`);
      }
      return true;
    },
  });
  let totalExtractedBytes = 0;
  const validated: Array<{ target: string; data: Uint8Array }> = [];
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/")) continue;
    const target = safeExtractPath(destDir, name);
    if (!target) continue;
    totalExtractedBytes += data.byteLength;
    if (totalExtractedBytes > maxBytes) {
      throw new Error(`Archive exceeds maximum extracted size of ${maxBytes} bytes`);
    }
    validated.push({ target, data });
  }
  for (const { target, data } of validated) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}
