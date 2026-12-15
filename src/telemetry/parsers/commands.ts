import * as fs from "node:fs";
import { pyString } from "../../shared/utils";
import { firstTruthy, isDict, itemStatus, oneLine, toStr } from "./helpers";

const SHELL_WRAPPER_RE = /^(?:\/usr)?\/bin\/(?:zsh|bash|sh)\s+-l?c\s+([\s\S]*)$/;
const VERIFY_COMMAND_RE =
  /\b(?:pytest|unittest|vitest|jest|mocha|tsc|typecheck|eslint|ruff|flake8|mypy|pyright|pylint|biome|oxlint|lint|build|check|verify|ctest|rspec|phpunit|test)\b|\b(?:cargo|go|npm|pnpm|yarn|bun|make|mvn|gradle|dotnet|mix)\s+(?:run\s+)?(?:test|check|vet|clippy|build|lint|typecheck)\b/i;

const SHELL_TOOL_NAMES = new Set(["bash", "shell", "pwsh", "run_command", "execute_command"]);
const COMMAND_SCAN_TAIL_BYTES = 2 * 1024 * 1024;

export interface ExecutedCommandRecord {
  command: string;
  exit_code: number | null;
  ok: boolean;
  output_tail?: string;
}

/** Display shell commands without Codex's `/bin/zsh -lc` wrapper. */
export function unwrapCommand(command: unknown): string {
  const text = pyString(command).trim();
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
  let text = "";
  if (typeof raw === "string") {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .map((entry) => (isDict(entry) && typeof entry.text === "string" ? entry.text : pyString(entry)))
      .join("\n");
  } else if (raw !== null && raw !== undefined) {
    text = pyString(raw);
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\[exit code:\s*\d+\]$/i.test(line));
  if (lines.length === 0) return undefined;
  const tail = lines.slice(-2).join(" | ");
  const clipped = oneLine(tail, limit);
  return clipped || undefined;
}

function parseExitCodeFromText(raw: unknown): number | null {
  const text = typeof raw === "string" ? raw : pyString(raw);
  const bracket = /\[exit code:\s*(\d+)\]/i.exec(text);
  if (bracket) return Number.parseInt(bracket[1], 10);
  const plain = /\bexit(?:\s+code|\s+status)[:=\s]+(\d+)\b/i.exec(text);
  if (plain) return Number.parseInt(plain[1], 10);
  return null;
}

/**
 * Extract the last completed shell commands from an executor's JSONL stdout.
 * Project-agnostic: records whatever commands the worker itself ran plus their
 * objective exit code and a bounded output tail so the worker never needs to
 * narrate test logs in LLM prose.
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
  const records: ExecutedCommandRecord[] = [];

  const pushRecord = (
    rawCmd: unknown,
    exitCode: number | null,
    ok: boolean,
    outputRaw: unknown,
  ): void => {
    const command = oneLine(unwrapCommand(rawCmd), 180);
    if (!command) return;
    const outputTail = commandOutputTail(outputRaw, 160);
    const entry: ExecutedCommandRecord = { command, exit_code: exitCode, ok };
    if (outputTail) {
      entry.output_tail = outputTail;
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
      const cmd = isDict(event.input) ? event.input.command : "";
      if (callId && typeof cmd === "string" && cmd.trim()) {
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
        const cmd = isDict(block.input) ? block.input.command : "";
        if (id && typeof cmd === "string" && cmd.trim()) {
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
