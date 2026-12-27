#!/usr/bin/env node
// Bundle the Brawn production entrypoints into self-contained ESM files.

import { build } from "esbuild";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeBuildInfo, writeBuildInfoHandoff } from "./build-info.mjs";
import { writeThirdPartyLicenses } from "./third-party-licenses.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptsDir, "..");
const buildInfo = computeBuildInfo({ rootDir });

// The SDK's optional AJV provider is only used for JSON-Schema output
// validation. Brawn registers Zod input schemas and no output schema, so
// bundle a tiny in-memory shim instead of pulling AJV's code generator into
// every runtime artifact.
const ajvShimPlugin = {
  name: "ajv-shim",
  setup(build) {
    build.onResolve({ filter: /^ajv(-formats)?$/ }, (args) => ({
      path: args.path,
      namespace: "ajv-shim",
    }));
    build.onLoad({ filter: /.*/, namespace: "ajv-shim" }, (args) => ({
      loader: "js",
      contents:
        args.path === "ajv-formats"
          ? "export default function addFormats() {}"
          : `export default class Ajv {
  constructor() {}
  addSchema() { return this; }
  getSchema() { return undefined; }
  compile() { return () => true; }
  errorsText() { return "invalid"; }
}`,
    }));
  },
};

// `ws` probes these optional native accelerators behind `try/catch`. Published
// bundles ship without `node_modules`, so resolve them to harmless empty
// modules and let ws use its pure-JavaScript mask/UTF-8 fallbacks.
const wsOptionalNativeStub = {
  name: "ws-optional-native-stub",
  setup(build) {
    build.onResolve({ filter: /^(?:bufferutil|utf-8-validate)$/ }, (args) => ({
      path: args.path,
      namespace: "ws-optional-native-stub",
    }));
    build.onLoad(
      { filter: /.*/, namespace: "ws-optional-native-stub" },
      () => ({ loader: "js", contents: "module.exports = {};" }),
    );
  },
};

const ENTRYPOINTS = [
  ["src/mcp/server.ts", "dist/server.mjs"],
  ["src/guard/hook_guard.ts", "dist/hook-guard.mjs"],
  ["src/daemon/index.ts", "dist/daemon.mjs"],
  ["src/jobs/executors/acp_bridge.ts", "dist/acp-bridge.mjs"],
  ["src/codex_cli/index.ts", "dist/codex-cli.mjs"],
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
      throw new Error(`required entrypoint is missing: ${entry}`);
    }
    const outPath = path.join(rootDir, outfile);
    mkdirSync(path.dirname(outPath), { recursive: true });
    await build({
      entryPoints: [entryPath],
      outfile: outPath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      external: ["node:sqlite"],
      sourcemap: false,
      minify: true,
      legalComments: "none",
      banner: {
        js:
          "#!/usr/bin/env node\n" +
          'import { createRequire as __brawnCreateRequire } from "node:module";\n' +
          "const require = __brawnCreateRequire(import.meta.url);",
      },
      define: {
        __BRAWN_BUILD_INFO__: JSON.stringify(buildInfo),
      },
      logLevel: "warning",
      plugins: [ajvShimPlugin, wsOptionalNativeStub],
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
