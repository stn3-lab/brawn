// Shared pure-JS tar.gz (ustar + node:zlib) and ZIP (fflate) helpers used by
// release packaging, smoke testing, and packaging E2E tests.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { unzipSync, zipSync } from "fflate";

function oct(value, width) {
  return `${Math.max(0, Math.floor(value)).toString(8).padStart(width - 1, "0")}\0`;
}

function tarHeader(name, size, mtime) {
  const header = Buffer.alloc(512, 0);
  const nameBytes = Buffer.byteLength(name);
  if (nameBytes <= 100) {
    header.write(name, 0, 100, "utf8");
  } else {
    let split = -1;
    for (let index = name.lastIndexOf("/"); index > 0; index = name.lastIndexOf("/", index - 1)) {
      if (
        Buffer.byteLength(name.slice(0, index)) <= 155 &&
        Buffer.byteLength(name.slice(index + 1)) <= 100
      ) {
        split = index;
        break;
      }
    }
    if (split < 0) throw new Error(`archive path too long for ustar: ${name}`);
    header.write(name.slice(0, split), 345, 155, "utf8");
    header.write(name.slice(split + 1), 0, 100, "utf8");
  }
  header.write(oct(0o644, 8), 100, 8, "ascii");
  header.write(oct(0, 8), 108, 8, "ascii");
  header.write(oct(0, 8), 116, 8, "ascii");
  header.write(oct(size, 12), 124, 12, "ascii");
  header.write(oct(mtime, 12), 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("root", 265, 32, "ascii");
  header.write("root", 297, 32, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function* iterTarEntries(tar) {
  let offset = 0;
  while (offset + 512 <= tar.length) {
    if (tar[offset] === 0) break;
    const name = tar.toString("utf8", offset, offset + 100).replace(/\0.*$/, "");
    const prefix = tar.toString("utf8", offset + 345, offset + 500).replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${name}` : name;
    const mode = Number.parseInt(
      tar.toString("ascii", offset + 100, offset + 108).replace(/\0.*$/, "").trim(),
      8,
    );
    const size = Number.parseInt(
      tar.toString("ascii", offset + 124, offset + 136).replace(/\0.*$/, "").trim(),
      8,
    );
    const type = String.fromCharCode(tar[offset + 156] || 0x30);
    offset += 512;
    if (!Number.isFinite(size) || size < 0 || offset + size > tar.length) {
      throw new Error(`Corrupt tar entry size for ${fullName}`);
    }
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    yield { fullName, mode, size, type, data };
  }
}

function resolveSafeTarget(destRoot, rawEntryName) {
  const normalized = rawEntryName.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Unsafe archive entry path: ${rawEntryName}`);
  }
  const resolvedRoot = path.resolve(destRoot);
  const resolvedTarget = path.resolve(resolvedRoot, normalized);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new Error(`Archive entry escapes destination directory: ${rawEntryName}`);
  }
  return resolvedTarget;
}

/**
 * Construct a Date whose local wall-clock components match the UTC components
 * of `mtimeSeconds`, so `fflate`'s local-time DOS timestamp encoding stays
 * deterministic across build timezones (e.g. under `SOURCE_DATE_EPOCH`).
 */
function utcDateForDosTime(mtimeSeconds) {
  const utc = new Date(mtimeSeconds * 1000);
  return new Date(
    Math.max(1980, utc.getUTCFullYear()),
    utc.getUTCMonth(),
    utc.getUTCDate(),
    utc.getUTCHours(),
    utc.getUTCMinutes(),
    utc.getUTCSeconds(),
  );
}

export function writeTarGz(files, destination, mtime) {
  const chunks = [];
  for (const [name, data] of files) {
    chunks.push(tarHeader(name, data.length, mtime), data);
    const remainder = data.length % 512;
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  writeFileSync(destination, gzipSync(Buffer.concat(chunks), { level: 9 }));
}

export function readTarGz(archivePath) {
  const tar = gunzipSync(readFileSync(archivePath));
  const files = new Map();
  for (const { fullName, type, data } of iterTarEntries(tar)) {
    if (type === "0" || type === "\0") {
      files.set(fullName, Buffer.from(data));
    }
  }
  return files;
}

export function extractTarGz(archivePath, destDir) {
  const tar = gunzipSync(readFileSync(archivePath));
  mkdirSync(destDir, { recursive: true });
  let count = 0;
  for (const { fullName, mode, type, data } of iterTarEntries(tar)) {
    if (type === "5" || fullName.endsWith("/")) {
      const targetDir = resolveSafeTarget(destDir, fullName.replace(/\/+$/, ""));
      mkdirSync(targetDir, { recursive: true });
      continue;
    }
    if (type === "0" || type === "\0") {
      const targetFile = resolveSafeTarget(destDir, fullName);
      mkdirSync(path.dirname(targetFile), { recursive: true });
      writeFileSync(targetFile, data);
      if (process.platform !== "win32" && Number.isFinite(mode) && mode > 0) {
        try {
          chmodSync(targetFile, mode & 0o777);
        } catch {
          // Best-effort permission restoration.
        }
      }
      count += 1;
    }
  }
  if (count === 0) {
    throw new Error(`No files extracted from ${archivePath}`);
  }
  return count;
}

export function writeZip(files, destination, mtime) {
  const zippable = Object.create(null);
  for (const [name, data] of files) {
    zippable[name] = data instanceof Uint8Array ? data : Buffer.from(data);
  }
  const zipped = zipSync(zippable, {
    level: 9,
    os: 3,
    attrs: (0o100644 << 16) >>> 0,
    mtime: utcDateForDosTime(mtime),
  });
  writeFileSync(destination, zipped);
}

export function readZip(archivePath) {
  const entries = unzipSync(readFileSync(archivePath));
  const files = new Map();
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/")) continue;
    files.set(name, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }
  return files;
}

export function extractZip(archivePath, destDir) {
  const entries = unzipSync(readFileSync(archivePath));
  const dirs = [];
  const files = [];
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/")) {
      dirs.push(resolveSafeTarget(destDir, name.replace(/\/+$/, "")));
    } else {
      files.push({ target: resolveSafeTarget(destDir, name), data });
    }
  }
  if (files.length === 0) {
    throw new Error(`No files extracted from ${archivePath}`);
  }
  mkdirSync(destDir, { recursive: true });
  for (const targetDir of dirs) {
    mkdirSync(targetDir, { recursive: true });
  }
  for (const { target, data } of files) {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  return files.length;
}
