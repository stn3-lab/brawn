// Best-effort terminal outcome from an executor's own JSONL stream.
//
// Shared by the notifier (recovering a job whose owning server died) and by the
// job manager (a pid that is already gone when the manager looks at it). Both
// must answer the same question the same way: did this worker finish, or was it
// killed mid-turn? Saying "interrupted" about a completed job makes the
// orchestrator redo finished work, which is the expensive failure mode.

import * as fs from "node:fs";
import * as path from "node:path";

import { classifyDshEvents } from "../jobs/dsh";

type Dict = Record<string, any>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read the last chunk of a log without slurping a multi-hundred-MB file. */
export function readLogTail(filePath: string, maxBytes = 96 * 1024): string {
  try {
    const stat = fs.statSync(filePath);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(filePath, "r");
    try {
      const buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      return buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

export function lastAssistantText(event: Dict): string | null {
  const message = event.message;
  if (!isDict(message)) return null;
  const content = message.content;
  const blocks = Array.isArray(content) ? content : [];
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (isDict(block) && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      return block.text.trim();
    }
  }
  return null;
}

/**
 * Terminal status from the executor's own stream, or null when the log ends
 * mid-turn (killed, crashed, or simply not flushed yet).
 */
export function inferOutcomeFromLog(
  jobDir: string,
  executor: string | null,
  options: { persistSummary?: boolean } = {},
): { status: "completed" | "failed"; exitCode: number } | null {
  const persistSummary = options.persistSummary !== false;
  const text = readLogTail(path.join(jobDir, "stdout.log"));
  if (!text.trim()) {
    return null;
  }
  const lines = text.split("\n");
  let summary: string | null = null;
  // Only the *last* JSON event may decide. A kill mid-turn leaves a trailing
  // turn.started/item event, which must stay `interrupted` rather than inherit
  // the `turn.completed` of an earlier turn in a multi-turn log.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    let event: Dict;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isDict(event)) break;
    const type = String(event.type ?? "");
    if (executor === "agy") {
      const agyEvent = String(event.event ?? "");
      if (agyEvent === "result" && isDict(event.result)) {
        if (typeof event.result.response === "string" && event.result.response.trim()) {
          summary = event.result.response.trim();
        }
        const status = String(event.result.status ?? "").trim().toUpperCase();
        const failed = Boolean(event.result.error) || (Boolean(status) && status !== "SUCCESS");
        return finish(failed ? { status: "failed", exitCode: 1 } : { status: "completed", exitCode: 0 });
      }
      // Trailing step_update / init means the worker exited before emitting a result.
      break;
    }
    if (executor === "claude") {
      if (type === "result") {
        if (typeof event.result === "string" && event.result.trim()) {
          summary = event.result.trim();
        }
        const failed =
          event.is_error === true || String(event.subtype ?? "").toLowerCase().includes("error");
        return finish(failed ? { status: "failed", exitCode: 1 } : { status: "completed", exitCode: 0 });
      }
      if (type === "assistant" && !summary) {
        summary = lastAssistantText(event);
      }
      continue;
    }
    if (executor === "dsh") {
      // Reuse the same semantic classifier as live finalization so an orphaned
      // job is judged exactly like a job whose owner was still alive.
      const events: Dict[] = [];
      let lastEvent: Dict | null = null;
      for (const tailLine of lines) {
        const trimmed = tailLine.trim();
        if (!trimmed.startsWith("{")) continue;
        let ev: Dict;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!isDict(ev)) continue;
        events.push(ev);
        lastEvent = ev;
      }
      if (!lastEvent) break;
      const lastType = String(lastEvent.type ?? "");
      const terminal =
        lastType === "final" ||
        lastType === "error" ||
        (lastType === "status" && lastEvent.phase === "turn_end");
      // A non-terminal trailing event means the process died mid-turn.
      if (!terminal) break;
      const classified = classifyDshEvents(events);
      if (classified.summary) {
        summary = classified.summary;
      }
      return finish(
        classified.failed
          ? { status: "failed", exitCode: 1 }
          : { status: "completed", exitCode: 0 },
      );
    }
    // codex (and generic JSONL streams that follow its shape)
    if (type === "turn.completed") {
      return finish({ status: "completed", exitCode: 0 });
    }
    if (type === "turn.failed" || type === "error") {
      return finish({ status: "failed", exitCode: 1 });
    }
    if (type === "item.completed" && isDict(event.item)) {
      if (event.item.type === "error") {
        return finish({ status: "failed", exitCode: 1 });
      }
      if (event.item.type === "agent_message" && !summary && typeof event.item.text === "string") {
        summary = event.item.text.trim() || null;
      }
    }
    // A non-terminal trailing event means the process died mid-turn.
    break;
  }
  return null;

  function finish(outcome: { status: "completed" | "failed"; exitCode: number }) {
    if (summary && persistSummary) {
      // finalize normally writes this; recovering it keeps the wake-up message
      // useful when the owning server died before it could.
      const target = path.join(jobDir, "last_message.md");
      try {
        if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
          fs.writeFileSync(target, summary, "utf8");
        }
      } catch {
        // Summary is a nicety; never fail the reconciliation over it.
      }
    }
    return outcome;
  }
}

/** Seconds since stdout.log last changed, or null when there is no log. */
export function logQuietSec(jobDir: string, nowSec: number): number | null {
  try {
    return nowSec - fs.statSync(path.join(jobDir, "stdout.log")).mtimeMs / 1000;
  } catch {
    return null;
  }
}
