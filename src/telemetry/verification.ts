// Diff-scope measurement, verification facts, and cross-engine review linkage.

import { ACTIVE_TASK_STATUSES, CORE_FAILED_STATUSES, normalizedStatusText } from "../jobs/status";
import { VERIFY_COMMAND_RE, type ExecutedCommandRecord } from "./parsers/commands";
import { isDict, readBounded } from "./parsers/helpers";

type Dict = Record<string, any>;

export const SUMMARY_SCAN_BYTES = 256 * 1024;

const BLOCKING_REVIEW_RE =
  /(?:changes?\s+requested|request(?:ing)?\s+changes|blocking|rejected|cannot\s+approve|not\s+approved|不通过|需修改|无法通过|拒绝)/i;
const NO_BLOCKING_RE = /\bno\s+(?:blocking|critical|major)\s+issues?\b|\bno\s+issues?\s+found\b/i;

export type ModelFamily =
  | "deepseek"
  | "gemini"
  | "claude"
  | "openai"
  | "minimax"
  | "unknown";

const GENERIC_MODEL_LABELS = new Set(["", "default", "auto"]);
const GEMINI_SHORT_ALIAS_RE = /(?:^|[\s/._-])(?:carbon|helium|neon)(?:$|[\s/._-])/;
const OPENAI_MODEL_RE =
  /(?:openai|gpt[-_\s.]?\d|gpt-|codex|chatgpt)|(?:^|[\s/:_-])o[134](?:$|[\s._-])/;

/** Infer the canonical model family from a model identifier with executor fallback. */
export function inferModelFamily(model: unknown, executor?: unknown): ModelFamily {
  const normalizedModel =
    typeof model === "string" ? model.trim().toLowerCase() : "";

  if (!GENERIC_MODEL_LABELS.has(normalizedModel)) {
    if (normalizedModel.includes("deepseek")) return "deepseek";
    if (normalizedModel.includes("minimax")) return "minimax";
    if (/(?:claude|anthropic|sonnet|opus|haiku)/.test(normalizedModel)) return "claude";
    if (
      /(?:gemini|hydrogen|flash[-_\s]?lite)/.test(normalizedModel) ||
      GEMINI_SHORT_ALIAS_RE.test(normalizedModel)
    ) {
      return "gemini";
    }
    if (OPENAI_MODEL_RE.test(normalizedModel)) return "openai";
    return "unknown";
  }

  const normalizedExecutor =
    typeof executor === "string" ? executor.trim().toLowerCase() : "";
  switch (normalizedExecutor) {
    case "dsh":
      return "deepseek";
    case "claude":
      return "claude";
    case "codex":
      return "openai";
    case "agy":
      return "gemini";
    default:
      return "unknown";
  }
}

function normalizedMetaModel(meta: Dict): string | null {
  const raw =
    (typeof meta.resolved_model === "string" && meta.resolved_model.trim()) ||
    (typeof meta.model === "string" && meta.model.trim()) ||
    "";
  return raw || null;
}

export function notRequiredReview(): Dict {
  return {
    status: "not_required",
    cross_reviewed: false,
    cross_model_reviewed: false,
    reviewer_job_id: null,
    reviewer_executor: null,
    reviewer_model: null,
    summary: null,
  };
}

/** Flatten a multi-line summary into one bounded display line. */
function oneLine(value: string, limit = 160): string {
  const text = value.split(/\s+/).filter(Boolean).join(" ");
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, Math.max(0, limit - 3))}...`;
}

function normalizeChangedPath(line: string): string {
  let text = line.replace(/\s+$/, "").replace(/^"+|"+$/g, "");
  if (
    text.length >= 3 &&
    " MADRCU?!".includes(text[0]) &&
    " MADRCU?!".includes(text[1]) &&
    text[2] === " "
  ) {
    text = text.slice(3);
  }
  text = text.trim().replace(/^"+|"+$/g, "");
  const arrow = text.indexOf(" -> ");
  if (arrow >= 0) {
    text = text.slice(arrow + 4).trim();
  }
  return text;
}

function diffScopePaths(changedFiles: string[]): string[] {
  const paths: string[] = [];
  for (const line of changedFiles) {
    if (typeof line !== "string" || !line.trim()) {
      continue;
    }
    const changedPath = normalizeChangedPath(line);
    if (changedPath && !paths.includes(changedPath)) {
      paths.push(changedPath);
    }
  }
  return paths;
}

const TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__)\//i;
const TEST_FILE_RE =
  /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[^/]+|test_[^/]+\.py|[^/]+_test\.(?:go|py))$/i;

/** True when a repo-relative path refers to a test file or test directory. */
export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^"+|"+$/g, "")
    .replace(/^(?:a|b)\//, "")
    .replace(/^\.\//, "");
  return Boolean(normalized) && (TEST_DIR_RE.test(normalized) || TEST_FILE_RE.test(normalized));
}

function normalizeRelativePath(value: string): string {
  let cleaned = value.trim().replace(/\\/g, "/");
  while (cleaned.startsWith("./")) {
    cleaned = cleaned.slice(2);
  }
  return cleaned.replace(/^\/+/, "");
}

function globPatternToRegExp(pattern: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("/**", i) && i + 3 === pattern.length) {
      regex += "(?:/.*)?";
      i += 3;
      continue;
    }
    if (pattern.startsWith("**/", i)) {
      regex += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (pattern.startsWith("**", i)) {
      regex += ".*";
      i += 2;
      continue;
    }
    const ch = pattern[i];
    if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    i += 1;
  }
  regex += "$";
  return new RegExp(regex);
}

/**
 * Match a repo-relative file path against an `allowed_paths` entry.
 * Supports plain directory/file prefixes as well as glob wildcards (`*`, `**`, `?`),
 * including trailing `/**` and `/*`.
 */
export function matchesAllowedPath(filePath: string, pattern: string): boolean {
  const cleaned = normalizeRelativePath(pattern).replace(/\/+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "**") {
    return true;
  }
  const normalizedPath = normalizeRelativePath(filePath);
  if (!normalizedPath) {
    return false;
  }
  if (!/[*?]/.test(cleaned)) {
    return normalizedPath === cleaned || normalizedPath.startsWith(`${cleaned}/`);
  }
  return globPatternToRegExp(cleaned).test(normalizedPath);
}

function matchesPrefix(path: string, prefix: string): boolean {
  return matchesAllowedPath(path, prefix);
}

export interface DiffScope {
  files_changed: number;
  insertions: number;
  deletions: number;
  outside_allowed_paths: string[];
}

export function buildDiffScope(
  changedFiles: string[] | null | undefined,
  filesChanged: number | null | undefined,
  diffStat: string,
  allowedPaths: string[] | null | undefined,
): DiffScope {
  const paths = diffScopePaths(changedFiles ?? []);
  const stat = diffStat || "";
  const statFiles = /(\d+)\s+files?\s+changed/.exec(stat);
  const insertions = /(\d+)\s+insertions?\(\+\)/.exec(stat);
  const deletions = /(\d+)\s+deletions?\(-\)/.exec(stat);

  let fileCount = filesChanged;
  if (fileCount === null || fileCount === undefined || fileCount < 0) {
    fileCount = paths.length;
  }
  if (statFiles) {
    fileCount = Math.max(fileCount, Number.parseInt(statFiles[1], 10));
  }

  const outside: string[] = [];
  const prefixes = (allowedPaths ?? []).filter((p) => typeof p === "string" && p.trim());
  if (prefixes.length > 0) {
    for (const path of paths) {
      if (!prefixes.some((prefix) => matchesPrefix(path, prefix))) {
        outside.push(path);
      }
    }
  }

  return {
    files_changed: fileCount,
    insertions: insertions ? Number.parseInt(insertions[1], 10) : 0,
    deletions: deletions ? Number.parseInt(deletions[1], 10) : 0,
    outside_allowed_paths: outside,
  };
}

export interface VerificationFactsInput {
  diffScope: DiffScope;
  review: Dict | null | undefined;
}

/**
 * Materialize the objective verification facts for one job.
 *
 * This is intentionally NOT a gate: there is no `passed`/`warning`/`failed`
 * verdict, no forced state machine, and no regex guess about whether tests,
 * typecheck, or build "passed" inside an executor's stdout. What remains is
 * evidence a reviewer can read directly:
 *
 * - `diff_scope`: files changed, insertions, deletions, and any paths outside
 *   the caller's `allowed_paths` (informational, never a blocking gate),
 * - `review`: cross-engine review linkage (who reviewed whom, if a reviewer was
 *   dispatched) as optional context.
 *
 * The authoritative outcome lives in `status`, `exit_code`, and `last_message`,
 * and health lives in `telemetry` / `loop_health`.
 */
export function buildVerification(input: VerificationFactsInput): Dict {
  return {
    diff_scope: input.diffScope,
    review: input.review || notRequiredReview(),
  };
}

function peerSummary(meta: Dict): string {
  const rawPath = meta.last_msg_path;
  if (typeof rawPath !== "string" || !rawPath) {
    return "";
  }
  return readBounded(rawPath, SUMMARY_SCAN_BYTES).trim();
}

function reviewIsBlocking(summary: string): boolean {
  if (!summary) {
    return false;
  }
  if (NO_BLOCKING_RE.test(summary)) {
    return false;
  }
  return BLOCKING_REVIEW_RE.test(summary);
}

/** Resolve whether a reviewer job in the same batch approved this job. */
export function computeReview(jobMeta: Dict, peers: Dict[] | null | undefined): Dict {
  const jobId = jobMeta.job_id;
  const batchId = jobMeta.batch_id;
  const peerList = (peers ?? []).filter((peer): peer is Dict => isDict(peer));
  const byId = new Map<string, Dict>();
  for (const peer of peerList) {
    const id = typeof peer.job_id === "string" ? peer.job_id : "";
    if (id) byId.set(id, peer);
  }

  // A reviewer retry chain is one logical reviewer. Dependencies may have been
  // recorded only on an earlier attempt, while the latest attempt owns the
  // verdict, so group attempts by chain root before matching targets.
  const chainRoot = (peer: Dict): string => {
    const startId = typeof peer.job_id === "string" ? peer.job_id : "";
    let current = peer;
    const seen = new Set<string>([startId]);
    while (true) {
      const parentId =
        typeof current.parent_job_id === "string" ? current.parent_job_id : "";
      if (!parentId || seen.has(parentId)) break;
      const parent = byId.get(parentId);
      if (!parent) break;
      seen.add(parentId);
      current = parent;
    }
    const explicit =
      (typeof current.root_job_id === "string" && current.root_job_id) ||
      (typeof peer.root_job_id === "string" && peer.root_job_id) ||
      "";
    return explicit && byId.has(explicit)
      ? explicit
      : typeof current.job_id === "string"
        ? current.job_id
        : "";
  };

  const attemptsByChain = new Map<string, Dict[]>();
  for (const peer of peerList) {
    if (peer.job_id === jobId || peer.role !== "reviewer") continue;
    const chainId = chainRoot(peer);
    if (!chainId) continue;
    const attempts = attemptsByChain.get(chainId) ?? [];
    attempts.push(peer);
    attemptsByChain.set(chainId, attempts);
  }

  const createdAt = (item: Dict): number => {
    const value = Number(item.created_at || 0);
    return Number.isFinite(value) ? value : 0;
  };

  const candidates: Array<{ latest: Dict; dependsOn: Set<string> }> = [];
  for (const attempts of attemptsByChain.values()) {
    const ordered = [...attempts].sort(
      (left, right) => createdAt(left) - createdAt(right),
    );
    const latest = ordered[ordered.length - 1];
    const dependsOn = new Set<string>();
    for (const attempt of ordered) {
      if (Array.isArray(attempt.depends_on)) {
        for (const dep of attempt.depends_on) dependsOn.add(String(dep));
      }
    }
    if (!dependsOn.has(String(jobId))) continue;
    const peerBatch = latest.batch_id;
    if (batchId && peerBatch && peerBatch !== batchId) {
      continue;
    }
    candidates.push({ latest, dependsOn });
  }

  if (candidates.length === 0) {
    return notRequiredReview();
  }

  // Ties keep the earliest candidate: a strict `>` preserves the first maximum.
  let candidate = candidates[0];
  for (const entry of candidates.slice(1)) {
    if (createdAt(entry.latest) > createdAt(candidate.latest)) {
      candidate = entry;
    }
  }
  const reviewer = candidate.latest;
  const reviewerStatus = normalizedStatusText(reviewer.status);
  const summary = peerSummary(reviewer);
  const exitCode = reviewer.exit_code;
  const exitedNonzero = typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode !== 0;

  let status: string;
  if (ACTIVE_TASK_STATUSES.has(reviewerStatus)) {
    status = "pending";
  } else if (reviewerStatus === "completed") {
    status = exitedNonzero || reviewIsBlocking(summary) ? "changes_requested" : "approved";
  } else if (CORE_FAILED_STATUSES.has(reviewerStatus)) {
    status = "changes_requested";
  } else {
    status = "pending";
  }

  const reviewerExecutor = reviewer.executor;
  const reviewerModel = normalizedMetaModel(reviewer);
  const jobModel = normalizedMetaModel(jobMeta);
  const jobFamily = inferModelFamily(jobModel, jobMeta.executor);
  const reviewerFamily = inferModelFamily(reviewerModel, reviewerExecutor);
  const crossModelReviewed =
    jobFamily !== "unknown" &&
    reviewerFamily !== "unknown" &&
    jobFamily !== reviewerFamily;

  return {
    status,
    cross_reviewed: Boolean(
      reviewerExecutor && jobMeta.executor && reviewerExecutor !== jobMeta.executor,
    ),
    cross_model_reviewed: crossModelReviewed,
    reviewer_job_id: reviewer.job_id ?? null,
    reviewer_executor: reviewerExecutor ?? null,
    reviewer_model: reviewerModel,
    summary: oneLine(summary, 300) || null,
  };
}

// ---------------------------------------------------------------------------
// Verification receipt & risk calibration
// ---------------------------------------------------------------------------

export interface VerificationReceipt {
  commands_passed: number;
  commands_failed: number;
  source_files_changed: number;
  test_files_changed: number;
  exported_api_changed: boolean;
  test_assertions_removed: boolean;
  outside_allowed_paths: number;
  risk_level: "low" | "medium" | "high";
  risk_reasons: string[];
}

export interface VerificationReceiptInput {
  commands: ExecutedCommandRecord[];
  changedFiles: string[];
  diffScope: DiffScope;
  diffText?: string | null;
}

const EXPORT_LINE_RE = /^\s*export\s+/;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#)/;
const TEST_ASSERT_LINE_RE =
  /\b(?:assert(?:\.[a-zA-Z_$][\w$]*)?|expect|should)\s*\(|^\s*assert\b|^\s*(?:it|test|describe)\s*(?:\.(?:only|skip|todo|each))?\s*\(|^\s*(?:def\s+test_|func\s+Test[A-Z])/;
const TEST_SKIP_ONLY_RE = /\.(?:skip|only)\s*\(/;
const CORE_SENSITIVE_PATH_RE =
  /(?:^|\/)(?:auth|security|guard|permissions?|policies?|crypto|secrets?|token|oauth|rbac|acl|sandbox|hooks|locks?|mutex|semaphore|concurren\w*|worker|pool|transaction|atomic|ledgers?|webhooks?|payments?|billing)(?:[./_-]|$)|(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.toml|go\.mod|pyproject\.toml|tsconfig(?:\.[^/]+)?\.json|Dockerfile|docker-compose\.ya?ml|Makefile|hooks\.json|manifest\.json|\.env(?:\.[^/]+)?)$|(?:^|\/)(?:\.github\/workflows\/|config\/)|(?:^|\/)[^/]*config[^/]*\.(?:json|ya?ml|toml|ts|js|mjs|cjs)$/i;

const ENV_ASSIGN_PREFIX_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/;
const PROBE_GLUE_SEGMENT_RE = /^(?:cd(?:\s|$)|true(?:\s|$))/;
const READ_ONLY_PROBE_SEGMENT_RE =
  /^(?:(?:\/usr\/bin\/|\/bin\/)?(?:cat|ls|find|grep|egrep|fgrep|rg|head|tail|wc|which|test|stat)(?:\s|$)|command\s+-v(?:\s|$)|\[(?:\s|$)|git(?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|[^\s]+)|-c\s+(?:"[^"]*"|'[^']*'|[^\s]+)|--no-pager|--git-dir=\S+|--work-tree=\S+))*\s+(?:status|log|diff)(?:\s|$))/;

/** Split a shell command string on top-level `&&`, `||`, `;`, `|` operators (outside quotes). */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "|") {
      if (ch === "|" && command[i + 1] === "|") {
        i += 1;
      }
      segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      i += 1;
      segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) {
    segments.push(current.trim());
  }
  return segments;
}

/**
 * True when a shell command consists solely of benign read-only exploration
 * probes (`cat`, `ls`, `find`, `grep`, `rg`, `head`, `tail`, `wc`, `which`,
 * `command -v`, `test`, `[`, `stat`, `git status`, `git log`, `git diff`).
 * Non-zero exits from these probes (e.g. `rg` finding no matches) must not
 * trigger high-risk `command_failed` alarms.
 */
export function isReadOnlyProbeCommand(command: string): boolean {
  const trimmed = String(command ?? "").trim();
  if (!trimmed) return false;
  const segments = splitShellSegments(trimmed);
  if (segments.length === 0) return false;

  let sawProbe = false;
  for (const rawSegment of segments) {
    const seg = rawSegment.replace(ENV_ASSIGN_PREFIX_RE, "").trim();
    if (!seg) continue;
    if (PROBE_GLUE_SEGMENT_RE.test(seg)) {
      continue;
    }
    if (READ_ONLY_PROBE_SEGMENT_RE.test(seg)) {
      sawProbe = true;
      continue;
    }
    return false;
  }
  return sawProbe;
}

function scanDiffHeuristics(diffText: string): {
  exportedApiChanged: boolean;
  exportedApiBreaking: boolean;
  testAssertionsRemoved: boolean;
} {
  if (!diffText) {
    return {
      exportedApiChanged: false,
      exportedApiBreaking: false,
      testAssertionsRemoved: false,
    };
  }
  let exportedApiChanged = false;
  let exportedApiBreaking = false;
  let removedTestAssertions = 0;
  let addedTestAssertions = 0;
  let testFileDeleted = false;
  let testSkipAdded = false;
  let currentFile = "";
  let currentIsTest = false;
  let hasFileHeader = false;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("diff --git ")) {
      hasFileHeader = true;
      const match = /^diff --git (?:"?a\/.+?"?) (?:"?b\/(.+?)"?)$/.exec(rawLine);
      currentFile = match?.[1] ?? "";
      currentIsTest = currentFile ? isTestFilePath(currentFile) : false;
      continue;
    }
    if (rawLine.startsWith("--- ")) {
      const target = rawLine.slice(4).split("\t")[0].trim();
      if (target !== "/dev/null") {
        hasFileHeader = true;
        const prevFile = target.replace(/^"+|"+$/g, "").replace(/^a\//, "");
        if (prevFile) {
          currentFile = prevFile;
          currentIsTest = isTestFilePath(currentFile);
        }
      }
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).split("\t")[0].trim();
      if (target === "/dev/null") {
        if (currentIsTest) {
          testFileDeleted = true;
        }
      } else {
        hasFileHeader = true;
        currentFile = target.replace(/^"+|"+$/g, "").replace(/^b\//, "");
        currentIsTest = currentFile ? isTestFilePath(currentFile) : false;
      }
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      continue;
    }
    const isAdded = rawLine.startsWith("+");
    const isRemoved = rawLine.startsWith("-");
    if (!isAdded && !isRemoved) continue;
    const content = rawLine.slice(1);
    if (!content.trim() || COMMENT_LINE_RE.test(content)) continue;

    if ((!hasFileHeader || !currentIsTest) && EXPORT_LINE_RE.test(content)) {
      exportedApiChanged = true;
      if (isRemoved) {
        exportedApiBreaking = true;
      }
    }
    if (!hasFileHeader || currentIsTest) {
      if (isAdded) {
        if (TEST_SKIP_ONLY_RE.test(content)) {
          testSkipAdded = true;
        } else if (TEST_ASSERT_LINE_RE.test(content)) {
          addedTestAssertions += 1;
        }
      } else if (isRemoved && TEST_ASSERT_LINE_RE.test(content)) {
        removedTestAssertions += 1;
      }
    }
  }
  const testAssertionsRemoved =
    testFileDeleted ||
    testSkipAdded ||
    (removedTestAssertions > 0 && removedTestAssertions > addedTestAssertions);
  return { exportedApiChanged, exportedApiBreaking, testAssertionsRemoved };
}

/** Build a compact, deterministic verification receipt with risk classification. */
export function buildVerificationReceipt(input: VerificationReceiptInput): VerificationReceipt {
  let commandsPassed = 0;
  let lastPassingVerifyIdx = -1;

  const analyzed = input.commands.map((cmd, index) => {
    const passed = cmd.ok && (cmd.exit_code === 0 || cmd.exit_code === null);
    const probe = isReadOnlyProbeCommand(cmd.command);
    const verify = !probe && VERIFY_COMMAND_RE.test(cmd.command);
    if (passed) {
      commandsPassed += 1;
      if (verify) {
        lastPassingVerifyIdx = index;
      }
    }
    return { index, passed, probe };
  });

  // Ignore benign read-only probes on failure, and treat earlier non-probe
  // failures before the last passing verification command as resolved TDD steps.
  let commandsFailed = 0;
  for (const item of analyzed) {
    if (item.passed || item.probe) continue;
    if (lastPassingVerifyIdx >= 0 && item.index < lastPassingVerifyIdx) continue;
    commandsFailed += 1;
  }

  const uniqueFiles: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of input.changedFiles) {
    const cleaned = String(rawPath ?? "").trim().replace(/\\/g, "/");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    uniqueFiles.push(cleaned);
  }

  let sourceFilesChanged = 0;
  let testFilesChanged = 0;
  let sensitiveFileTouched = false;
  for (const filePath of uniqueFiles) {
    if (isTestFilePath(filePath)) {
      testFilesChanged += 1;
    } else {
      sourceFilesChanged += 1;
      if (CORE_SENSITIVE_PATH_RE.test(filePath)) {
        sensitiveFileTouched = true;
      }
    }
  }

  const { exportedApiChanged, exportedApiBreaking, testAssertionsRemoved } = scanDiffHeuristics(
    input.diffText ?? "",
  );
  const outsideAllowedPaths = input.diffScope.outside_allowed_paths.length;

  const highReasons: string[] = [];
  const mediumReasons: string[] = [];
  if (commandsFailed > 0) {
    highReasons.push("command_failed");
  }
  if (outsideAllowedPaths > 0) {
    highReasons.push("outside_allowed_paths");
  }
  if (testAssertionsRemoved) {
    highReasons.push("test_assertions_removed");
  }
  if (exportedApiBreaking && sourceFilesChanged > 1) {
    highReasons.push("exported_api_changed_multi_file");
  }
  if (sensitiveFileTouched) {
    highReasons.push("core_sensitive_file");
  }

  if (exportedApiChanged && !(exportedApiBreaking && sourceFilesChanged > 1)) {
    mediumReasons.push("exported_api_changed");
  }
  if (sourceFilesChanged > 0 && commandsPassed === 0 && commandsFailed === 0) {
    mediumReasons.push("unverified_source_changes");
  }
  if (sourceFilesChanged >= 5 || input.diffScope.insertions + input.diffScope.deletions >= 300) {
    mediumReasons.push("large_diff");
  }

  const riskLevel: "low" | "medium" | "high" =
    highReasons.length > 0 ? "high" : mediumReasons.length > 0 ? "medium" : "low";

  return {
    commands_passed: commandsPassed,
    commands_failed: commandsFailed,
    source_files_changed: sourceFilesChanged,
    test_files_changed: testFilesChanged,
    exported_api_changed: exportedApiChanged,
    test_assertions_removed: testAssertionsRemoved,
    outside_allowed_paths: outsideAllowedPaths,
    risk_level: riskLevel,
    risk_reasons: [...highReasons, ...mediumReasons],
  };
}
