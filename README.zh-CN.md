<p align="center">
  <img src="assets/logo.svg" alt="Brawn" width="88">
</p>

<h1 align="center">Brawn</h1>

<p align="center">
  <strong>留住你最顺手的主脑，自由挂载平价或顶配执行器。</strong>
</p>

<p align="center">
  <a href="https://github.com/stn3-lab/brawn/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/stn3-lab/brawn/ci.yml?branch=master&label=CI" alt="CI"></a>
  <a href="https://github.com/stn3-lab/brawn/releases"><img src="https://img.shields.io/github/v/release/stn3-lab/brawn?include_prereleases&label=Release" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/stn3-lab/brawn?label=License" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.13-339933" alt="Node >=22.13">
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-0078D4" alt="Platform: macOS | Linux | Windows">
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#支持的本地-agent">支持的本地 Agent</a> ·
  <a href="#安全与隐私">安全与隐私</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

<p align="center"><img src=".github/assets/cockpit-hero.png" alt="Brawn 驾驶舱 —— 实时星图、执行拓扑与内联 Diff" width="100%"></p>

Brawn 让你不必离开熟悉的编码环境——无论是 **Antigravity** 还是 **Codex Desktop（ChatGPT Desktop）与 Codex CLI**——就能通过同一个宿主无关的本地单例守护进程与驾驶舱，将繁重的读代码、改代码与测试验证卸载给本地编码 Agent（`dsh`、`claude`、`codex` 或 `agy`）。即便主脑与执行器同样使用旗舰模型（例如 Antigravity 派发给 `agy`，或 Codex 编排并行 worktree），将重执行移出主线程依然能让主对话保持精简、随时可聊；多个独立子任务还可在隔离的 Git worktree 中并发推进；同时你也能自由平衡成本与能力——常规实现交给平价执行器（`dsh`），复杂重构与跨引擎审查交给旗舰或专长引擎（`claude`、`codex`、`agy`）。

> [!NOTE]
> **活跃公测中（Public Beta）：** Brawn 正快速向 `v1.0` 迭代，现已提供 **Antigravity 与 Codex Desktop / CLI 双一流宿主支持**，共享同一套本地守护进程与实时驾驶舱。欢迎在日常开发中直接试用；在用于关键生产流程前，建议配合常规 Git 提交与分支保护习惯。下一阶段我们计划继续扩展至 **Claude Code**。如果你认同这个方向，欢迎 **Star 本仓库**，第一时间跟进版本发布与多宿主支持进展。

## 为什么选择 Brawn

| 对比维度 | 原生单 Agent | 独立外部编排器 | **Brawn** |
| --- | --- | --- | --- |
| **使用体验** | 留在现有对话框 | 需要切换到独立应用 | **留在现有对话框与无边框侧边栏中** |
| **上下文与心流** | 阻塞式回合；读文件持续撑大主上下文 | 与主对话割裂，状态难以同步 | **重执行移出主线程，主脑保持精简且不被阻塞（即便主脑到 `agy` 双旗舰同样受益）** |
| **并行吞吐** | 串行逐项等待执行 | 需手动切分支或维护多个独立会话 | **独立子任务在隔离 Git worktree 中并发执行** |
| **成本与能力平衡** | 单一厂商算力锁定 | 需重新配置提示词与鉴权 | **自由混搭平价执行器（`dsh`）与旗舰/专长引擎（`claude`、`codex`、`agy`）及跨引擎审查** |
| **运行方式与体积** | 依赖宿主云端/运行时 | 依赖重型外部组件或云端中转 | **100% 本地运行，零运行时 `node_modules`，单文件产物** |

## 工作原理

```mermaid
flowchart LR
    Brain["对话框 / 主脑"] --> Bridge["Brawn MCP + Hook 守卫"]
    Bridge --> Workers["隔离 Git Worktree 中的并行本地执行器 (dsh / claude / codex / agy)"]
    Workers --> Cockpit["实时 Sidecar 驾驶舱 + PR-Diff 门禁与自动唤醒"]
    Cockpit --> Brain
```

1. **派发即空闲：** 启用 Brawn 后，主脑通过 MCP（`dispatch_task` / `resume_task`）派发明确范围的任务并立即结束当前回合，不轮询、不空等。
2. **隔离本地执行：** 本地守护进程在独立的 Git worktree 中拉起 `dsh`、`claude`、`codex` 或 `agy`，将实时进度与遥测流式推送到 Sidecar 驾驶舱。
3. **PR-Diff 门禁与自动唤醒：** 批次全部收敛（或遇到失败）后，零 token 唤醒器仅唤醒一次主对话；主脑直接审查受控的内联 diff 与命令退出码，随后通过 `merge_task` 干净合并。

## 支持的本地 Agent

Brawn 按固定优先级自动探测本机已安装的 CLI（`dsh` -> `claude` -> `codex` -> `agy`）。鉴权完全由你自己的本地 CLI 负责，Brawn 不采集也不保存任何 API Key。

| 执行器 | CLI 命令 | 自动探测优先级 | 适用场景 | 鉴权方式 |
| --- | --- | --- | --- | --- |
| **DeepSeek Harness** | `dsh` | 1（默认） | 高速度、低成本的代码实现与迭代 | 复用本机 `dsh` headless 配置 |
| **Claude Code** | `claude` | 2 | 复杂重构、深度推理与独立代码审查 | 复用本机 `claude` 登录态 |
| **Codex CLI** | `codex` | 3 | 快速单轮交付与跨引擎审查 | 复用本机 `codex` 登录态 |
| **Antigravity CLI** | `agy` | 4 | 后台调用 Antigravity 旗舰模型，同时保持主对话空闲 | 复用本机 `agy` 登录态 |

你可以在驾驶舱的 **设置** 抽屉中随时单独启用/停用某个本地 Agent，或切换默认执行器。

### 宿主路线图

| 宿主形态 | 当前状态 | 说明 |
| --- | --- | --- |
| **Antigravity** | 已支持 | 原生 stdio MCP、`PreToolUse`/`PostToolUse`/`Stop` 钩子、无边框 Sidecar 驾驶舱与推送式自动唤醒 |
| **Codex Desktop / CLI** | 已支持 | 原生 Codex Desktop 插件（`brawn@brawn`）与 MCP 回退模式、事件驱动 `wait_for_tasks`、真实 Codex 上下文/成本遥测与浏览器实时驾驶舱（`open_cockpit`）——详见 [docs/CODEX.md](docs/CODEX.md) |
| **Claude Code** | 下一阶段计划 | 扩展宿主无关的本地守护进程集成 |
| **独立浏览器界面** | 已支持 | 由宿主无关的本地守护进程直接提供服务，采用 HttpOnly Cookie 鉴权 |

## 安装

**前置要求：** Antigravity 或 Codex Desktop（ChatGPT Desktop）/ Codex CLI（`0.177+`）、Git、Node.js（`22.13+`），以及本机至少安装一个编码 CLI（`dsh`、`claude`、`codex` 或 `agy`）；支持 macOS、Linux（含 WSL）与 Windows。

### Antigravity（一句话安装）

把下面这段话直接发给 Antigravity（或任意带终端权限的 Agent）：

```text
在这台机器上安装 Brawn（Antigravity 插件）：

1. 识别当前操作系统，检查 Node.js（22.13+）与 Git 是否已安装；如缺少则先安装
   （Windows 可用 winget，macOS 可用 Homebrew，Linux 可用系统包管理器）并刷新 PATH。
2. 从 https://api.github.com/repos/stn3-lab/brawn/releases?per_page=1 下载最新发布包（含 beta/prerelease：
   macOS/Linux 用 brawn-v*.tar.gz，Windows 用 brawn-v*.zip）以及 SHA256SUMS.txt，
   校验 SHA-256 后干净解压到 ~/.gemini/config/plugins/brawn（Windows 为 %USERPROFILE%\.gemini\config\plugins\brawn）。
3. 如果暂时没有发布包或下载失败，改为源码构建安装：
   git clone https://github.com/stn3-lab/brawn.git && cd brawn
   npm ci && npm --prefix ui ci && npm run publish:local
4. 完成后直接输出 [Brawn](sidecar://brawn/cockpit/) 让我打开侧边栏；仅在侧边栏未打开或原地升级后才提示通过
   [Brawn](customization://brawn) 重新加载。
```

<details>
<summary>手动安装、升级、源码构建与卸载命令</summary>

**安装或升级（macOS / Linux）**

```bash
VERSION=v0.2.6-beta
BASE="https://github.com/stn3-lab/brawn/releases/download/${VERSION}"
ARCHIVE="brawn-${VERSION}.tar.gz"
curl -fLO "${BASE}/${ARCHIVE}" && curl -fLO "${BASE}/SHA256SUMS.txt"
grep "  ${ARCHIVE}$" SHA256SUMS.txt | shasum -a 256 -c -   # Linux 用 sha256sum -c -
rm -rf ~/.gemini/config/plugins/brawn && mkdir -p ~/.gemini/config/plugins/brawn
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/brawn
```

**安装或升级（Windows PowerShell）**

```powershell
$Version = "v0.2.6-beta"
$Base = "https://github.com/stn3-lab/brawn/releases/download/$Version"
$Archive = "brawn-$Version.zip"
Invoke-WebRequest -Uri "$Base/$Archive" -OutFile $Archive
Invoke-WebRequest -Uri "$Base/SHA256SUMS.txt" -OutFile SHA256SUMS.txt
$Expected = (Select-String -Path SHA256SUMS.txt -Pattern "  $Archive$").Line.Split(" ")[0]
if ((Get-FileHash -Algorithm SHA256 $Archive).Hash.ToLower() -ne $Expected) { throw "SHA-256 mismatch" }
$Target = "$env:USERPROFILE\.gemini\config\plugins\brawn"
Remove-Item -Recurse -Force $Target -ErrorAction SilentlyContinue
Expand-Archive -Path $Archive -DestinationPath $Target -Force
```

**从源码构建安装**

```bash
git clone https://github.com/stn3-lab/brawn.git && cd brawn
npm ci && npm --prefix ui ci && npm run publish:local
```

**卸载**

先在 Antigravity 的 Customizations 中关闭 Brawn，再删除插件与本地数据目录：

```bash
rm -rf ~/.gemini/config/plugins/brawn ~/.gemini/antigravity/plugin_data/brawn
```

</details>

### Codex Desktop / CLI

将 Brawn 安装为原生 Codex Desktop 插件（同时支持面向旧版 Codex 的 `--mode mcp` 回退模式及可选 `--with-hooks`），复用同一套本地守护进程与实时驾驶舱：

```bash
# 从源码仓库构建安装
git clone https://github.com/stn3-lab/brawn.git && cd brawn
npm ci && npm --prefix ui ci && npm run publish:codex

# 或从发布压缩包安装（brawn-codex-v<ver>.tar.gz / .zip）
node install.mjs install

# 随时打开浏览器实时驾驶舱（或在 Codex 对话中调用 open_cockpit）
node dist/codex-cli.mjs cockpit
```

完整的 Codex 快速上手、并行 worktree 与跨模型审查工作流、升级/卸载命令，以及 Antigravity 与 Codex 宿主能力对比表，请参阅 [docs/CODEX.md](docs/CODEX.md)。

## 日常使用

每个新会话默认处于静默 **待机（Standby）** 状态，不干扰原有原生使用习惯：

- **一键启用编排：** 输入 `/brawn 把计费模块重构到新定价 API，并确保测试通过。`，或点击驾驶舱底栏左侧的 **一键启用/待机开关**。
- **随时暂停：** 输入 `/brawn off` 或将底栏开关切回待机，触发软排空——正在运行的本地执行器会平稳收尾且不再自动插话，主对话立即切回原生模式。当你批准原生 `/swarm` 或 `run_workflow` 调用时，Brawn 也会自动暂停让路。
- **在线感知入口胶囊：** 当当前会话有活跃任务且侧边栏未打开时，对话中会自动出现一次 `[Brawn](sidecar://brawn/cockpit/)` 入口胶囊，方便直接打开实时星图、执行拓扑与内联 diff，不会重复刷屏。
- **跨引擎独立审查：** 对高风险改动，可直接让主脑指派另一套本地引擎审查——例如：“让 Claude 或 Codex 审查刚才 dsh 改的代码。”
- **免重复确认：** 在 Antigravity 的 Auto 或 Request Review 预设下，将 `mcp(brawn_brawn_bridge/*)` 加入 Antigravity 的 Allow 列表即可跳过重复 MCP 确认，无需切换到 Turbo。

> **本地运行说明：** Brawn 通过本机 stdio MCP 与回环 Sidecar 守护进程运行，仅适用于本地工作区，不支持云端 Remote Agents。

## 安全与隐私

- **100% 本地运行：** 守护进程仅绑定 `127.0.0.1` 回环地址，使用单进程随机 Bearer Token（独立浏览器模式使用 HttpOnly Cookie）鉴权；无外部服务器、无遥测、无使用分析。
- **零 API Key 托管：** 直接调用你本机已登录的 CLI（`dsh`、`claude`、`codex`、`agy`），Brawn 从不收集、保存或上传任何凭据。
- **本地状态一键清空：** 所有任务记录、worktree 与设置集中存放在 `~/.gemini/antigravity/plugin_data/brawn/`（与 Antigravity 共存时自动共享）或纯 Codex 机器上的 `~/.brawn/`（支持通过 `BRAWN_STATE_DIR` 自定义），一条命令即可彻底清理。

完整的威胁模型、支持版本与私密漏洞披露流程见 [SECURITY.md](SECURITY.md)。

## 文档与社区

- [docs/CODEX.md](docs/CODEX.md) — Codex Desktop（ChatGPT Desktop）与 Codex CLI 快速上手、核心工作流及宿主能力对比
- [DEVELOPMENT.md](DEVELOPMENT.md) — 架构设计、Hook 守卫、遥测契约、环境变量与构建发布流水线
- [CONTRIBUTING.md](CONTRIBUTING.md) — 本地开发准备、PR 验证门禁与贡献规范
- [CHANGELOG.md](CHANGELOG.md) — 版本变更记录与未发布更新
- [SECURITY.md](SECURITY.md) — 本地安全模型与漏洞报告流程
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — 社区行为准则（Contributor Covenant v2.1）
- [LICENSE](LICENSE) — MIT 开源许可证（随包分发的第三方许可证文本见 `THIRD_PARTY_LICENSES.txt`）

## 商标声明

驾驶舱界面（含星图与模型徽章）中展示的第三方产品名称、徽标及商标（包括 Google / Gemini / Antigravity、Anthropic / Claude、OpenAI / Codex、DeepSeek 等）均归其各自权利人所有，此处仅作指称性使用以标识当前运行的模型或宿主环境。Brawn 为独立开源项目，与上述任何公司均无从属、背书或赞助关系。
