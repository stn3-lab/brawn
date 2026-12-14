#!/usr/bin/env node
// Collect the licenses of every production dependency bundled into Brawn.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_OUT = path.join(DEFAULT_ROOT, "dist", "THIRD_PARTY_LICENSES.txt");
const LICENSE_FILE = /^(?:licen[cs]e|copying|copyright)(?:[.\-_].*)?$/i;

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function packageDirFor(name, fromDir) {
  let current = path.resolve(fromDir);
  for (;;) {
    const candidate = path.join(current, "node_modules", ...name.split("/"));
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function dependencyQueue(manifest) {
  const queue = [];
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    queue.push({ name, required: true });
  }
  for (const name of Object.keys(manifest.peerDependencies ?? {})) {
    queue.push({ name, required: false });
  }
  for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
    queue.push({ name, required: false });
  }
  return queue;
}

function licenseLabel(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object" && typeof value.type === "string") return value.type;
  return "UNKNOWN";
}

function collectPackages(rootDir) {
  const manifests = [
    path.join(rootDir, "package.json"),
    path.join(rootDir, "ui", "package.json"),
  ].filter((file) => existsSync(file));

  const queue = [];
  for (const manifestPath of manifests) {
    const manifest = readJson(manifestPath);
    for (const dependency of dependencyQueue(manifest)) {
      queue.push({ ...dependency, fromDir: path.dirname(manifestPath) });
    }
  }

  const seen = new Set();
  const packages = [];
  while (queue.length > 0) {
    const { name, fromDir, required } = queue.shift();
    const dir = packageDirFor(name, fromDir);
    if (!dir) {
      if (!required) continue;
      throw new Error(
        `cannot find installed runtime dependency ${name} from ${fromDir}; run npm ci and npm --prefix ui ci first`,
      );
    }
    const manifest = readJson(path.join(dir, "package.json"));
    const version = String(manifest.version ?? "0.0.0");
    const key = `${manifest.name ?? name}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);

    packages.push({
      name: String(manifest.name ?? name),
      version,
      license: licenseLabel(manifest.license),
      repository:
        typeof manifest.repository === "string"
          ? manifest.repository
          : manifest.repository?.url ?? "",
      dir,
    });

    for (const dependency of dependencyQueue(manifest)) {
      queue.push({ ...dependency, fromDir: dir });
    }
  }

  return packages.sort((left, right) =>
    `${left.name}@${left.version}`.localeCompare(`${right.name}@${right.version}`),
  );
}

function licenseFiles(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function normalizeText(text) {
  return `${text.replace(/\r\n?/g, "\n").replace(/\s+$/, "")}\n`;
}

export function renderThirdPartyLicenses(rootDir = DEFAULT_ROOT) {
  const packages = collectPackages(rootDir);
  const lines = [
    "THIRD-PARTY SOFTWARE LICENSES",
    "",
    "Brawn bundles or links the following third-party packages in its",
    "distributed artifacts. The full license text for each package is reproduced below.",
    "",
    "Generated from package.json, ui/package.json, and installed node_modules.",
    "",
  ];

  for (const pkg of packages) {
    lines.push("=".repeat(78));
    lines.push(`${pkg.name} ${pkg.version}`);
    lines.push(`License: ${pkg.license}`);
    if (pkg.repository) lines.push(`Repository: ${pkg.repository}`);
    lines.push("-".repeat(78));
    const files = licenseFiles(pkg.dir);
    if (files.length === 0) {
      lines.push(`No license file was shipped with ${pkg.name}; see the declared ${pkg.license} license.`);
    } else {
      for (const file of files) {
        lines.push(`[${file}]`);
        lines.push(normalizeText(readFileSync(path.join(pkg.dir, file), "utf8")));
      }
    }
    lines.push("");
  }

  lines.push("=".repeat(78));
  lines.push("THIRD-PARTY TRADEMARKS");
  lines.push("-".repeat(78));
  lines.push(
    "Third-party product names, logos, and trademarks displayed in the Brawn UI",
  );
  lines.push(
    "(including Google / Gemini / Antigravity, Anthropic / Claude, OpenAI / Codex,",
  );
  lines.push(
    "and DeepSeek) are the property of their respective owners and are used strictly",
  );
  lines.push(
    "for nominative identification. Brawn is an independent project and is not",
  );
  lines.push(
    "affiliated with, endorsed by, or sponsored by any of those companies.",
  );
  lines.push("");

  return { text: `${lines.join("\n").replace(/\s+$/, "")}\n`, packages };
}

export function writeThirdPartyLicenses({ rootDir = DEFAULT_ROOT, outFile = DEFAULT_OUT } = {}) {
  const { text, packages } = renderThirdPartyLicenses(rootDir);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, text, "utf8");
  return { outFile, packages: packages.length, bytes: statSync(outFile).size };
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  try {
    const result = writeThirdPartyLicenses();
    console.log(
      `Wrote ${path.relative(DEFAULT_ROOT, result.outFile)} (${result.packages} packages, ${result.bytes} bytes).`,
    );
  } catch (error) {
    console.error(`[third-party-licenses] ERROR: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
