#!/usr/bin/env node
// Build deterministic, cross-platform Brawn release archives.
//
// The packager runs the verification gate, stages the runtime whitelist into a
// temporary directory, writes a .tar.gz and a .zip with pure Node.js (no tar,
// zip, or PowerShell dependency), and verifies both archives before publishing
// them under release/.

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, gunzipSync, gzipSync, inflateRawSync } from "node:zlib";
import { writeThirdPartyLicenses } from "./third-party-licenses.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const RELEASE_DIR = path.join(REPO_ROOT, "release");

const RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "README.zh-CN.md",
  "CHANGELOG.md",
  "LICENSE",
];
const RUNTIME_DIRS = ["assets", "rules", "skills", "sidecars", "dist"];
const NOTICE_FILE = "THIRD_PARTY_LICENSES.txt";
const RUNTIME_ENTRIES = [...RUNTIME_FILES, ...RUNTIME_DIRS];

const STALE_UI_ARTIFACTS = new Set(["dashboard.html", "cockpit-widget.js"]);
const STALE_RUNTIME_ARTIFACTS = new Set(["wait-jobs.mjs"]);
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", ".build-info.json"]);
const TEST_ARTIFACT = /\.test\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const REQUIRED_SOURCE_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "LICENSE",
  "dist/server.mjs",
  "dist/daemon.mjs",
  "dist/hook-guard.mjs",
  "dist/ui/side-panel.html",
  "sidecars/cockpit/sidecar.json",
  `dist/${NOTICE_FILE}`,
];
const REQUIRED_ARCHIVE_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "LICENSE",
  NOTICE_FILE,
  "dist/server.mjs",
  "dist/daemon.mjs",
  "dist/hook-guard.mjs",
  "dist/ui/side-panel.html",
  "sidecars/cockpit/sidecar.json",
];

function usage(stream) {
  stream.write(
    [
      "Usage: npm run package:release -- [--skip-tests] [--tag <tag>]",
      "  --skip-tests  Rebuild runtime and UI, then pack without running tests.",
      "  --tag <tag>   Require the release tag to equal v<package.json version>.",
      "                GITHUB_REF_NAME is used when --tag is omitted.",
      "                Required when GITHUB_ACTIONS=true; optional for local dry runs.",
      "",
    ].join("\n"),
  );
}

function fail(message) {
  console.error(`[package-release] ERROR: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  let skipTests = false;
  let tag;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--skip-tests") {
      skipTests = true;
    } else if (arg === "--tag") {
      tag = argv[index + 1];
      index += 1;
      if (!tag || tag.startsWith("--")) fail("--tag requires a value such as v0.2.0-beta");
    } else if (arg.startsWith("--tag=")) {
      tag = arg.slice("--tag=".length);
      if (!tag) fail("--tag requires a value such as v0.2.0-beta");
    } else if (arg === "-h" || arg === "--help") {
      usage(process.stdout);
      process.exit(0);
    } else {
      console.error(`[package-release] Unknown option: ${arg}`);
      usage(process.stderr);
      process.exit(2);
    }
  }
  return { skipTests, tag };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function npmInvocation(args) {
  if (process.platform !== "win32") return { command: "npm", args };
  const execPath = process.env.npm_execpath;
  if (execPath && /\.(?:c?js|mjs)$/i.test(execPath)) {
    return { command: process.execPath, args: [execPath, ...args] };
  }
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", "npm.cmd", ...args],
  };
}

function runNpm(args) {
  console.log(`[package-release] npm ${args.join(" ")}`);
  const invocation = npmInvocation(args);
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: "inherit",
    shell: false,
  });
  if (result.error) fail(`could not run npm ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function shouldCopy(source) {
  const name = path.basename(source);
  if (IGNORED_NAMES.has(name)) return false;
  if (TEST_ARTIFACT.test(name)) return false;
  if (STALE_UI_ARTIFACTS.has(name) && path.basename(path.dirname(source)) === "ui") return false;
  if (STALE_RUNTIME_ARTIFACTS.has(name) && path.basename(path.dirname(source)) === "dist") return false;
  return true;
}

function stageRuntime(rootDir, stagingDir) {
  for (const entry of RUNTIME_ENTRIES) {
    if (!existsSync(path.join(rootDir, entry))) fail(`missing required runtime payload: ${entry}`);
  }
  for (const entry of RUNTIME_FILES) {
    cpSync(path.join(rootDir, entry), path.join(stagingDir, entry));
  }
  for (const entry of RUNTIME_DIRS) {
    cpSync(path.join(rootDir, entry), path.join(stagingDir, entry), {
      recursive: true,
      force: true,
      filter: shouldCopy,
    });
  }
}

function walkFiles(root, current = root, files = []) {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      walkFiles(root, full, files);
    } else if (entry.isFile()) {
      files.push(path.relative(root, full).replaceAll(path.sep, "/"));
    }
  }
  return files.sort();
}

function readStagedFiles(stagingDir) {
  return new Map(
    walkFiles(stagingDir).map((name) => [name, readFileSync(path.join(stagingDir, name))]),
  );
}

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
      if (Buffer.byteLength(name.slice(0, index)) <= 155 && Buffer.byteLength(name.slice(index + 1)) <= 100) {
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

function writeTarGz(files, destination, mtime) {
  const chunks = [];
  for (const [name, data] of files) {
    chunks.push(tarHeader(name, data.length, mtime), data);
    const remainder = data.length % 512;
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  writeFileSync(destination, gzipSync(Buffer.concat(chunks), { level: 9 }));
}

let CRC_TABLE = null;
function crc32(buffer) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      CRC_TABLE[index] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getUTCFullYear());
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

function writeZip(files, destination, mtime) {
  const { time, date } = dosDateTime(new Date(mtime * 1000));
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBuffer = Buffer.from(name, "utf8");
    const compressed = deflateRawSync(data, { level: 9 });
    const checksum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    localChunks.push(local, nameBuffer, compressed);
    centralChunks.push(central, nameBuffer);
    offset += local.length + nameBuffer.length + compressed.length;
  }

  const centralSize = centralChunks.reduce((total, chunk) => total + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(destination, Buffer.concat([...localChunks, ...centralChunks, end]));
}

function readTarGz(archive) {
  const tar = gunzipSync(readFileSync(archive));
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    if (tar[offset] === 0) break;
    const name = tar.toString("utf8", offset, offset + 100).replace(/\0.*$/, "");
    const prefix = tar.toString("utf8", offset + 345, offset + 500).replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(tar.toString("ascii", offset + 124, offset + 136).replace(/\0.*$/, "").trim(), 8);
    const type = String.fromCharCode(tar[offset + 156] || 0x30);
    offset += 512;
    if (type === "0" || type === "\0") files.set(fullName, tar.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

function readZip(archive) {
  const buffer = readFileSync(archive);
  let end = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65_557); index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      end = index;
      break;
    }
  }
  if (end < 0) throw new Error("ZIP end-of-central-directory record not found");
  const entries = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const files = new Map();
  for (let entry = 0; entry < entries; entry += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("invalid ZIP central directory");
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    files.set(name, method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function buildIdIn(text) {
  return [...text.matchAll(/\bbuild_id\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
}

const SIDECAR_MANIFEST = "sidecars/cockpit/sidecar.json";
const SIDECAR_VIEW_ENTRYPOINT = "SIDECAR_UI_ENTRYPOINT_AUX_PANE";

function validateSidecarManifest(files, label) {
  const raw = files.get(SIDECAR_MANIFEST);
  if (!raw) fail(`${label} is missing ${SIDECAR_MANIFEST}`);
  let manifest;
  try {
    manifest = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    fail(`${label} ${SIDECAR_MANIFEST} is not valid JSON: ${error.message}`);
  }
  if (manifest.command !== "node") fail(`${label} ${SIDECAR_MANIFEST} command must be node`);
  if (
    !Array.isArray(manifest.args) ||
    manifest.args.length !== 1 ||
    manifest.args[0] !== "../../dist/daemon.mjs"
  ) {
    fail(`${label} ${SIDECAR_MANIFEST} args must be exactly ["../../dist/daemon.mjs"]`);
  }
  if (manifest.has_web_ui !== true) fail(`${label} ${SIDECAR_MANIFEST} must enable has_web_ui`);
  const views = manifest.ui_config?.views;
  if (!Array.isArray(views) || views[0]?.path !== "/") {
    fail(`${label} ${SIDECAR_MANIFEST} must expose the root web UI view`);
  }
  if (views[0]?.entrypoint !== SIDECAR_VIEW_ENTRYPOINT) {
    fail(`${label} ${SIDECAR_MANIFEST} must use the aux-pane entrypoint`);
  }
}

function assertArchive(archiveFiles, stagedFiles, label) {
  const archiveNames = [...archiveFiles.keys()].sort();
  const stagedNames = [...stagedFiles.keys()].sort();
  const expected = [...stagedNames, ...stagedNames.map((name) => `${name}/`)].sort();
  const unexpected = archiveNames.filter((name) => !expected.includes(name));
  if (unexpected.length > 0) fail(`${label} contains unexpected entries: ${unexpected.join(", ")}`);
  for (const name of stagedNames) {
    const archived = archiveFiles.get(name);
    if (!archived) fail(`${label} is missing ${name}`);
    if (!archived.equals(stagedFiles.get(name))) fail(`${label} corrupted ${name}`);
  }
  for (const name of archiveNames) {
    const base = path.basename(name);
    if (IGNORED_NAMES.has(base) || TEST_ARTIFACT.test(base)) {
      fail(`${label} contains a forbidden entry: ${name}`);
    }
    if (name.startsWith("dist/ui/") && STALE_UI_ARTIFACTS.has(base)) {
      fail(`${label} contains a stale UI artifact: ${name}`);
    }
    if (name.startsWith("dist/") && STALE_RUNTIME_ARTIFACTS.has(base)) {
      fail(`${label} contains a stale runtime artifact: ${name}`);
    }
  }
  for (const name of REQUIRED_ARCHIVE_FILES) {
    if (!archiveFiles.has(name)) fail(`${label} is missing required entry: ${name}`);
  }
  validateSidecarManifest(archiveFiles, label);
  if (archiveFiles.has(`dist/${NOTICE_FILE}`)) {
    fail(`${label} must promote dist/${NOTICE_FILE} to the archive root`);
  }

  const serverIds = buildIdIn(archiveFiles.get("dist/server.mjs").toString("utf8"));
  const uiIds = buildIdIn(archiveFiles.get("dist/ui/side-panel.html").toString("utf8"));
  if (serverIds.length !== 1 || uiIds.length !== 1 || serverIds[0] !== uiIds[0]) {
    fail(`${label} does not carry one paired backend/UI build_id`);
  }
}

async function main() {
  const { skipTests, tag } = parseArgs(process.argv.slice(2));
  const packageJson = readJson(path.join(REPO_ROOT, "package.json"));
  const pluginJson = readJson(path.join(REPO_ROOT, "plugin.json"));
  const uiPackageJson = readJson(path.join(REPO_ROOT, "ui", "package.json"));
  const version = String(packageJson.version ?? "");
  if (!version) fail("package.json has no version");
  if (version !== pluginJson.version) {
    fail(`package.json version ${version} does not match plugin.json version ${pluginJson.version}`);
  }
  if (version !== uiPackageJson.version) {
    fail(`package.json version ${version} does not match ui/package.json version ${uiPackageJson.version}`);
  }

  const releaseTag = tag ?? process.env.GITHUB_REF_NAME;
  const inGitHubActions = process.env.GITHUB_ACTIONS === "true";
  if (inGitHubActions && !releaseTag) {
    fail(
      "GITHUB_ACTIONS=true requires --tag <tag> or GITHUB_REF_NAME; " +
        "tagless packaging is only allowed for local dry runs",
    );
  }
  const expectedTag = `v${version}`;
  if (releaseTag && releaseTag !== expectedTag) {
    fail(`release tag ${releaseTag} does not match package version; expected ${expectedTag}`);
  }

  if (skipTests) {
    console.log("[package-release] Building runtime and UI (tests skipped)...");
    runNpm(["run", "build:all"]);
  } else {
    console.log("[package-release] Verifying: typecheck -> build:all -> test -> build:all...");
    runNpm(["run", "typecheck"]);
    runNpm(["run", "build:all"]);
    runNpm(["test"]);
    // `npm test` rebuilds only the backend bundle; rebuild both surfaces so the
    // packed server and dashboard always share one build_id.
    runNpm(["run", "build:all"]);
  }

  writeThirdPartyLicenses({ rootDir: REPO_ROOT });
  for (const file of REQUIRED_SOURCE_FILES) {
    const full = path.join(REPO_ROOT, file);
    if (!existsSync(full) || statSync(full).size === 0) {
      fail(`missing or empty runtime file: ${file}; run npm run build:all first`);
    }
  }

  const stagingDir = mkdtempSync(path.join(os.tmpdir(), "brawn-release-"));
  const archiveBase = `brawn-v${version}`;
  const tarPath = path.join(RELEASE_DIR, `${archiveBase}.tar.gz`);
  const zipPath = path.join(RELEASE_DIR, `${archiveBase}.zip`);
  try {
    stageRuntime(REPO_ROOT, stagingDir);
    const stagedNotice = path.join(stagingDir, "dist", NOTICE_FILE);
    if (!existsSync(stagedNotice)) fail(`staged payload is missing dist/${NOTICE_FILE}`);
    renameSync(stagedNotice, path.join(stagingDir, NOTICE_FILE));
    const stagedFiles = readStagedFiles(stagingDir);
    for (const name of REQUIRED_ARCHIVE_FILES) {
      if (!stagedFiles.has(name)) fail(`staged payload is missing ${name}`);
    }

    const sourceEpoch = Number.parseInt(process.env.SOURCE_DATE_EPOCH ?? "", 10);
    const mtime = Number.isFinite(sourceEpoch) ? sourceEpoch : Math.floor(Date.now() / 1000);

    mkdirSync(RELEASE_DIR, { recursive: true });
    console.log(`[package-release] Writing ${path.basename(tarPath)}...`);
    writeTarGz(stagedFiles, tarPath, mtime);
    console.log(`[package-release] Writing ${path.basename(zipPath)}...`);
    writeZip(stagedFiles, zipPath, mtime);

    assertArchive(readTarGz(tarPath), stagedFiles, path.basename(tarPath));
    assertArchive(readZip(zipPath), stagedFiles, path.basename(zipPath));

    const checksums = [tarPath, zipPath]
      .map((file) => `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${path.basename(file)}`)
      .join("\n");
    writeFileSync(path.join(RELEASE_DIR, "SHA256SUMS.txt"), `${checksums}\n`, "utf8");

    const rawUrgency = String(process.env.BRAWN_UPDATE_URGENCY ?? "normal").trim().toLowerCase();
    const updateManifest = {
      schema_version: 1,
      version,
      tag: expectedTag,
      urgency: rawUrgency === "critical" ? "critical" : "normal",
      min_version: String(process.env.BRAWN_UPDATE_MIN_VERSION ?? "").trim() || null,
      summary: String(process.env.BRAWN_UPDATE_SUMMARY ?? "").trim() || null,
      published_at: new Date(mtime * 1000).toISOString(),
      release_url: `https://github.com/stn3-lab/brawn/releases/tag/${expectedTag}`,
      marketplace_id: String(process.env.BRAWN_MARKETPLACE_ID ?? "").trim() || null,
      marketplace_url: String(process.env.BRAWN_MARKETPLACE_URL ?? "").trim() || null,
      assets: {
        tar_gz: path.basename(tarPath),
        zip: path.basename(zipPath),
        sha256sums: "SHA256SUMS.txt",
      },
    };
    writeFileSync(
      path.join(RELEASE_DIR, "update-manifest.json"),
      `${JSON.stringify(updateManifest, null, 2)}\n`,
      "utf8",
    );

    const size = (file) => `${(statSync(file).size / 1024).toFixed(1)} KiB`;
    console.log(
      `[package-release] Verified ${stagedFiles.size} runtime files; wrote ${path.basename(tarPath)} (${size(tarPath)}), ${path.basename(zipPath)} (${size(zipPath)}), SHA256SUMS.txt, and update-manifest.json.`,
    );
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
