// Adjacent AGY session metadata readers (`annotations/<id>.pbtxt`, `brain/<id>` dirs).

import * as fs from "node:fs";
import * as path from "node:path";
import { TITLE_RE } from "./types";
import { isDir, statSignature, unescapePbtxt } from "./helpers";

export function annotationTitle(
  antigravityDir: string,
  conversationId: string,
): string {
  const target = path.join(antigravityDir, "annotations", `${conversationId}.pbtxt`);
  let content: string;
  try {
    content = fs.readFileSync(target, "utf8");
  } catch {
    return "";
  }
  const match = TITLE_RE.exec(content);
  return match ? unescapePbtxt(match[1]).trim() : "";
}

export function brainConversationDirs(antigravityDir: string): Array<{
  id: string;
  dir: string;
  transcript: string;
  mtimeMs: number;
}> {
  const brain = path.join(antigravityDir, "brain");
  if (!isDir(brain)) return [];
  let conversationIds: string[];
  try {
    conversationIds = fs.readdirSync(brain);
  } catch {
    return [];
  }
  const entries: Array<{ id: string; dir: string; transcript: string; mtimeMs: number }> = [];
  for (const conversationId of conversationIds) {
    const dir = path.join(brain, conversationId);
    if (!isDir(dir)) continue;
    const transcript = path.join(dir, ".system_generated", "logs", "transcript.jsonl");
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(dir).mtimeMs;
    } catch {
      continue;
    }
    const transcriptSig = statSignature(transcript);
    if (transcriptSig) {
      // `statSignature` only exposes nanosecond mtime; reconstruct ms.
      mtimeMs = Math.max(mtimeMs, Number(transcriptSig.mtimeNs / 1_000_000n));
    }
    entries.push({ id: conversationId, dir, transcript, mtimeMs });
  }
  return entries.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

