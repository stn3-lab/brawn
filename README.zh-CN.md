# GeminIron

[English](README.md) · [简体中文](README.zh-CN.md)

<p align="center">
  <img src="assets/geminiron-reveal.gif" alt="GeminIron 装甲上身动画" width="480">
</p>

GeminIron 是一个 Antigravity 插件，把读代码、改代码和跑测试交给本机已经安装的编码 Agent ——
`dsh`（DeepSeek Harness）、`claude`（Claude Code）或 `codex`（Codex CLI）。Antigravity 继续负责产品与架构决策，
执行留在本地，因此你不必在最昂贵的上下文里反复重读每个文件，也能牢牢掌握工作结果。

## 为什么选择 GeminIron

- **更低的 token 成本。** 规划模型只看到有边界的任务摘要和 diff，而不是完整对话记录；本地执行器用自己的、
  更便宜的上下文完成文件操作。
- **复用你信任的 CLI。** GeminIron 按 `dsh` → `claude` → `codex` 的顺序自动探测，不限定底层模型；
  需要时也可以明确指定执行器。
- **看清改了什么。** 每个任务都返回结果摘要和 diff；让实现者和审查者使用不同引擎，独立审查最有价值。
- **一个实时驾驶舱。** **GeminIron** 侧边栏展示任务图、Brain Orb 和 **Context & Usage** 遥测，
  任务运行期间始终可见。

## 架构

GeminIron 在本机运行一个 **Daemon**（`dist/daemon.mjs`），统一管理任务、worktree、日志、设置以及
HTTP/WebSocket API。MCP 桥（`dist/server.mjs`）是一个很薄的官方 SDK stdio 服务：它通过回环 HTTP 发现
Daemon、携带 Bearer token，并把调用转发过去。重启桥进程不会影响正在运行的任务。

面向模型的契约只有六个扁平工具：

| 工具 | 用途 |
| --- | --- |
| `dispatch_task` | 在 `dsh`、`claude` 或 `codex` 上启动任务，可用 `supersedes` 接替已失败任务。 |
| `resume_task` | 带着执行器会话继续任务。 |
| `inspect_task` | 读取有界的状态、diff 和日志尾部。 |
| `list_tasks` | 按会话、项目、批次或状态列出任务。 |
| `merge_task` | 把 worktree 任务的改动合回仓库。 |
| `cancel_task` | 取消任务，或带原因归档已失败任务；可选择删除其 worktree。 |

任务寻址统一使用 `task_id`。桥不提供轮询工具、app 专用多路复用工具，也不提供 MCP App HTML
资源；侧边栏由 Daemon 提供。

## 打开驾驶舱

GeminIron 驾驶舱是由 Daemon 提供的普通 HTTP + WebSocket Web 应用，同一份 UI 支持两种宿主方式：

### Antigravity Sidecar

发布包包含 `sidecars/cockpit/sidecar.json`。Antigravity 挂载后，Daemon 以 `sidecar`
模式运行，宿主注入 `/preload.js` 并暴露 `window.sidecar`。UI 使用
`window.sidecar.fetch` 发 REST 请求、通过 `window.sidecar.onWorkspaceChange(...)`
跟随工作区变化，并用 sidecar API 更新标签标题和辅助面板。地址栏中永远不携带 token：
页面先 `POST /api/auth/session`，用 HttpOnly 的 `geminiron_session` Cookie 认证
`WebSocket('ws://.../api/events')` 事件流；sidecar 帧还会在 socket URL 中附加内存里的 UI token。

### 独立浏览器

直接运行 Daemon，然后在任意浏览器（VS Code Simple Browser、Chrome、Safari、
Claude Code、Codex 或 Cursor）中打开回环地址：

```bash
node dist/daemon.mjs
# 从 daemon 元数据读取端口与 token
cat ~/.gemini/antigravity/plugin_data/geminiron/daemon.json
# 首次访问会把 token 升级为 HttpOnly Cookie 并重定向到 /
open "http://127.0.0.1:<port>/?token=<token>"
```

首次访问后仅凭 Cookie 即可。独立模式下宿主专属操作会优雅降级：用剪贴板复制并给出
提示，而不是发送聊天消息或打开辅助面板。实时更新来自同一条 WebSocket，标签页可见时
另有 45 秒一次的慢速兜底轮询。

## 环境要求

| 要求 | 说明 |
| --- | --- |
| Antigravity | 加载本插件的宿主应用。 |
| Git | 源码安装和隔离 worktree 都需要。 |
| Node.js | 运行时与开发/构建（`npm ci`、Knip）：**^20.19.0 或 ≥ 22.12.0**。**推荐 ≥ 22.5**（内置 `node:sqlite`）；Node 20–22.4 会使用已安装的 `sqlite3` CLI，否则优雅降级。 |
| 本地编码 CLI | `dsh`、`claude`、`codex` 至少安装一个并位于 `PATH`，按此顺序自动探测。 |

如果你使用 `nvm`、`fnm` 或 `volta`，请确保版本管理器在 GUI 应用能读到的 shell 配置中初始化 ——
Antigravity 启动插件时不经过交互式终端。安装系统级 Node，或把版本管理器生成的 shim 放进 GUI 的
`PATH`，可以避免插件加载时报 “node not found”。

## 支持的平台

- **macOS**（Apple 芯片和 Intel）
- **Linux**，包括 **WSL**
- **Windows 原生** —— 首个 beta 版本

## 安装

### 一句话安装

把下面这段提示词粘贴到 Antigravity（或任何有 shell 权限的编码 Agent）中，让它替你安装 GeminIron。

```text
Install the GeminIron Antigravity plugin on this machine.

1. Detect the operating system.
2. Prefer the newest published release, including beta/prerelease builds, from
   https://api.github.com/repos/stn3-lab/geminiron/releases?per_page=1
   (or browse https://github.com/stn3-lab/geminiron/releases):
   - macOS/Linux: download geminiron-v*.tar.gz
   - Windows: download geminiron-v*.zip
   Also download SHA256SUMS.txt and verify the archive checksum with
   sha256sum, shasum -a 256, or Get-FileHash before extracting.
   Extract into ~/.gemini/config/plugins/geminiron
   (%USERPROFILE%\.gemini\config\plugins\geminiron on Windows).
   The archive already contains plugin.json, hooks.json, mcp_config.json,
   dist/, assets/, rules/, skills/, LICENSE, and the docs, so no build step
   is needed.
3. If no release is available, the download fails, or the checksum does not
   match, build from source instead:
   git clone https://github.com/stn3-lab/geminiron.git
   cd geminiron
   npm ci
   npm --prefix ui ci
   npm run build:all
   npm run publish:local
4. Verify that ~/.gemini/config/plugins/geminiron/dist/server.mjs exists and
   that ~/.gemini/antigravity/plugin_data/geminiron/.package-id contains
   com.stn3.geminiron.
5. Tell me to toggle GeminIron off/on in the left sidebar Customizations
   (or restart Antigravity) so the MCP server reloads.
```

两个压缩包旁都会发布 `SHA256SUMS.txt`。`.tar.gz` 面向 macOS 和 Linux，`.zip` 面向 Windows，
在其他系统上同样可以正常解压。Releases API 查询会包含预发布版本，而 `/releases/latest` 会跳过它们。

<details>
<summary>从终端手动安装</summary>

**预编译发布包 — macOS / Linux**

```bash
VERSION=v0.2.0-beta
BASE="https://github.com/stn3-lab/geminiron/releases/download/${VERSION}"
ARCHIVE="geminiron-${VERSION}.tar.gz"
curl -fLO "${BASE}/${ARCHIVE}"
curl -fLO "${BASE}/SHA256SUMS.txt"
grep "  ${ARCHIVE}$" SHA256SUMS.txt | shasum -a 256 -c -   # macOS
# Linux: grep "  ${ARCHIVE}$" SHA256SUMS.txt | sha256sum -c -
rm -rf ~/.gemini/config/plugins/geminiron
mkdir -p ~/.gemini/config/plugins/geminiron
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/geminiron
```

**预编译发布包 — Windows PowerShell**

```powershell
$Version = "v0.2.0-beta"
$Base = "https://github.com/stn3-lab/geminiron/releases/download/$Version"
$Archive = "geminiron-$Version.zip"
Invoke-WebRequest -Uri "$Base/$Archive" -OutFile $Archive
Invoke-WebRequest -Uri "$Base/SHA256SUMS.txt" -OutFile SHA256SUMS.txt
$Expected = (Select-String -Path SHA256SUMS.txt -Pattern "  $Archive$").Line.Split(" ")[0]
$Actual = (Get-FileHash -Algorithm SHA256 $Archive).Hash.ToLower()
if ($Actual -ne $Expected) { throw "SHA-256 mismatch" }
$Target = "$env:USERPROFILE\.gemini\config\plugins\geminiron"
Remove-Item -Recurse -Force $Target -ErrorAction SilentlyContinue
Expand-Archive -Path $Archive -DestinationPath $Target -Force
```

**从源码安装 — macOS / Linux**

```bash
git clone https://github.com/stn3-lab/geminiron.git && cd geminiron
npm ci && npm --prefix ui ci
npm run publish:local
```

**从源码安装 — Windows PowerShell**

```powershell
git clone https://github.com/stn3-lab/geminiron.git
Set-Location geminiron
npm ci
npm --prefix ui ci
npm run publish:local
```

`npm run publish:local` 会依次执行类型检查、构建和测试，然后把运行时内容同步到
`~/.gemini/config/plugins/geminiron`。设置 `GEMINIRON_PLUGIN_DIR` 可以发布到其他目录。

</details>

## 日常使用

- **交付改动** —— “把计费重构到新的定价 API，并让测试通过。” Antigravity 负责规划，把任务交给 `dsh`，
  最后汇报结果和 diff。
- **理解代码库** —— “动任何代码之前，先梳理认证逻辑在哪里。” 一个只读探索任务会返回路径、约束和风险。
- **获得第二意见** —— “让 Claude 审查 Codex 刚写的东西。” 审查者与实现者使用不同引擎。

GeminIron 在 Antigravity 的 **GeminIron** 侧边栏中打开，并绑定到当前工作区。
默认会在每个会话中自动展示一次驾驶舱（`auto_open_panel`）：Antigravity Sidecar 模式会在会话首次派发
任务后的下一个回合注入一键 `[GeminIron](sidecar://geminiron/cockpit/)` 药丸；独立浏览器模式则每个会话
自动打开一次带鉴权的本地驾驶舱 URL。可在 **设置 → 自动打开驾驶舱** 中关闭，或设置
`GEMINIRON_AUTO_OPEN_PANEL=0`（`false`/`off`/`no`）。

### Antigravity 原生 Orchestrator

原生互补子代理（`browser`、`research`、`image-generator`）可与 GeminIron 的常规委派并行工作。调用
`/swarm`（只读的 `status`/`models` 除外）、`run_workflow`，或非编码允许列表（`browser`、`research`、
`image-generator`）之外的 `invoke_subagent` 前，hook guard 会先询问：这些入口可能与 GeminIron 规则冲突、
阻断写入或嵌套 GeminIron 调用；拒绝该调用并在左侧栏 **Customizations** 中暂时停用 GeminIron，或选择仍然
允许。设置 `GEMINIRON_NATIVE_CONFLICT_PROMPT=0`（`false`/`off`/`no`）可绕过该提示。

## 隐私与安全

- **100% 本地执行。** 插件只与本机安装的编码 CLI 通信，不运行外部服务器，也不发送任何遥测或分析数据。
- **凭据留在你的 CLI 中。** GeminIron 不收集、不传输模型 API Key。
- **数据只存本地。** 运行时状态、任务日志和设置位于
  `~/.gemini/antigravity/plugin_data/geminiron/`（Windows 下为用户目录中的相同路径结构）。
  删除该目录即可清除这些数据。
- **边界明确。** 每个任务都带有执行器、角色和工作区模式；内置的 hook guard 默认阻止读取原始日志、
  轮询循环和直接编辑。

## 升级与卸载

**干净升级。** 按安装步骤下载并校验新压缩包，然后先删除、再解压插件目录，避免新版本已删除的文件残留。
`~/.gemini/antigravity/plugin_data/geminiron/` 中的插件设置和任务历史会保留。

macOS / Linux：

```bash
VERSION=v0.2.0-beta
ARCHIVE="geminiron-${VERSION}.tar.gz"
rm -rf ~/.gemini/config/plugins/geminiron
mkdir -p ~/.gemini/config/plugins/geminiron
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/geminiron
```

Windows PowerShell：

```powershell
$Version = "v0.2.0-beta"
$Archive = "geminiron-$Version.zip"
$Target = "$env:USERPROFILE\.gemini\config\plugins\geminiron"
Remove-Item -Recurse -Force $Target -ErrorAction SilentlyContinue
Expand-Archive -Path $Archive -DestinationPath $Target -Force
```

**卸载。** 先在 Antigravity 的 Customizations 中关闭 GeminIron，然后删除两个目录。

macOS / Linux：

```bash
rm -rf ~/.gemini/config/plugins/geminiron
rm -rf ~/.gemini/antigravity/plugin_data/geminiron
```

Windows PowerShell：

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\config\plugins\geminiron" -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\antigravity\plugin_data\geminiron" -ErrorAction SilentlyContinue
```

删除 `plugin_data` 会同时清除 GeminIron 的所有设置、日志和任务历史。

## 基准测试

GeminIron 承诺的是杠杆率：完成同样的工作，只消耗少得多的昂贵规划 token。下表中的数字将由可复现的
A/B 基准测试填入，目前不是估算值。

**每个任务的 token 杠杆率**

| 场景 | Antigravity token | 本地执行器 token | 杠杆率（Antigravity ÷ 执行器） | 状态 |
| --- | --- | --- | --- | --- |
| 单行修复 | *待测* | *待测* | *待测* | 等待基准测试 |
| 单模块功能 | *待测* | *待测* | *待测* | 等待基准测试 |
| 多模块重构 | *待测* | *待测* | *待测* | 等待基准测试 |
| 只读探索 | *待测* | *待测* | *待测* | 等待基准测试 |

**同一任务，使用与不使用 GeminIron**

| 任务 | 模式 | 成本 | 实际耗时 | 质量 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 单模块功能 | Antigravity 直接修改 | *待测* | *待测* | *待测* | 等待基准测试 |
| 单模块功能 | GeminIron + `dsh` | *待测* | *待测* | *待测* | 等待基准测试 |
| 多模块重构 | Antigravity 直接修改 | *待测* | *待测* | *待测* | 等待基准测试 |
| 多模块重构 | GeminIron + `dsh` | *待测* | *待测* | *待测* | 等待基准测试 |

质量按每个任务相同的验收标准评分（测试通过、审查通过、没有范围外改动），因此比较不会为了速度而
牺牲正确性。

## 深入了解

架构、环境变量、执行器配置、hook guard、遥测契约以及构建/发布流程见
[DEVELOPMENT.md](DEVELOPMENT.md)；版本历史见 [CHANGELOG.md](CHANGELOG.md)。

GeminIron 以 [MIT License](LICENSE) 发布；随包分发的第三方许可证文本位于
`THIRD_PARTY_LICENSES.txt`。
