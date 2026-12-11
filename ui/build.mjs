import { build } from "esbuild";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveUiBuildInfo } from "../scripts/build-info.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(root, "..");
const packageJson = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
const buildInfo = resolveUiBuildInfo({ rootDir: repoRoot });
const distUi = path.resolve(root, "..", "dist", "ui");
const dashboardPath = path.join(distUi, "dashboard.html");
const legacyWidgetPath = path.join(distUi, "cockpit-widget.js");
// Remove stale duplicate artifacts so publish never ships them.
const legacySidePanelPath = path.join(distUi, "side-panel.html");
const KIB = 1024;
const MIB = 1024 * KIB;

/**
 * Two different ceilings — do not conflate them:
 *
 * 1. PERFORMANCE BUDGET (soft, `1 MiB`): our own headroom target for the
 *    single-file dashboard. Exceeding it prints a warning and still builds, so a
 *    legitimate feature can land and be slimmed down afterwards.
 * 2. PLATFORM HARD LIMIT (hard, `10 MiB`): the real maximum an Antigravity
 *    `ui://` MCP App resource may occupy. Exceeding it fails the build because
 *    the host would refuse to load the bundle at runtime.
 *
 * The previous `>= 1 MiB` hard failure mistook the `CallToolResult` 1 MiB
 * envelope limit (a *tool response* budget) for the HTML resource ceiling.
 */
const PERF_BUDGET_BYTES = 1 * MIB;
const PLATFORM_HARD_LIMIT_BYTES = 10 * MIB;

const inlineCss = {
  name: "inline-css",
  setup(buildApi) {
    buildApi.onResolve({ filter: /\?inline$/ }, (args) => ({
      path: path.resolve(args.resolveDir, args.path.replace(/\?inline$/, "")),
      namespace: "inline-css",
    }));
    buildApi.onLoad({ filter: /.*/, namespace: "inline-css" }, async (args) => ({
      contents: await readFile(args.path, "utf8"),
      loader: "text",
    }));
  },
};

// Zod's locale barrel imports every shipped language. The side panel only
// needs the default English messages and our Chinese UI locale; dropping the
// rest keeps the single-file dashboard well under its size budget.
const zodLocales = {
  name: "zod-locales",
  setup(buildApi) {
    buildApi.onResolve({ filter: /locales\/index\.js$/ }, (args) => ({
      path: path.resolve(args.resolveDir, args.path),
      namespace: "zod-locales",
    }));
    buildApi.onLoad({ filter: /.*/, namespace: "zod-locales" }, (args) => {
      const dir = path.dirname(args.path);
      return {
        contents: [
          `export { default as en } from ${JSON.stringify(path.join(dir, "en.js"))};`,
          `export { default as zhCN } from ${JSON.stringify(path.join(dir, "zh-CN.js"))};`,
          "",
        ].join("\n"),
        loader: "js",
        resolveDir: dir,
      };
    });
  },
};

/* ------------------------------------------------------------------ *
 * 1. Single-file dashboard (inline + unified side panel)
 * ------------------------------------------------------------------ */

// `metafile` is always requested: `--analyze` reports it, and the build itself
// uses it to print a precise byte breakdown when the soft budget is exceeded.
const dashboard = await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  minify: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  write: false,
  legalComments: "none",
  // Emit Chinese labels as raw UTF-8 instead of `\uXXXX` escapes. The document
  // is served with `<meta charset="utf-8">`, so the escapes only cost bytes —
  // roughly 120 KiB of pure escaping overhead in the dashboard bundle.
  charset: "utf8",
  absWorkingDir: root,
  define: {
    __GEMINIRON_UI_BUILD_INFO__: JSON.stringify(buildInfo),
    __GEMINIRON_APP_VERSION__: JSON.stringify(String(packageJson.version)),
  },
  plugins: [zodLocales],
  metafile: true,
});

const javascript = dashboard.outputFiles.map((file) => file.text).join("\n");
const stylesheet = await readFile(path.join(root, "src", "styles.css"), "utf8");
const cockpitStylesheet = await readFile(path.join(root, "src", "cockpit", "cockpit.css"), "utf8");
// The orphaned Context & Usage monitor surface (and its stylesheet) is
// retired: telemetry now lives on the Cockpit's Brain Orb.
// The trajectory ledger and statistics table are only mounted inside the side
// panel, but their styles ship in the same single-file dashboard.
const trajectoryStylesheet = await readFile(path.join(root, "src", "trajectory.css"), "utf8");

// Minify CSS through esbuild so the single-file dashboard keeps headroom under
// the performance budget as the cockpit grows.
async function minifyCss(text) {
  const result = await build({
    stdin: { contents: text, loader: "css", resolveDir: root },
    bundle: false,
    minify: true,
    write: false,
    legalComments: "none",
  });
  return result.outputFiles.map((file) => file.text).join("\n");
}

// Minify every inlined sheet separately so `--analyze` can report the real
// per-file byte cost, then concatenate exactly what the document ships.
const inlineCssSheets = await Promise.all([
  ["styles.css", stylesheet],
  ["cockpit/cockpit.css", cockpitStylesheet],
  ["trajectory.css", trajectoryStylesheet],
].map(async ([name, source]) => ({ name, minified: await minifyCss(source) })));

const minifiedStyles = inlineCssSheets.map((sheet) => sheet.minified).join("\n");

function inlineSafe(text) {
  return text.replace(/<\/(script|style)/gi, "<\\/$1");
}

const htmlHead = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <title>GeminIron</title>
  <style>`;
const htmlTail = `</style>
</head>
<body>
  <div id="app" class="app"></div>
  <script>`;

const html = `${htmlHead}${inlineSafe(minifiedStyles)}${htmlTail}${inlineSafe(javascript)}</script>
</body>
</html>
`;

/* ------------------------------------------------------------------ *
 * 2. Bundle composition analysis (--analyze)
 * ------------------------------------------------------------------ */

const kib = (bytes) => `${(bytes / KIB).toFixed(1)} KiB`;
const padding = (text, width) => String(text).padStart(width);

/**
 * Classify every esbuild input into the buckets a reviewer cares about:
 * third-party dependency or our own `src/` tree (by directory).
 *
 * CSS never appears here: the sheets are read from disk and minified
 * separately (below), so the dashboard metafile only contains JS inputs.
 */
function classifyInput(inputPath) {
  if (inputPath.includes("node_modules/")) {
    const match = inputPath.match(/node_modules\/(@[^/]+\/[^/]+|[^/]+)/);
    return { group: `dependency: ${match ? match[1] : inputPath}`, kind: "dependency" };
  }
  const parts = inputPath.split("/");
  if (parts[0] === "src") {
    // Group by the containing directory, not by the file: `src/app/normalize.ts`
    // belongs to `src/app/`, `src/i18n.ts` to `src/ (root)`.
    const area = parts.length > 2 ? `${parts.slice(0, -1).join("/")}/` : "src/ (root)";
    return { group: `own source: ${area}`, kind: "source" };
  }
  return { group: `other: ${inputPath}`, kind: "other" };
}

function analyzeDashboardBundle() {
  const outputs = Object.values(dashboard.metafile?.outputs ?? {});
  const inputs = Object.assign({}, ...outputs.map((entry) => entry.inputs ?? {}));
  const rows = Object.entries(inputs)
    .map(([inputPath, metadata]) => ({
      inputPath,
      bytes: metadata.bytesInOutput ?? 0,
      ...classifyInput(inputPath),
    }))
    .sort((left, right) => right.bytes - left.bytes);

  const jsBytes = Buffer.byteLength(javascript, "utf8");
  const cssBytes = Buffer.byteLength(minifiedStyles, "utf8");
  const totalBytes = Buffer.byteLength(html, "utf8");
  const scriptTagBytes = Buffer.byteLength(inlineSafe(javascript), "utf8") - jsBytes;
  const cssTagBytes = Buffer.byteLength(inlineSafe(minifiedStyles), "utf8") - cssBytes;
  const shellBytes = Math.max(0, totalBytes - jsBytes - cssBytes - scriptTagBytes - cssTagBytes);

  // The exact sheets concatenated into `<style>` above: byte totals here are the
  // shipped minified sizes (not raw source), so the report matches the artifact.
  const cssSheets = inlineCssSheets.map((sheet) => ({
    name: sheet.name,
    bytes: Buffer.byteLength(sheet.minified, "utf8"),
  }));
  const cssSheetSeparators = "\n".repeat(Math.max(0, cssSheets.length - 1));
  const cssSheetTotal =
    cssSheets.reduce((sum, sheet) => sum + sheet.bytes, 0) +
    Buffer.byteLength(cssSheetSeparators, "utf8");
  if (cssSheetTotal !== cssBytes) {
    throw new Error(
      `CSS analysis mismatch: sheets total ${cssSheetTotal} bytes, inline style ${cssBytes} bytes`,
    );
  }

  const bucketTotals = new Map();
  for (const row of rows) {
    bucketTotals.set(row.group, (bucketTotals.get(row.group) ?? 0) + row.bytes);
  }

  const share = (bytes) => `${((bytes / totalBytes) * 100).toFixed(1)}%`;
  const line = "─".repeat(72);
  console.log(`\n${line}`);
  console.log(`dashboard.html bundle composition — ${path.relative(root, dashboardPath)}`);
  console.log(`${totalBytes} bytes (${kib(totalBytes)}) total`);
  console.log(line);
  console.log(`${padding("bytes", 10)}  ${padding("KiB", 9)}  ${padding("share", 7)}  module`);
  console.log(`${padding("─".repeat(10), 10)}  ${padding("─".repeat(9), 9)}  ${padding("─".repeat(7), 7)}  ${"─".repeat(36)}`);
  console.log(`${padding(jsBytes, 10)}  ${padding(kib(jsBytes), 9)}  ${padding(share(jsBytes), 7)}  inline <script> (esbuild output)`);
  console.log(`${padding(cssBytes, 10)}  ${padding(kib(cssBytes), 9)}  ${padding(share(cssBytes), 7)}  inline <style> (all minified sheets)`);
  if (shellBytes > 0) {
    console.log(`${padding(shellBytes, 10)}  ${padding(kib(shellBytes), 9)}  ${padding(share(shellBytes), 7)}  document shell + inline escaping`);
  }

  console.log(`\nInline CSS sheets (minified, as shipped):`);
  for (const sheet of cssSheets) {
    console.log(`${padding(sheet.bytes, 10)}  ${padding(kib(sheet.bytes), 9)}  ${padding(share(sheet.bytes), 7)}  src/${sheet.name}`);
  }
  console.log(`${padding(cssSheetTotal, 10)}  ${padding(kib(cssSheetTotal), 9)}  ${padding(share(cssSheetTotal), 7)}  CSS total`);

  if (rows.length > 0) {
    console.log(`\nTop bundled modules (bytes attributed by esbuild):`);
    for (const row of rows.slice(0, 15)) {
      const jsShare = ((row.bytes / jsBytes) * 100).toFixed(1);
      console.log(`${padding(row.bytes, 10)}  ${padding(kib(row.bytes), 9)}  ${padding(`${jsShare}%`, 7)}  ${row.inputPath}`);
    }

    console.log(`\nTotals by group (JS only):`);
    for (const [group, bytes] of [...bucketTotals.entries()].sort((left, right) => right[1] - left[1])) {
      const jsShare = ((bytes / jsBytes) * 100).toFixed(1);
      console.log(`${padding(bytes, 10)}  ${padding(kib(bytes), 9)}  ${padding(`${jsShare}%`, 7)}  ${group}`);
    }
  }
  console.log(line);
  return { jsBytes, cssBytes, shellBytes, totalBytes, cssSheets, rows, bucketTotals };
}

/* ------------------------------------------------------------------ *
 * 3. Validation
 * ------------------------------------------------------------------ */

const problems = [];

// Unit tests live next to the modules they cover (`src/**/*.test.ts`). They are
// never imported by an entrypoint, but fail the build loudly if a future import
// graph ever drags one into a shipped single-file bundle.
const testInputs = Object.values(dashboard.metafile?.outputs ?? {})
  .flatMap((output) => Object.keys(output.inputs ?? {}))
  .filter((input) => /\.test\.tsx?$/.test(input));
if (testInputs.length) {
  problems.push(`test modules leaked into the production bundles: ${[...new Set(testInputs)].join(", ")}`);
}
const warnings = [];
const externalScript = /<script\b[^>]*\bsrc\s*=\s*["']?https?:\/\//i;
const externalStyle = /<link\b[^>]*\bhref\s*=\s*["']?https?:\/\//i;
if (externalScript.test(html)) problems.push("dashboard.html has an external http(s) script tag");
if (externalStyle.test(html)) problems.push("dashboard.html has an external http(s) stylesheet link");
await mkdir(distUi, { recursive: true });
await rm(legacySidePanelPath, { force: true });
// The standalone widget pipeline is retired; remove any stale build output so
// publish never re-ships an obsolete artifact from an older checkout.
await rm(legacyWidgetPath, { force: true });
// The side panel is served from this single artifact; the surface is chosen at
// runtime from the injected `agent-flow-surface` meta tag.
await writeFile(dashboardPath, html, "utf8");

const dashboardBytes = (await stat(dashboardPath)).size;

console.log(`Built dist/ui/dashboard.html: ${dashboardBytes} bytes (${(dashboardBytes / KIB).toFixed(1)} KiB).`);

// Soft performance budget: warn, but keep building.
if (dashboardBytes > PERF_BUDGET_BYTES) {
  warnings.push(
    `dist/ui/dashboard.html is ${dashboardBytes} bytes (${(dashboardBytes / MIB).toFixed(2)} MiB), ` +
      `over the ${(PERF_BUDGET_BYTES / MIB).toFixed(2)} MiB performance budget by ` +
      `${dashboardBytes - PERF_BUDGET_BYTES} bytes. This is a soft target — run ` +
      `\`npm --prefix ui run analyze\` to see what grew.`,
  );
}

// Hard platform limit: Antigravity refuses `ui://` resources above 10 MiB.
if (dashboardBytes > PLATFORM_HARD_LIMIT_BYTES) {
  problems.push(
    `dist/ui/dashboard.html is ${dashboardBytes} bytes, above the ` +
      `${(PLATFORM_HARD_LIMIT_BYTES / MIB).toFixed(1)} MiB (${PLATFORM_HARD_LIMIT_BYTES}-byte) ` +
      `Antigravity ui:// resource limit`,
  );
}

if (process.argv.includes("--analyze")) {
  analyzeDashboardBundle();
}

if (warnings.length) {
  for (const warning of warnings) console.warn(`VALIDATION WARNING: ${warning}`);
}

if (problems.length) {
  for (const problem of problems) console.error(`VALIDATION ERROR: ${problem}`);
  process.exitCode = 1;
} else {
  console.log("Dashboard bundle has no external scripts/styles.");
  if (dashboardBytes > PERF_BUDGET_BYTES) {
    console.log(
      `dashboard.html is ${dashboardBytes - PERF_BUDGET_BYTES} bytes over the ` +
        `${(PERF_BUDGET_BYTES / MIB).toFixed(0)} MiB performance budget ` +
        `but ${PLATFORM_HARD_LIMIT_BYTES - dashboardBytes} bytes under the 10 MiB platform limit.`,
    );
  } else {
    console.log(
      `dashboard.html is ${PERF_BUDGET_BYTES - dashboardBytes} bytes under the ` +
        `${(PERF_BUDGET_BYTES / MIB).toFixed(0)} MiB performance budget ` +
        `(${PLATFORM_HARD_LIMIT_BYTES - dashboardBytes} bytes under the 10 MiB platform limit).`,
    );
  }
}
