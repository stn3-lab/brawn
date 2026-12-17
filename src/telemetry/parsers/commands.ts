import * as fs from "node:fs";
import {
  firstTruthy,
  formatValue,
  isBracketExitCodeLine,
  isDict,
  itemStatus,
  oneLine,
  parseExitCodeFromText,
  toStr,
} from "./helpers";

const SHELL_WRAPPER_RE = /^(?:\/usr)?\/bin\/(?:zsh|bash|sh)\s+-l?c\s+([\s\S]*)$/;
const VERIFY_COMMAND_RE =
  /\b(?:pytest|unittest|vitest|jest|mocha|tsc|typecheck|eslint|ruff|flake8|mypy|pyright|pylint|biome|oxlint|lint|build|check|verify|ctest|rspec|phpunit|test)\b|\b(?:cargo|go|npm|pnpm|yarn|bun|make|mvn|gradle|dotnet|mix)\s+(?:run\s+)?(?:test|check|vet|clippy|build|lint|typecheck)\b/i;

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "pwsh",
  "run_command",
  "runcommand",
  "run_shell_command",
  "execute_command",
]);
const COMMAND_PARAM_KEYS = ["CommandLine", "commandLine", "command_line", "command", "cmd", "script"] as const;
const COMMAND_SCAN_TAIL_BYTES = 2 * 1024 * 1024;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const AGY_BOILERPLATE_LINE_RE = /^(?:Command exited with code \d+\.?|Command output:?)$/i;
const PASS_TESTS_COUNT_RE = /\bTests?[:\s]+(\d+)\s+passed\b/i;
const PASS_COUNT_RE = /\b(\d+)\s+(?:tests?\s+)?passed\b/i;
const PASSING_COUNT_RE = /\b(\d+)\s+passing\b/i;
const NODE_TEST_PASS_RE = /^#\s+pass\s+(\d+)\b/i;
const GO_TEST_OK_LINE_RE = /^ok\s+\S+(?:\s+[\d.]+s|\s+\(cached\))?$/;

export interface ExecutedCommandRecord {
  command: string;
  exit_code: number | null;
  ok: boolean;
  summary?: string;
  output_tail?: string;
}

function extractCommandString(input: unknown): string {
  if (!isDict(input)) return "";
  for (const key of COMMAND_PARAM_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return "";
}

function normalizeOutputLines(raw: unknown): string[] {
  let text = "";
  if (typeof raw === "string") {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .map((entry) => (isDict(entry) && typeof entry.text === "string" ? entry.text : formatValue(entry)))
      .join("\n");
  } else if (raw !== null && raw !== undefined) {
    text = formatValue(raw);
  }
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !isBracketExitCodeLine(line) && !AGY_BOILERPLATE_LINE_RE.test(line));
}

function extractPassSummary(raw: unknown): string | undefined {
  const lines = normalizeOutputLines(raw);
  if (lines.length === 0) return undefined;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = PASS_TESTS_COUNT_RE.exec(lines[i]);
    if (match && Number.parseInt(match[1], 10) > 0) {
      return `${match[1]} passed`;
    }
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const match = PASS_COUNT_RE.exec(line) ?? PASSING_COUNT_RE.exec(line) ?? NODE_TEST_PASS_RE.exec(line);
    if (match && Number.parseInt(match[1], 10) > 0) {
      return `${match[1]} passed`;
    }
  }
  const goOkLines = lines.filter((line) => GO_TEST_OK_LINE_RE.test(line));
  if (goOkLines.length === 1) {
    return oneLine(goOkLines[0], 60) || undefined;
  }
  if (goOkLines.length > 1) {
    return `${goOkLines.length} packages ok`;
  }
  return undefined;
}

/** Display shell commands without Codex's `/bin/zsh -lc` wrapper. */
export function unwrapCommand(command: unknown): string {
  const text = formatValue(command).trim();
  const match = SHELL_WRAPPER_RE.exec(text);
  if (!match) {
    return text;
  }
  let payload = (match[1] ?? "").trim();
  if (payload.length >= 2 && payload[0] === payload[payload.length - 1] && ["'", '"'].includes(payload[0])) {
    payload = payload.slice(1, -1);
  }
  return payload.trim();
}

function readBoundedTailUtf8(filePath: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return "";
    fd = fs.openSync(filePath, "r");
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, start);
    let text = buffer.subarray(0, read).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function commandOutputTail(raw: unknown, limit = 160): string | undefined {
  const lines = normalizeOutputLines(raw);
  if (lines.length === 0) return undefined;
  const tail = lines.slice(-2).join(" | ");
  const clipped = oneLine(tail, limit);
  return clipped || undefined;
}

/**
 * Extract the last completed shell commands from an executor's JSONL stdout.
 * Project-agnostic: records whatever commands the worker itself ran plus their
 * objective exit code. Passing commands (`exit_code === 0`) stay silent (with
 * an optional 1-line compact pass summary); bounded `output_tail` is kept only
 * on failure (`exit_code !== 0`).
 */
export function extractExecutedCommands(
  stdoutPath: string,
  maxCommands = 6,
): ExecutedCommandRecord[] {
  if (!stdoutPath || maxCommands <= 0) return [];
  const raw = readBoundedTailUtf8(stdoutPath, COMMAND_SCAN_TAIL_BYTES);
  if (!raw) return [];

  const pendingDsh = new Map<string, string>();
  const pendingClaude = new Map<string, string>();
  const pendingAgy = new Map<number, { toolName: string; command: string }>();
  const seenAgyDone = new Set<number>();
  const records: ExecutedCommandRecord[] = [];

  const pushRecord = (
    rawCmd: unknown,
    exitCode: number | null,
    ok: boolean,
    outputRaw: unknown,
  ): void => {
    const command = oneLine(unwrapCommand(rawCmd), 180);
    if (!command) return;
    const entry: ExecutedCommandRecord = { command, exit_code: exitCode, ok };
    const passed = exitCode === 0 || (exitCode === null && ok);
    if (passed) {
      const summary = extractPassSummary(outputRaw);
      if (summary) {
        entry.summary = summary;
      }
    } else {
      const outputTail = commandOutputTail(outputRaw, 160);
      if (outputTail) {
        entry.output_tail = outputTail;
      }
    }
    records.push(entry);
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isDict(event)) continue;

    if (event.event === "step_update" && isDict(event.step_update)) {
      const update = event.step_update;
      const stepType = toStr(update.step_type).trim().toLowerCase();
      if (stepType !== "tool") continue;
      const rawState = toStr(update.state).trim().toUpperCase();
      const stepIndex =
        typeof update.step_index === "number" && Number.isInteger(update.step_index)
          ? update.step_index
          : -1;
      const toolInfo = isDict(update.tool_info) ? update.tool_info : {};
      const pending = stepIndex >= 0 ? pendingAgy.get(stepIndex) : undefined;
      const toolName = toStr(firstTruthy(update.tool_name, toolInfo.name, pending?.toolName, ""))
        .trim()
        .toLowerCase();
      const params = firstTruthy(toolInfo.parameters, update.parameters, toolInfo.input, update.input);
      const cmd = extractCommandString(params) || pending?.command || "";

      const isTerminal =
        rawState === "DONE" || rawState === "COMPLETED" || rawState === "FAILED" || rawState === "ERROR";
      if (!isTerminal) {
        if (stepIndex >= 0 && (SHELL_TOOL_NAMES.has(toolName) || (!toolName && cmd))) {
          pendingAgy.set(stepIndex, { toolName, command: cmd });
        }
        continue;
      }

      if (stepIndex >= 0) {
        if (seenAgyDone.has(stepIndex)) continue;
        seenAgyDone.add(stepIndex);
        pendingAgy.delete(stepIndex);
      }
      if (!SHELL_TOOL_NAMES.has(toolName) || !cmd) continue;

      const rawOutputField = firstTruthy(toolInfo.output, update.output, toolInfo.result, update.result);
      const outputText = isDict(rawOutputField)
        ? firstTruthy(
            rawOutputField.output,
            rawOutputField.stdout,
            rawOutputField.stderr,
            rawOutputField.text,
            rawOutputField,
          )
        : firstTruthy(rawOutputField, toolInfo.error, update.error, "");
      const explicitCode =
        typeof toolInfo.exit_code === "number"
          ? toolInfo.exit_code
          : typeof toolInfo.exitCode === "number"
            ? toolInfo.exitCode
            : typeof update.exit_code === "number"
              ? update.exit_code
              : typeof update.exitCode === "number"
                ? update.exitCode
                : isDict(rawOutputField) && typeof rawOutputField.exit_code === "number"
                  ? rawOutputField.exit_code
                  : isDict(rawOutputField) && typeof rawOutputField.exitCode === "number"
                    ? rawOutputField.exitCode
                    : parseExitCodeFromText(outputText);
      const failed =
        rawState === "FAILED" ||
        rawState === "ERROR" ||
        Boolean(update.error) ||
        Boolean(toolInfo.error) ||
        (explicitCode !== null && explicitCode !== 0);
      const exitCode = explicitCode !== null ? explicitCode : failed ? 1 : 0;
      pushRecord(cmd, exitCode, !failed && exitCode === 0, outputText);
      continue;
    }

    const eventType = event.type;

    if (eventType === "item.completed" && isDict(event.item)) {
      const item = event.item;
      if (item.type === "command_execution") {
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
        const ok =
          exitCode !== null
            ? exitCode === 0
            : itemStatus("item.completed", item) !== "failed";
        pushRecord(
          item.command,
          exitCode,
          ok,
          firstTruthy(item.aggregated_output, item.output, ""),
        );
      }
      continue;
    }

    if (eventType === "tool_call") {
      const toolName = toStr(firstTruthy(event.tool, event.name, "")).trim().toLowerCase();
      if (!SHELL_TOOL_NAMES.has(toolName)) continue;
      const callId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const cmd = extractCommandString(event.input);
      if (callId && cmd) {
        pendingDsh.set(callId, cmd);
      }
      continue;
    }

    if (eventType === "tool_result") {
      const callId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const cmd = callId ? pendingDsh.get(callId) : undefined;
      if (!cmd) continue;
      pendingDsh.delete(callId);
      const resultRaw = firstTruthy(event.result, event.text, event.output, "");
      const resultStatus = toStr(event.status).trim().toLowerCase();
      const explicitCode =
        typeof event.exitCode === "number"
          ? event.exitCode
          : typeof event.exit_code === "number"
            ? event.exit_code
            : parseExitCodeFromText(resultRaw);
      const failed =
        (resultStatus !== "" && !["completed", "success", "ok"].includes(resultStatus)) ||
        Boolean(event.isError) ||
        Boolean(event.is_error) ||
        Boolean(event.error) ||
        (explicitCode !== null && explicitCode !== 0);
      const exitCode = explicitCode !== null ? explicitCode : failed ? 1 : 0;
      pushRecord(cmd, exitCode, !failed && exitCode === 0, resultRaw);
      continue;
    }

    if (eventType === "assistant") {
      const content = isDict(event.message) ? event.message.content : event.content;
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (!isDict(block) || block.type !== "tool_use") continue;
        const name = toStr(block.name).trim().toLowerCase();
        if (!SHELL_TOOL_NAMES.has(name)) continue;
        const id = toStr(block.id);
        const cmd = extractCommandString(block.input);
        if (id && cmd) {
          pendingClaude.set(id, cmd);
        }
      }
      continue;
    }

    if (eventType === "user") {
      const content = isDict(event.message) ? event.message.content : event.content;
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (!isDict(block) || block.type !== "tool_result") continue;
        const toolUseId = toStr(block.tool_use_id);
        const cmd = toolUseId ? pendingClaude.get(toolUseId) : undefined;
        if (!cmd) continue;
        pendingClaude.delete(toolUseId);
        const isErr = Boolean(block.is_error);
        const parsedCode = parseExitCodeFromText(block.content);
        const exitCode = parsedCode !== null ? parsedCode : isErr ? 1 : 0;
        pushRecord(cmd, exitCode, !isErr && exitCode === 0, block.content);
      }
    }
  }

  if (records.length <= maxCommands) {
    return records;
  }
  // Keep verification commands (tests, builds, typechecks, lint) in the top N
  // even when followed by trailing git/inspection shell calls, preserving
  // chronological order.
  const verifyIndices: number[] = [];
  const otherIndices: number[] = [];
  records.forEach((record, index) => {
    if (VERIFY_COMMAND_RE.test(record.command)) {
      verifyIndices.push(index);
    } else {
      otherIndices.push(index);
    }
  });
  const selectedVerify = verifyIndices.slice(-maxCommands);
  const remaining = maxCommands - selectedVerify.length;
  const selectedOther = remaining > 0 ? otherIndices.slice(-remaining) : [];
  const selected = [...selectedVerify, ...selectedOther].sort((a, b) => a - b);
  return selected.map((index) => records[index]);
}
