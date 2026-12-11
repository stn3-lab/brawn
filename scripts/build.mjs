#!/usr/bin/env node
// Bundle the GeminIron production entrypoints into self-contained ESM files.

import { build } from "esbuild";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeBuildInfo, writeBuildInfoHandoff } from "./build-info.mjs";
import { writeThirdPartyLicenses } from "./third-party-licenses.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptsDir, "..");
const buildInfo = computeBuildInfo({ rootDir });

const ENTRYPOINTS = [
  ["src/mcp/server.ts", "dist/server.mjs"],
  ["src/guard/hook_guard.ts", "dist/hook-guard.mjs"],
  ["src/daemon/index.ts", "dist/daemon.mjs"],
];

function chmodExecutable(filePath) {
  try {
    chmodSync(filePath, 0o755);
  } catch (error) {
    console.error(`WARNING: could not chmod ${filePath}: ${error.message}`);
  }
}

async function buildEntrypoints() {
  let built = 0;
  for (const [entry, outfile] of ENTRYPOINTS) {
    const entryPath = path.join(rootDir, entry);
    if (!existsSync(entryPath)) {
      console.log(`Skipping ${entry} (not present in this build).`);
      continue;
    }
    const outPath = path.join(rootDir, outfile);
    mkdirSync(path.dirname(outPath), { recursive: true });
    await build({
      entryPoints: [entryPath],
      outfile: outPath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node18",
      sourcemap: false,
      legalComments: "none",
      banner: { js: "#!/usr/bin/env node" },
      define: {
        __GEMINIRON_BUILD_INFO__: JSON.stringify(buildInfo),
      },
      logLevel: "warning",
    });
    chmodExecutable(outPath);
    console.log(`Built ${outfile}`);
    built += 1;
  }
  if (built === 0) {
    console.log("No Node entrypoints present yet; nothing to bundle.");
  }
}

await buildEntrypoints();
writeBuildInfoHandoff(path.join(rootDir, "dist"), buildInfo);
const licenses = writeThirdPartyLicenses({ rootDir });
console.log(
  `Wrote dist/THIRD_PARTY_LICENSES.txt (${licenses.packages} packages, ${licenses.bytes} bytes).`,
);
