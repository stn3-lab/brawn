<p align="center">
  <img src="assets/logo.svg" alt="Brawn" width="64">
</p>

<h1 align="center">Brawn</h1>

<p align="center">
  主脑负责想清楚，翻代码、改文件、跑单测交给本机 CLI。
</p>

<p align="center">
  <a href="https://github.com/stn3-lab/brawn/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/stn3-lab/brawn/ci.yml?branch=master&label=CI" alt="CI"></a>
  <a href="https://github.com/stn3-lab/brawn/releases"><img src="https://img.shields.io/github/v/release/stn3-lab/brawn?include_prereleases&label=Release" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/stn3-lab/brawn?label=License" alt="MIT License"></a>
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#安装">安装</a> ·
  <a href="#一次任务怎么跑">工作流程</a> ·
  <a href="#支持的本机-cli">本机 CLI</a> ·
  <a href="#安全与本地数据">安全</a>
</p>

<p align="center">
  <img src=".github/assets/cockpit-hero.png" alt="Antigravity 对话框与 Brawn 侧边栏驾驶舱并排运行" width="100%">
</p>

Brawn 挂在你平时用的 Antigravity 对话框旁边，把读仓库、改代码、跑测试这些重活派给本机已装好的 CLI 工具：`dsh`（DeepSeek Harness）、`claude`、`codex` 或 `agy`。主脑只管拆任务、审 diff；具体改动放到隔离的 Git worktree 里并行跑，主对话不卡顿，也不用切去别的工具。

## 为什么要做这个

写代码时，AI 烧掉的大头额度几乎都在干脏活：全库搜索、连读二三十个文件、改编译报错、把单测连跑五遍。拿最贵的旗舰模型亲自走完这一整圈，不仅花销猛涨，主对话上下文也很快被日志塞满。

Brawn 把“想”和“干”拆开：

- **便宜或可并发的本机 CLI 负责磨代码。** 常规改动直接派给 `dsh`，互不干扰的模块丢进多个 Git worktree 并行写，难啃的重构再交给 `claude` 或 `codex`。主脑不用跟着读满屏源码，最后只看精简 diff 和测试退出码。
- **不离开原来的对话框。** 你不用再开一套独立 Web 控制台或工单系统。平时照常在聊天框说话，想看实时进度、token 分流或文件改动时，展开旁边的侧边栏驾驶舱就行。
- **主脑和执行器都用旗舰也划算。** 就算 Antigravity 后台派发给 `agy`、`claude` 或 `codex`，把长耗时任务挪出主线程后，主对话依然轻快可聊，高风险改动还能拉另一套引擎从干净上下文独立复核。

## 一次任务怎么跑

每个新会话默认静默 **待机（Standby）**，平时不打扰原生用法。

1. **聊天框直接派活。** 输入 `/brawn <任务>`，或者点开侧边栏底栏开关启用。主脑通过 MCP（`dispatch_task` / `resume_task`）发完任务就会立刻结束回合，不轮询、不空等。
2. **隔离 worktree 本地跑。** 本地守护进程拉起 `dsh`、`claude`、`codex` 或 `agy`，各自在独立 Git worktree 里改代码、跑命令，进度和工具调用实时推到驾驶舱界面。这时候你可以继续在聊天框问别的，或者直接关掉面板。
3. **跑完自动汇报，审 diff 合并。** 批次全部结束（或中途报错）时，零 token 唤醒器只通知主对话一次，带回命令退出码和受控 diff。遇到高风险改动，可以直接让主脑另派一套引擎审查，确认没问题再调用 `merge_task` 合并回分支。

## 支持的本机 CLI

Brawn 按 `dsh` -> `claude` -> `codex` -> `agy` 的顺序自动探测本机已装 CLI，直接复用你现有的本地登录态，不索要也不保存 API Key。

| CLI | 引擎 | 默认优先级 | 适合干什么 | 鉴权方式 |
| --- | --- | --- | --- | --- |
| `dsh` | DeepSeek Harness | 1（默认） | 低成本批量实现、改测试与多轮迭代 | 本机 `dsh` headless 配置 |
| `claude` | Claude Code | 2 | 复杂重构、疑难排查与独立审查 | 本机 `claude` 登录态 |
| `codex` | Codex CLI | 3 | 快速单轮交付与跨引擎审查 | 本机 `codex` 登录态 |
| `agy` | Antigravity CLI | 4 | 后台跑 Antigravity 旗舰模型，不占主对话 | 本机 `agy` 登录态 |

在驾驶舱的 **设置** 抽屉里，可以随时开关单个 CLI，或修改默认执行器。

### 宿主支持

- **Antigravity**（已支持）：原生 stdio MCP、钩子守卫（`PreToolUse` / `PostToolUse` / `Stop`）与无边框侧边栏驾驶舱。
- **独立浏览器界面**（开箱即用）：由本地守护进程直接在 `127.0.0.1` 提供服务，采用 HttpOnly Cookie 鉴权。
- **Codex 与 Claude Code**（下一阶段）：宿主适配边界已预留，等 Antigravity 公测版本稳定后陆续接入。

## 安装

需要 Antigravity、Git、Node.js（`20.19+` 或 `22.12+`），以及本机至少装好一个编码 CLI（`dsh`、`claude`、`codex` 或 `agy`），支持 macOS、Linux（含 WSL）和 Windows。

> 目前处于公测阶段（`v0.2.5-beta`），只跑在本地工作区（依赖 stdio MCP 与本机回环守护进程，不支持云端 Remote Agents）。日常试用时保持常规 Git 提交习惯即可。

### 一句话安装

把下面这段话直接发给 Antigravity（或任意带终端权限的编码 Agent）：

```text
在这台机器上安装 Brawn（Antigravity 插件）：

1. 检查 Node.js（20.19+ 或 22.12+）和 Git，缺哪个就先装好
   （macOS 用 Homebrew，Windows 用 winget，Linux 用系统包管理器）。
2. 从 https://api.github.com/repos/stn3-lab/brawn/releases?per_page=1
   下载最新发布包（含 prerelease：macOS/Linux 用 brawn-v*.tar.gz，
   Windows 用 brawn-v*.zip）和 SHA256SUMS.txt，校验 SHA-256 后解压到：
   ~/.gemini/config/plugins/brawn
   （Windows 为 %USERPROFILE%\.gemini\config\plugins\brawn）。
3. 如果下载失败，改为源码构建安装：
   git clone https://github.com/stn3-lab/brawn.git && cd brawn
   npm ci && npm --prefix ui ci && npm run publish:local
4. 完成后输出 [Brawn](sidecar://brawn/cockpit/) 让我直接打开侧边栏；
   只有侧边栏打不开或原地升级后，再给出 [Brawn](customization://brawn)。
```

<details>
<summary>手动安装、升级、源码构建与卸载命令</summary>

**macOS / Linux**

```bash
VERSION=v0.2.5-beta
BASE="https://github.com/stn3-lab/brawn/releases/download/${VERSION}"
ARCHIVE="brawn-${VERSION}.tar.gz"
curl -fLO "${BASE}/${ARCHIVE}" && curl -fLO "${BASE}/SHA256SUMS.txt"
grep "  ${ARCHIVE}$" SHA256SUMS.txt | shasum -a 256 -c -   # Linux 用 sha256sum -c -
rm -rf ~/.gemini/config/plugins/brawn && mkdir -p ~/.gemini/config/plugins/brawn
tar -xzf "${ARCHIVE}" -C ~/.gemini/config/plugins/brawn
```

**Windows PowerShell**

```powershell
$Version = "v0.2.5-beta"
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

**源码构建**

```bash
git clone https://github.com/stn3-lab/brawn.git && cd brawn
npm ci && npm --prefix ui ci && npm run publish:local
```

**卸载**

先在 Antigravity 的 Customizations 里关掉 Brawn，再删掉插件和本地数据目录：

```bash
rm -rf ~/.gemini/config/plugins/brawn ~/.gemini/antigravity/plugin_data/brawn
```

</details>

## 日常操作

| 场景 | 做法 |
| --- | --- |
| 开启编排 | 发 `/brawn 把任务存储迁到 SQLite 并跑通测试。`，或点侧边栏底栏开关 |
| 随时暂停 | 发 `/brawn off`（或切回待机）软排空运行中的 worker，恢复默认对话；批准原生 `/swarm` 或 `run_workflow` 也会自动让路 |
| 打开侧边栏 | 当前会话有活在跑且面板关着时，聊天框会浮出一次 `[Brawn](sidecar://brawn/cockpit/)` 入口 |
| 跨引擎复核 | 直接在聊天框提一句，比如：“让 Claude 审一下刚才 dsh 改的代码。” |
| 少点确认弹窗 | 在 Antigravity 的 Auto 或 Request Review 预设下，把 `mcp(brawn_brawn_bridge/*)` 加进 Allow 列表，不用切到 Turbo |

## 安全与本地数据

- 守护进程只监听 `127.0.0.1`，用单进程随机 Bearer Token 鉴权（独立浏览器模式走 HttpOnly Cookie）。没有外部服务器、遥测或统计上报。
- 直接调用你本机已登录的 CLI（`dsh`、`claude`、`codex`、`agy`），Brawn 不读取、不保存也不上传任何 API Key。
- 任务日志、worktree 和配置全部放在 `~/.gemini/antigravity/plugin_data/brawn/`，一条命令就能清干净。

完整威胁模型和漏洞反馈流程见 [SECURITY.md](SECURITY.md)。

## 文档与许可

- [DEVELOPMENT.md](DEVELOPMENT.md)（架构、钩子守卫、遥测、构建与发布）
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [CHANGELOG.md](CHANGELOG.md)
- [SECURITY.md](SECURITY.md)
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- [LICENSE](LICENSE)（MIT；第三方许可声明见 `THIRD_PARTY_LICENSES.txt`）

## 商标声明

驾驶舱界面中展示的第三方产品名称、徽标和商标（包括 Google / Gemini / Antigravity、Anthropic / Claude、OpenAI / Codex、DeepSeek 等）均归各自权利人所有，这里只用来标识当前工作的本机模型和宿主环境。Brawn 是独立开源项目，与上述任何公司都没有从属、背书或赞助关系。
