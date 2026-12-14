// MCP tool, skill and workspace memory/rule context discovery collaborator.

import * as fs from "node:fs";
import * as path from "node:path";
import { Dict, MAX_FILES } from "./types";
import {
  argValue,
  estimateTokens,
  expandUser,
  isDir,
  isFile,
  isRecord,
  normPath,
  pyJsonDumps,
  pyStripChars,
  sameSignature,
  sortedEntries,
  statSignature,
  text,
} from "./helpers";
import { ContextMonitorState } from "./state";

export function loadedReferences(activeSteps: Dict[]): [Set<string>, Set<string>] {
  const names = new Set<string>();
  const paths = new Set<string>();
  for (const step of activeSteps) {
    for (const call of step.tool_calls) {
      const toolName = call.name.toLowerCase();
      const args = call.args;
      if (["call_mcp_tool", "mcp_tool", "invoke_mcp_tool"].includes(toolName)) {
        const name = argValue(args, "ToolName", "tool_name", "tool", "name");
        if (name) {
          names.add(name.toLowerCase());
        }
      }
      if (["read_file", "read", "view_file", "open_file", "read_text_file"].includes(toolName)) {
        const target = argValue(args, "Path", "path", "TargetFile", "file_path");
        if (target) {
          paths.add(normPath(target));
        }
      }
    }
  }
  return [names, paths];
}

export function frontmatter(content: string): Record<string, string> {
  if (!content.startsWith("---")) {
    return {};
  }
  const end = content.indexOf("\n---", 3);
  if (end === -1) {
    return {};
  }
  const block = content.slice(3, end);
  const meta: Record<string, string> = {};
  let key: string | null = null;
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (!line.trim()) {
      continue;
    }
    if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
      const [name, ...rest] = line.split(":");
      key = name.trim();
      meta[key] = pyStripChars(
        pyStripChars(rest.join(":").trim(), '"'),
        "'",
      );
    } else if (key && (line.startsWith(" ") || line.startsWith("\t"))) {
      const continuation = line.trim();
      if (continuation) {
        meta[key] = `${meta[key] ?? ""} ${continuation}`.trim();
      }
    }
  }
  return meta;
}

/**
 * Discovers MCP schemas, plugin/builtin skills and workspace memory files.
 * Catalog and file-token caches live in shared state.
 */
export class ResourcesMonitor {
  constructor(readonly state: ContextMonitorState) {}

  scanMcp(): Dict[] {
    const root = path.join(this.state.antigravityDir, "mcp");
    const rootSignature = isDir(root) ? statSignature(root) : null;
    const signature = `${root}|${rootSignature?.mtimeNs ?? 0n}`;
    if (this.state._mcp.signature === signature) {
      return this.state._mcp.data;
    }
    const servers: Dict[] = [];
    if (isDir(root)) {
      for (const serverName of sortedEntries(root, (entry) => isDir(path.join(root, entry)))) {
        const serverDir = path.join(root, serverName);
        const tools: Dict[] = [];
        const schemaNames = sortedEntries(
          serverDir,
          (entry) => entry.endsWith(".json") && isFile(path.join(serverDir, entry)),
        );
        for (const schemaName of schemaNames) {
          const schemaPath = path.join(serverDir, schemaName);
          let data: unknown;
          try {
            data = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
          } catch {
            continue;
          }
          if (!isRecord(data)) {
            continue;
          }
          const name = text(data.name) || path.basename(schemaName, path.extname(schemaName));
          const tokens = Math.max(25, estimateTokens(pyJsonDumps(data))) + 12;
          tools.push({ name, tokens, path: schemaPath });
        }
        if (tools.length > 0) {
          servers.push({ server: serverName, tools });
        }
      }
    }
    servers.sort((left, right) => {
      if (left.tools.length !== right.tools.length) {
        return right.tools.length - left.tools.length;
      }
      return left.server < right.server ? -1 : left.server > right.server ? 1 : 0;
    });
    this.state._mcp = { signature, data: servers };
    return servers;
  }

  mcpContext(servers: Dict[], activeSteps: Dict[]): Dict {
    const [loadedNames, loadedPaths] = loadedReferences(activeSteps);
    const detailServers: Dict[] = [];
    let loadedTotal = 0;
    let deferredTotal = 0;
    let loadedCount = 0;
    let deferredCount = 0;
    let totalCount = 0;
    for (const server of servers) {
      const toolsDetail: Dict[] = [];
      let serverLoaded = 0;
      let serverLoadedTokens = 0;
      let serverDeferredTokens = 0;
      for (const tool of server.tools) {
        totalCount += 1;
        const name = tool.name;
        const schemaPath = normPath(tool.path);
        const loaded =
          loadedNames.has(name.toLowerCase()) ||
          loadedPaths.has(schemaPath) ||
          [...loadedPaths].some((loadedPath) =>
            loadedPath.replace(/\\/g, "/").endsWith(`/${server.server}/${name}.json`),
          );
        const tokens = tool.tokens;
        if (loaded) {
          serverLoaded += 1;
          serverLoadedTokens += tokens;
          loadedCount += 1;
          loadedTotal += tokens;
        } else {
          serverDeferredTokens += tokens;
          deferredCount += 1;
          deferredTotal += tokens;
        }
        toolsDetail.push({ name, loaded, tokens });
      }
      detailServers.push({
        server: server.server,
        total_tools: server.tools.length,
        loaded_tools: serverLoaded,
        loaded_tokens: serverLoadedTokens,
        deferred_tokens: serverDeferredTokens,
        tools: toolsDetail.slice(0, 80),
      });
    }
    return {
      total_count: totalCount,
      loaded_count: loadedCount,
      deferred_count: deferredCount,
      loaded_tokens: loadedTotal,
      deferred_tokens: deferredTotal,
      servers: detailServers,
    };
  }

  skillPaths(): Array<[string, string]> {
    const entries: Array<[string, string]> = [];
    const builtin = path.join(this.state.antigravityDir, "builtin", "skills");
    if (isDir(builtin)) {
      for (const name of sortedEntries(builtin, (entry) => isDir(path.join(builtin, entry)))) {
        const candidate = path.join(builtin, name, "SKILL.md");
        if (isFile(candidate)) {
          entries.push([candidate, "builtin"]);
        }
      }
    }
    if (isDir(this.state.pluginsDir)) {
      for (const pluginName of sortedEntries(this.state.pluginsDir, (entry) =>
        isDir(path.join(this.state.pluginsDir, entry)),
      )) {
        const skillsDir = path.join(this.state.pluginsDir, pluginName, "skills");
        if (!isDir(skillsDir)) {
          continue;
        }
        for (const skillName of sortedEntries(skillsDir, (entry) =>
          isDir(path.join(skillsDir, entry)),
        )) {
          const candidate = path.join(skillsDir, skillName, "SKILL.md");
          if (isFile(candidate)) {
            entries.push([candidate, "plugin"]);
          }
        }
      }
    }
    return entries;
  }

  scanSkills(): Dict[] {
    const entries = this.skillPaths();
    const signature = entries
      .map(([target, source]) => {
        const stat = statSignature(target);
        return `${target}\u0000${source}\u0000${stat?.mtimeNs ?? -1n}\u0000${stat?.size ?? -1}`;
      })
      .join("\u0001");
    if (this.state._skills.signature === signature) {
      return this.state._skills.data;
    }

    const skills: Dict[] = [];
    for (const [target, source] of entries) {
      let content: string;
      try {
        content = fs.readFileSync(target, "utf8");
      } catch {
        continue;
      }
      const meta = frontmatter(content);
      const name = meta.name || path.basename(path.dirname(target));
      const description = meta.description || "";
      skills.push({
        name,
        description,
        source,
        path: normPath(target),
        tokens: Math.max(1, estimateTokens(content)),
      });
    }
    this.state._skills = { signature, data: skills };
    return skills;
  }

  skillsContext(skills: Dict[], activeSteps: Dict[]): Dict {
    const [, loadedPaths] = loadedReferences(activeSteps);
    const items: Dict[] = [];
    let indexTokens = 0;
    let loadedTokens = 0;
    let deferredTokens = 0;
    let loadedCount = 0;
    for (const skill of skills) {
      const catalog = `- ${skill.name}: ${skill.description}`.trim();
      indexTokens += estimateTokens(catalog);
      const loaded = loadedPaths.has(skill.path);
      if (loaded) {
        loadedCount += 1;
        loadedTokens += skill.tokens;
      } else {
        deferredTokens += skill.tokens;
      }
      items.push({
        name: skill.name,
        source: skill.source,
        loaded,
        tokens: skill.tokens,
        path: skill.path,
      });
    }
    return {
      total_count: skills.length,
      loaded_count: loadedCount,
      index_tokens: indexTokens,
      loaded_tokens: loadedTokens,
      deferred_tokens: deferredTokens,
      items: items.slice(0, 300),
    };
  }

  cachedFileTokens(target: string): number {
    const signature = statSignature(target);
    if (!signature) {
      return 0;
    }
    const cached = this.state._fileTokenCache.get(target);
    if (cached && sameSignature(cached, signature)) {
      return cached.tokens;
    }
    let content: string;
    try {
      content = fs.readFileSync(target, "utf8");
    } catch {
      return 0;
    }
    const tokens = Math.max(1, estimateTokens(content));
    this.state._fileTokenCache.set(target, { ...signature, tokens });
    return tokens;
  }

  memoryFiles(projectRoot: string | null): Dict[] {
    const entries: Array<[string, string]> = [];
    const seen = new Set<string>();
    const add = (target: string, kind: string): void => {
      const key = normPath(target);
      if (!key || seen.has(key)) {
        return;
      }
      seen.add(key);
      entries.push([target, kind]);
    };

    if (isDir(this.state.pluginsDir)) {
      for (const pluginName of sortedEntries(this.state.pluginsDir, (entry) =>
        isDir(path.join(this.state.pluginsDir, entry)),
      )) {
        const rulesDir = path.join(this.state.pluginsDir, pluginName, "rules");
        if (!isDir(rulesDir)) {
          continue;
        }
        for (const name of sortedEntries(rulesDir, (entry) => {
          const target = path.join(rulesDir, entry);
          return isFile(target) && [".md", ".mdc"].includes(path.extname(target).toLowerCase());
        })) {
          add(path.join(rulesDir, name), "rule");
        }
      }
    }

    if (projectRoot) {
      const root = expandUser(projectRoot);
      for (const name of ["AGENTS.md", "CLAUDE.md"]) {
        const candidate = path.join(root, name);
        if (isFile(candidate)) {
          add(candidate, "workspace");
        }
      }
      const rulesDir = path.join(root, ".gemini", "rules");
      if (isDir(rulesDir)) {
        for (const name of sortedEntries(rulesDir, (entry) => {
          const target = path.join(rulesDir, entry);
          return entry.endsWith(".md") && isFile(target);
        })) {
          add(path.join(rulesDir, name), "workspace");
        }
      }
    }

    const knowledge = path.join(this.state.antigravityDir, "knowledge");
    if (isDir(knowledge)) {
      const found: string[] = [];
      const walk = (directory: string): void => {
        let names: string[];
        try {
          names = fs.readdirSync(directory);
        } catch {
          return;
        }
        names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
        for (const name of names) {
          const target = path.join(directory, name);
          if (isDir(target)) {
            walk(target);
          } else if (name.endsWith(".md") && isFile(target)) {
            found.push(target);
          }
        }
      };
      walk(knowledge);
      for (const target of found.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).slice(0, MAX_FILES)) {
        add(target, "knowledge");
      }
    }

    return entries.map(([target, kind]) => ({
      name:
        kind === "knowledge"
          ? path.relative(knowledge, target)
          : path.basename(target, path.extname(target)),
      kind,
      tokens: this.cachedFileTokens(target),
      path: normPath(target),
    }));
  }
}
