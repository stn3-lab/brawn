# Brawn

[English](README.md) · [简体中文](README.zh-CN.md)

<p align="center">
  <img src="assets/logo.svg" alt="Brawn" width="112">
</p>

<p align="center">
  <strong>留住你最顺手的主脑，接上便宜的钢铁肌肉。</strong>
</p>

Brawn 让你不必离开自己熟悉的编码工具，就能把繁重的读代码、改代码和跑测试卸载给本机的高性价比编码
Agent —— `dsh`（DeepSeek Harness）、`claude`（Claude Code）、`codex`（Codex CLI）或 `agy`（Antigravity CLI）。首发支持
Antigravity 并面向多宿主工具演进，让最强模型专注产品与架构决策，打破单一厂商的算力锁定，推动开发算力平权。

## 为什么选择 Brawn

- **不换工具，随开随用。** 无需迁移到独立的第三方编排器；任意对话中输入 `/brawn` 或直接点击星图中的
  **主脑球（Brain Orb）**即可启用，随时输入 `/brawn off` 或双击主脑球（两步确认 + 软排空）暂停。
- **大幅节省昂贵 token。** 主脑只看任务结果与 diff，不再把顶配额度浪费在反复读文件和琐碎改动上。
- **自由组合本地执行器。** 自动按 `dsh`（DeepSeek Harness）→ `claude` → `codex` → `agy`（Antigravity CLI）探测本机 CLI，
  可在设置中按需单独启用/停用或切换默认 Agent，也支持让一个引擎实现、另一个引擎独立审查。
- **无边框侧边栏实时驾驶舱。** 在无边框 **Brawn** Sidecar 侧边栏随时查看并行任务、diff 与 **Context & Usage**，任务运行期间主对话依然随时可聊、可插话。

## 安装

**前置要求：** Antigravity、Git、Node.js（`20.19+` 或 `22.12+`），以及本机至少安装一个编码 CLI（`dsh`、`claude`、`codex` 或 `agy`）；支持 macOS、Linux（含 WSL）与 Windows。

### 一句话安装

把下面这段话直接发给 Antigravity（或任意带终端权限的 Agent）：

```text
在这台机器上安装 Brawn（Antigravity 插件）：

1. 识别当前操作系统，检查 Node.js（20.19+ 或 22.12+）与 Git 是否已安装；如缺少则先安装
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
<summary>手动安装、升级与卸载命令</summary>

**安装或升级（macOS / Linux）**

```bash
VERSION=v0.2.2-beta
BASE="https://github.com/stn3-lab/brawn/releases/download/${VERSION}"
ARCHIVE="brawn-${VERSION}.tar.gz"
curl -fLO "${BASE}/${ARCHIVE}" && curl -fLO "${BASE}/SHA256SUMS.txt"
grep "  ${ARCHIVE}$" SHA256SUMS.txt | shasum -a 256 -c -   # Linux 用 sha256sum -c -
rm -rf ~/.gemini/config/plugins/brawn && mkdir -p ~/.gemini/config/plugins/brawn
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/brawn
```

**安装或升级（Windows PowerShell）**

```powershell
$Version = "v0.2.2-beta"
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

**从源码安装**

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

## 日常使用

新会话默认处于静默待机，完全不打扰原有习惯：

- **开启并交付任务：** `/brawn 把计费模块重构到新定价 API，并确保测试通过。` 或直接点击无边框 **Brawn** 侧边栏中休眠的**主脑球**开启编排。
- **跨引擎独立审查：** “让 Claude 或 agy 帮我审查刚才 dsh 改的代码。”
- **实时查看进度：** 打开无边框 **Brawn** Sidecar 侧边栏，一览任务进度、代码改动与 **Context & Usage**，并可在设置中逐个启用/停用本地 Agent（`dsh`、`claude`、`codex`、`agy`）。
- **随时暂停：** 输入 `/brawn off` 或在星图上两步点击**主脑球**确认暂停，触发软排空——正在运行的子代理会平稳收尾且不再自动插话，主对话立即切回原生 Antigravity 模式。
- **免重复确认：** 在 Antigravity 的 Auto 或 Request Review 预设下，将 `mcp(brawn_brawn_bridge/*)` 加入 Antigravity 的 Allow 列表即可跳过重复 MCP 确认，无需切换到 Turbo。

> **本地运行说明：** Brawn 通过本机 stdio MCP 与本地 Sidecar 守护进程运行，仅适用于本地 Antigravity 工作区，不支持云端 Remote Agents。

## 隐私与安全

- **100% 本地运行。** 无外部服务器，不收集任何遥测或使用分析。
- **凭据不离开本机。** 直接复用你已安装的本地 CLI，Brawn 不触碰、不上传 API Key。
- **一键清空。** 所有本地记录与设置仅保存在 `~/.gemini/antigravity/plugin_data/brawn/`，删掉即清空。

## 了解更多

架构设计、配置项、环境变量与开发指南见 [DEVELOPMENT.md](DEVELOPMENT.md)；版本记录见
[CHANGELOG.md](CHANGELOG.md)。

Brawn 以 [MIT License](LICENSE) 开源；随包分发的第三方许可证文本见 `THIRD_PARTY_LICENSES.txt`。

## 商标声明

驾驶舱界面（含星图与模型徽章）中展示的第三方产品名称、徽标及商标（包括 Google / Gemini / Antigravity、Anthropic / Claude、OpenAI / Codex、DeepSeek 等）均归其各自权利人所有，此处仅作指称性使用以标识当前运行的模型或宿主环境。Brawn 为独立开源项目，与上述任何公司均无从属、背书或赞助关系。
