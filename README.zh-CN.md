<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img src="./assets/banner-dark.svg" alt="xstatusline (xsl)" width="540" />
  </picture>
</h1>

<p>
  <strong>一套配置，统一所有终端 Coding Agent 的状态栏。</strong><br />
  <em>原生适配 Claude Code、Antigravity (<code>agy</code>)、Grok 与 Codex · 75 个组件 · 11 套主题 · OKLab 渐变色 · <code>&lt;50ms</code> 极速渲染</em>
</p>

<p>
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://wanghao9610.github.io/xstatusline/"><img src="https://img.shields.io/badge/Website-%E5%9C%A8%E7%BA%BF%E4%BD%93%E9%AA%8C%E5%8F%B0-22d3ee?style=flat-square&logo=githubpages&logoColor=white&labelColor=1e293b" alt="在线体验台 / Website" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-38bdf8?style=flat-square&logo=node.js&logoColor=white&labelColor=1e293b" alt="Node.js >=20" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.x-818cf8?style=flat-square&logo=typescript&logoColor=white&labelColor=1e293b" alt="TypeScript 5.x" /></a>
  <a href="#支持的宿主-cli"><img src="https://img.shields.io/badge/Harnesses-Claude%20%7C%20AGY%20%7C%20Grok%20%7C%20Codex-a78bfa?style=flat-square&labelColor=1e293b" alt="支持的宿主 CLI" /></a>
  <a href="https://github.com/wanghao9610/xstatusline/discussions/1"><img src="https://img.shields.io/badge/Presets-Showcase-34d399?style=flat-square&logo=github&logoColor=white&labelColor=1e293b" alt="社区配置分享" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-f472b6?style=flat-square&labelColor=1e293b" alt="License: MIT" /></a>
</p>

<p>
  <a href="https://wanghao9610.github.io/xstatusline/"><strong>在线体验台</strong></a> ·
  <a href="#核心特性">核心特性</a> ·
  <a href="#支持的宿主-cli">支持的宿主</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#交互式-tui">交互式配置界面</a> ·
  <a href="#内置-widget">内置组件 (75)</a> ·
  <a href="#cli-参考">CLI 参考</a> ·
  <a href="#配置与环境变量">配置</a> ·
  <a href="https://github.com/wanghao9610/xstatusline/discussions/1">配置分享</a> ·
  <a href="#排障与诊断">排障与诊断</a> ·
  <a href="#更新日志">更新日志</a>
</p>

<br />

<p>
  <img src="./assets/demo.gif" alt="xstatusline 交互式 TUI 配置演示：多宿主实时预览、搜索添加组件、主题与 Powerline 换肤及按宿主覆盖" width="840" />
</p>

<p><sub>多宿主实时预览 · 四宿主同屏对比 (<code>v</code>) · 可搜索组件选择器 · Powerline、主题与 OKLab 渐变色实时换肤 · 琥珀金按宿主覆盖态</sub></p>

</div>

---

`xstatusline`（短别名 `xsl`）是一款专为**主流终端 Coding Agent CLI** 打造的极速、跨 CLI（Cross-CLI）键盘驱动状态栏。只需维护一份配置文件，即可开箱即用地拥有 **75 个内置 Widget**、**11 套精选主题**、**OKLab 单组件与整行前景渐变色**、统一**数字格式化**、**Jujutsu (`jj`) 与 Mercurial (`hg`) 版本控制支持**、Powerline 胶囊样式、按宿主独立覆盖、支持四宿主实时同屏预览的交互式 Ink TUI，以及安全无损的自动安装器——同时保持 `< 50ms` 的非交互热路径渲染速度。

---

<a id="核心特性"></a>
## ◈ 核心特性

- **一份配置，适配多宿主 CLI 与多 VCS**：在 `~/.config/xstatusline/settings.json` 一次配置，即可原生渲染 **Claude Code**（支持 `$CLAUDE_CONFIG_DIR`）、**Antigravity CLI (`agy`)**、**Grok CLI**、**Codex CLI** 以及面向自定义 JSON CLI 的 **`generic`** 通用适配器，并完整支持 **Git**、只读 **Jujutsu (`jj --ignore-working-copy`)** 与 **Mercurial (`hg`)**。
- **原生 Codex CLI MCP 提供者与状态化计时**：内置零依赖 stdio JSON-RPC 2.0 MCP 服务（`xstatusline mcp --harness codex`），完整实现 `tools/list` 与 `resources/read` 并输出 Codex 结构化 UI Tree（严格遵守 `<= 256` 节点上限），支持 `settings.json` 实时热重载与按 Thread 状态化追踪，原生解锁 `session-clock`、`turn-timer`、`turn-count` 与 EMA `token-speed`；同时保留 `--codex-mode legacy`，自动将当前布局映射为 Codex 内置 `tui.status_line` 列表。
- **`< 50ms` 极速热路径与全懒加载增强器**：严格分离冷热路径，非交互渲染入口零 `react` / `ink` 依赖。所有扩展增强器（Git mtime 缓存、JJ、Transcript 压缩/滚动速度/缓存锚点、Claude 分层配置、`--hook` 技能追踪、公开 `status.claude.com`、官方 `grok usage --json`、PR/MR + CI 状态）均**按需懒加载**——零 OAuth 凭证抓取，未配置对应组件时零 I/O、零子进程、零网络请求。
- **OKLab 渐变色、数字格式化与精细排版控制**：支持单组件（`fg`）与整行连续列（`globalFg`）OKLab 感知均匀前景渐变（`gradient:<preset>` 15 套预设或自定义 Hex 色标）；支持全局按类型与单组件 `numberFormat`（`precise` / `compact` / `whole` + `decimals`）；提供 `minimalistMode`、`dim: "parens"`（仅淡化括号内容）、`defaultPaddingSide`（`both` / `left` / `right`）、`inheritSeparatorColors` 以及 Powerline `excludeFromAutoAlign`。
- **优雅降级、首轮零抖动与损坏配置保护**：当前宿主不支持的 Widget 自动隐藏并折叠悬空分隔符与 Powerline 过渡箭头。宿主兼容的指标类 Widget 在首轮完成前显示暗色零基线（可设 `hideWhenZero: true` 隐藏），配合 15 分钟启动缓存立即回填最近限额与上下文上限；若 `settings.json` 损坏，**绝不自动覆写磁盘原文件**，而是在状态栏首部注入 `[! config error]` 告警并安全降级渲染。
- **键盘驱动的交互式 TUI**：顶部粘性多宿主实时预览（`Tab` / `1–4` 切宿主、`v` 四宿主同屏对比、`w` 模拟窄屏宽度），支持 `↑/↓` + Vim `j/k` 导航、75 组件可搜索选择器、实时同步的选项弹窗、ANSI 256 / `#RRGGBB` / **OKLab 渐变选择器 (`g`)**、`dim` 轮换（`d`：`off → whole → parens`）、快速数字格式（`.`）与对齐豁免（`x`）切换、缓存 TTL 调节、宿主参数配置以及可复用的 **Harness Override 覆盖作用域**。
- **安全无损安装器与宿主参数管理**：`--dry-run` 预览完整 Unified Diff，写入前自动创建时间戳 `.bak` 备份；TOML 编辑器更新 `~/.grok/config.toml` 与 `~/.codex/config.toml` 时**完整保留原有注释、空行与无关配置节**并通过 `smol-toml` 落盘校验；支持直接管理宿主参数（`--refresh-interval`、`--hide-vim-indicator`、`--stack-with-default`、`--sync-hooks` 同步带 `_tag: "xstatusline-managed"` 标记的 Claude `skills` Hook），卸载时默认保护第三方 Hook 不被误删（除非显式传入 `--force`）。
- **便携导出、分享码、合并导入与 `ccstatusline` v1–v4 迁移**：通过 CLI（`xsl export` / `xsl import --merge`）或 TUI（**Replace All** 与 **Merge** 模式）流转 `settings.json`、`xsl1:...` 分享码、stdin 管道或系统剪贴板；通过智能折叠映射覆盖所有非 OAuth 类 `ccstatusline` v1–v4 组件，并内置 `custom-command` 安全审查保护。

---

<a id="支持的宿主-cli"></a>
## ◈ 支持的宿主 CLI

| 宿主 CLI | 宿主配置文件 | 写入键 / 节区 | 通信协议 | 特性与安全约束 |
| :--- | :--- | :--- | :--- | :--- |
| **✻ Claude Code** (`claude`) | `~/.claude/settings.json`（或 `$CLAUDE_CONFIG_DIR/settings.json`） | `statusLine: { type: "command", command, padding: 0, refreshInterval?, hideVimModeIndicator? }`<br>可选 `hooks`（`_tag: "xstatusline-managed"`） | `stdin` JSON → `stdout` ANSI（+ 静默 `--hook`） | 遵循 `$CLAUDE_CONFIG_DIR`；支持管理 `refreshInterval`（`1–60` 秒）、`hideVimModeIndicator` 及受控 `skills` Hook（`--sync-hooks`）；自动预留 5 列 Ink 底部边距与实时 TTY/`tmux` 宽度探测；原生支持 `rate_limits`（含 `five_hour`、`seven_day`、`spend_limit`、`seven_day_sonnet`/`opus`）、`prompt_cache`（字符串/数字 TTL 与 miss 原因）、`pr`（`pr`/`mr`）、`added_dirs`、`worktree.original_branch`、`active-agent`、`output_style`、`thinking`、`lines-changed`、`fast-mode`、`vim-mode`；按需支持本地分层 settings（`sandbox`、`voice-status`、`remote-control`、`account`、`context-usable`）与公开无鉴权 `claude-status`（零 OAuth 凭证读取） |
| **✦ Antigravity CLI** (`agy`) | `~/.gemini/antigravity-cli/settings.json` | `statusLine: { type: "command", command, padding: 0, enabled: true, stack_with_default? }` | `stdin` JSON → `stdout` ANSI | 强制写入对象结构（修复非法布尔值）；支持管理 `stack_with_default`（`--[no-]stack-with-default`）；对称 2 列水平边距与 `tmux` 窗格宽度校正；原生支持 `artifacts`、`background-tasks`、`pending-input`、`active-agent`、`exceeds-200k`、`hg` Mercurial VCS、多模型桶 `model-quota`、`banked_resets`、`ai_credits`、`subagents`、`sandbox`（`showNetwork`）、`cycle_mode`（`Auto`/`Plan`/`Accept Edits`）、`tool_confirmation_pending` 及 transcript 压缩/速率统计 |
| **⊘ Grok CLI** (`grok`) | `~/.grok/config.toml`（或 `$GROK_HOME/config.toml`） | `[ui.status_line]`（`type = "command"`, `command`, `padding = 0`, `refresh_interval = 300`） | `stdin` JSON → `stdout` ANSI | 注释保留式 TOML 定点更新；支持管理 `refresh_interval`（`--refresh-interval <秒>`）；仅通过官方 `grok usage --json` 与 `~/.grok/.usage-cache.json` 增强 `rate-limit-weekly`、`spend-limit`（按需 USD）与 `account`（套餐层级）（可设 `XSTATUSLINE_NO_NETWORK=1` 禁用，绝不读取 `auth.json` 或直连内部账单 API）及会话增量速率估算；原生支持 `git-root-dir`、`turn-timer`、`token-speed`、`cache-rate`、`git-remote`、`session-name`；严格遵守 5 行及单行 1024 字符（含 ANSI）限制 |
| **❖ Codex CLI** (`codex` `>=0.173.0`) | `~/.codex/config.toml` | `[features]` `tui_extensions_statusline = true`<br>`[mcp_servers.xstatusline]`<br>`[tui]` `status_line_provider = { server = "xstatusline", tool = "statusline" }` | Stdio MCP JSON-RPC 2.0 → 结构化 UI Tree | 注释保留式 TOML 更新；`settings.json` 修改实时热重载；内置按 Thread 状态化追踪器，解锁 `session-clock`、`turn-timer`、`turn-count` 与 EMA `token-speed`；原生支持 `profile`、`model-quota`（`rate_limits[]`）、`approval.reviewer`、`permissions.file_system`（`showFs`）、`permissions.network`（`showNetwork`）、`fast-mode`、`total_credits`；OKLab 渐变按胶囊采样单色 Hex 严守 256 节点上限；`--codex-mode legacy` 自动将当前布局映射为 Codex 内置 `tui.status_line` 列表 |
| **▸ Generic CLI** (`generic`) | 手动管道 / 自定义 Hook | `xstatusline --harness generic` | `stdin` JSON → `stdout` ANSI | 面向自定义 JSON 输出 CLI 的通用兜底适配器（兼容 `harness_name`、`model`、`context_window`、`cost`、`workspace`、`vcs`/`git`、`effort`、`vim`、`session_name`、`agent_state`、`version`、`transcript_path`），可通过 `overrides.generic` 独立定制 |

---

<a id="快速上手"></a>
## ◈ 快速上手

### 启动交互式配置界面

```bash
# 通过 npm 全局安装（推荐——冷启动最快，自带 `xsl` 短命令）
npm install -g xstatusline && xsl

# 或通过 npx 即刻体验（无需全局安装）
npx xstatusline

# 或从源码克隆、构建并启动（需要 Node.js >=20 与 pnpm）
git clone https://github.com/wanghao9610/xstatusline.git
cd xstatusline
pnpm install
pnpm build
node dist/cli.js

# 可选：将本地构建产物全局链接为 `xstatusline` 与 `xsl` 命令
npm link
xsl
```

### 预览并安装宿主 Hook

建议先通过 `--dry-run` 预览完整 Diff，确认无误再落盘（自动生成 `.bak` 备份）：

```bash
# 查看已检测到的宿主 CLI 与当前 Hook 状态（零文件写入）
xsl install

# 预览所有已检测到宿主的改动 Diff（演练模式）
xsl install all --dry-run

# 安装到所有已检测到的宿主 CLI（自动创建带时间戳的 .bak 备份）
xsl install all

# 或单独安装指定宿主并设置宿主参数（支持别名：claude-code、cc、antigravity）
xsl install claude --refresh-interval 10 --hide-vim-indicator
xsl install claude --sync-hooks             # 为 skills 组件同步受控 PreToolUse/UserPromptSubmit Hook
xsl install agy --stack-with-default        # 与 Antigravity 默认状态栏堆叠展示
xsl install grok --refresh-interval 120     # 自定义 Grok [ui.status_line] refresh_interval
xsl install codex                           # 默认：Codex MCP UI-Tree 模式（>=0.173.0）
xsl install codex --codex-mode legacy       # 可选：自动将当前布局映射至旧版 Codex 内置项

# 或使用 npx / 本地构建路径替代全局命令
xsl install all --mode npx
xsl install all --mode local
xsl install claude --mode local --local-bin ./dist/cli.js
```

执行 `install` 时，若目标宿主已存在第三方自定义状态栏命令，安装器会输出警告并在覆盖前自动备份原文件为带时间戳的 `.bak`。使用 `install all --force` 可为尚未在 `PATH` 中检测到的宿主一并写入配置。

### 终端预览与环境诊断

```bash
# 在终端中并排预览四大宿主的仿真渲染效果
xsl preview --all --width 110

# 全面诊断运行环境（Node.js 版本、CLAUDE_CONFIG_DIR、JJ、skills Hook、宿主检测、配置健康、字形自检与渲染耗时）
xsl doctor
```

### 安全卸载

```bash
xsl uninstall claude --dry-run
xsl uninstall all
```

卸载器会识别并保护非 `xstatusline` / `xsl` 的第三方状态栏配置与个人自定义脚本，除非显式传入 `--force`。卸载 Claude Code 时还会自动精确移除 `_tag: "xstatusline-managed"` 的受控 `skills` Hook，绝不触碰用户自己的 Hook。卸载 Codex CLI（`uninstall codex`）时会移除 `xstatusline` MCP 服务并重置 `[tui] status_line_provider`，同时保留 `[features] tui_extensions_statusline = true` 以免影响其他 Codex TUI 扩展。

---

<a id="交互式-tui"></a>
## ◈ 交互式配置界面

在交互式终端直接运行 `xsl`（或 `xstatusline`、`xsl tui`、`xsl config`），即可启动懒加载 Ink 配置界面：

- **顶部粘性多宿主实时预览**：按 `Tab` 或 `1`–`4` 在 **Claude Code / Antigravity (`agy`) / Grok / Codex** 之间实时切换预览；按 `v` 展开**四宿主同屏对比模式**；按 `w` 循环模拟终端宽度（`Auto → 120 → 80 → 60`）即时检验窄屏截断效果。
- **按宿主覆盖作用域（Harness Override Scope）**：进入 `🔀 Harness Overrides` 选中任意宿主后，顶部切换为对应徽标的作用域标识（`[✻ Claude Override]`、`[✦ AGY Override]`、`[⊘ Grok Override]`、`[❖ Codex Override]`），随后直接复用同一套 **Edit Lines / Edit Colors / Powerline & Themes / Terminal Options / Scope Overrides** 编辑器，未设置的字段自动继承 Global 配置；按 `r` 可随时将单个字段重置回 Global 继承。
- **OKLab 渐变色、括号淡化与数字格式化**：在 **Edit Colors** 中按 `g` 打开 **OKLab 渐变选择器**（15 套预设或自定义 Hex 色标），按 `d` 循环切换 `dim`（`off → whole → parens`）；在 **Global / Scope Overrides** 中切换 **Minimalist Mode**、**Padding Side**、**Inherit Separator Colors**、按类型编辑 **Number Formatting**，或在 **Override Foreground** 上按 `g` 设置整行连续渐变；在 **Edit Widgets** 中按 `.` 快速切换单组件数字格式，按 `x` 切换 `excludeFromAutoAlign`。
- **实时同步的 75 组件选项与缓存 TTL**：在 `WidgetConfigModal` 中修改组件选项（含自定义 `glyph`、`effort` 括号与分级着色、`cache-io`、`spend-limit`、`quota-timer` 窗口/指标/时间格式、`model-quota` 等）时顶部预览即时刷新，按 `Esc` 保留更改并关闭（`quota-timer` 的 `timezone`/`locale` 等进阶选项可直接通过 `settings.json` 配置）；在 **Terminal Options** 中可直接调整 `Git Cache TTL`、`Custom Cmd Cache TTL` 与 `Width Cache TTL`。
- **安全安装中心与宿主参数管理**：进入 `🔌 Install & Manage Harnesses` 一览四大 CLI 的检测版本与 Hook 状态，编辑各宿主运行参数（Claude `refreshInterval` / `hideVimModeIndicator` / `skills` Hook 同步、AGY `stack_with_default`、Grok `refresh_interval`），切换调用方式（`global` / `npx` / `local`）、在落盘前弹窗核对完整 Diff、按 `A` 一键安装全部已检测到但尚未安装的宿主、运行 `🩺 Doctor` 诊断，或导入 `ccstatusline` 配置（`I`）。
- **配置导出、分享码、合并导入与损坏恢复**：在主菜单进入 `📦 Export / Import Config`，可导出 JSON 或紧凑 `xsl1:...` 分享码（提供 `🔒 Strip Custom Commands` 一键脱敏）；支持从文件、剪贴板或粘贴内容导入（自动识别原生 JSON、`xsl1:...`、`ccstatusline` v1–v4），并可自由选择 **Replace All（全量替换）** 或 **Merge（合并导入）** 查看变更摘要，遇到 `custom-command` 自动弹出安全审查弹窗。若启动时检测到磁盘 `settings.json` 损坏，顶部将显示恢复横幅，并在 `Ctrl+S` 保存前弹出二次确认（同时生成 `.bak` 备份），杜绝误覆写。
- **输入态防误触锁**：在搜索框、自定义文本、路径/粘贴输入弹窗或 `#RRGGBB` 十六进制输入框中输入文字时，单键导航热键（`j`/`k`/`Tab`/`v`/`w`/`1–4`）会自动暂停，避免打字误触发。

### 快捷键速查

| 作用域 | 按键 | 功能说明 |
| :--- | :--- | :--- |
| **全局** *（非文本输入态）* | `Tab` / `1`–`4` | 切换顶部实时预览宿主（`Claude` / `AGY` / `Grok` / `Codex`） |
| **全局** *（非文本输入态）* | `v` | 切换单宿主预览 / 四宿主同屏对比模式 |
| **全局** *（非文本输入态）* | `w` | 循环模拟终端预览宽度（`Auto → 120 → 80 → 60`） |
| **全局** | `Ctrl+S` | 立即保存配置至 `settings.json`（覆盖损坏文件前弹窗确认；导入/恢复保存自动创建 `.bak` 备份） |
| **全局** | `Ctrl+C` | 安全退出（存在未保存修改时弹出确认框，取消后保留当前编辑状态） |
| **通用菜单与列表** | `↑` / `↓` 或 `j` / `k` | 上下移动选中项 |
| **通用菜单与列表** | `Enter` / `Esc` | 确认进入 / 返回上一级（在宿主覆盖主菜单按 `Esc` 返回 Global 作用域） |
| **行列表 (`LineSelector`)** | `Shift+↑/↓` 或 `K` / `J` | 上下调整行顺序 |
| **行列表 (`LineSelector`)** | `Enter` / `c` | 编辑行内 Widget（`ItemsEditor`）/ 跳转编辑该行配色（`ColorMenu`，按 `Esc` 返回本页） |
| **行列表 (`LineSelector`)** | `a` / `d` | 新增一行 / 删除当前行（删除非空行时弹出确认框；至少保留 1 行） |
| **行内编辑器 (`ItemsEditor`)** | `Enter` → `↑`/`↓`（`j`/`k`）→ `Enter`/`Esc`/`Space` | 抓取当前 Widget、调整位置并放下（也支持 `Shift+↑/↓` 或 `K`/`J` 直接移动） |
| **行内编辑器 (`ItemsEditor`)** | `←` / `→` | 原地轮换 Widget 类型 |
| **行内编辑器 (`ItemsEditor`)** | `a` / `c` / `d` | 打开可搜索 `WidgetPicker` 添加 Widget（空行按 `Enter` 亦可添加）/ 复制当前 Widget 到下方 / 删除当前 Widget |
| **行内编辑器 (`ItemsEditor`)** | `m` / `r` / `e` | 切换合并模式（`off → merge → merge-no-pad`）/ 切换 `rawValue` / 打开实时同步的 `WidgetConfigModal` |
| **行内编辑器 (`ItemsEditor`)** | `x` / `.` | 切换 `excludeFromAutoAlign`（开启 Powerline `autoAlign` 时生效）/ 轮换单组件 `numberFormat`（`precise → compact → whole`） |
| **组件选择器 (`WidgetPicker`)** | 直接键入 / `Tab` / `Shift+Tab` | 实时搜索过滤全部 75 个组件 / 正向或反向切换分类标签 |
| **属性配置弹窗 (`WidgetConfigModal`)** | `↑`/`↓` · `←`/`→`/`Space`/`Enter` · `Esc` | 切换字段 · 开关布尔项 / 轮换枚举 / 插入快捷 Emoji · 保留更改并关闭 |
| **配色编辑器 (`ColorMenu`)** | `←` / `→` · `f` / `b` / `d` | 切换预设色 · 切换前景/背景目标 / 切换粗体 / 轮换 `dim`（`off → whole → parens`） |
| **配色编辑器 (`ColorMenu`)** | `a` / `h` / `g` | 打开 ANSI 256 色网格（`↑↓←→`/`hjkl` 移动，`Enter` 确认）/ 输入 `#RRGGBB` Hex / 打开 **OKLab 渐变选择器** |
| **配色编辑器 (`ColorMenu`)** | `c` / `r` / `[` `]` | 复制当前主题色到本行 / 重置单个 Widget 配色 / 切换编辑行 |
| **主菜单 / 终端选项** | `u` | 打开 **Update Manager** 更新弹窗（`UpdateModal`），检查或安装 `xstatusline` 更新 |
| **Powerline / 终端 / 全局覆盖** | `←`/`→`/`Space`/`Enter` · `a`/`h`/`g` · `r` | 调整选项（含 `Minimalist Mode`、`Padding Side`、`Inherit Separator Colors`、`Number Formatting`、缓存 TTL、Codex 选项）· ANSI 256 / Hex / 渐变取色（全局 FG/BG）· 清除颜色或重置回 Global |
| **宿主覆盖菜单 (`HarnessOverridesMenu`)** | `Enter` / `r` / `g` | 进入选中宿主覆盖作用域 / 重置选中宿主全部覆盖 / 返回 Global 作用域 |
| **安装管理中心 (`InstallMenu`)** | `←` / `→` | 切换命令调用方式（`global` / `npx` / `local`） |
| **安装管理中心 (`InstallMenu`)** | `Enter` / `A` | 弹窗确认 Diff 并安装或卸载选中宿主 / 一键安装全部已检测但未安装的宿主（`Enter`/`y` 确认，`Esc`/`n` 取消） |
| **安装管理中心 (`InstallMenu`)** | `P` / `H` / `I` / `D` | 编辑宿主参数 / 同步 Claude `skills` Hook / 导入 `ccstatusline` 配置 / 打开 `Doctor` 环境诊断 |
| **导出与导入 (`TransferMenu`)** | `Enter` · `←`/`→`/`Space` · `m` | 执行选中的导出/导入操作 · 切换 `Strip Custom Commands` 开关 · 切换导入模式（**Replace All** 与 **Merge**） |
| **文本输入弹窗 (`TextInputModal`)** | `Enter` / `Ctrl+U` / `Esc` | 提交文件路径或粘贴的分享码/JSON / 清空输入 / 取消 |
| **导入安全审查弹窗 (`ImportSecurityModal`)** | `↑`/`↓`（`j`/`k`）+ `Enter` · `V` · `S` / `A` / `Esc` | 审查检测到的 `custom-command` · 展开/折叠全部命令（`V`）· 剥离并加载（`S`）/ 信任并保留（`A`）/ 取消（`Esc`） |

---

<a id="内置-widget"></a>
## ◈ 内置组件（75）

图例：**🟢 原生字段**（宿主 CLI 直接下发） · **🔵 按需增强**（通过带缓存的本地 Git/JJ / Transcript / Claude 分层配置 / `--hook` / PR+CI / 额度增强器或有状态 Codex MCP 追踪器补齐，未配置时 0ms / 0 I/O） · **⚫ 自动隐藏**（无数据时自动省略且不留残余分隔符）。

> **首轮零基线说明**：宿主兼容（`🟢`/`🔵`）的指标类 Widget（`context-bar`、`context-percentage`、`context-usable`、`context-length`、`tokens-input`、`tokens-output`、`tokens-cached`、`tokens-total`、`token-speed`、`cache-rate`、`cache-timer`、`cache-misses`、`session-cost`、`cost-rate`、`session-clock`、`api-duration`）在首轮完成前会以暗色零基线占位以防止状态栏抖动。在任意组件上设置 `"hideWhenZero": true` 即可在产生非零数据前自动隐藏。

### 宿主与会话状态（28）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `harness` | Harness Badge | 当前宿主 CLI 徽标（`✻ CLAUDE`、`✦ AGY`、`⊘ GROK`、`❖ CODEX`） | 🟢 | 🟢 | 🟢 | 🟢 | `style`: `badge` \| `compact` \| `icon` \| `full` |
| `session-clock` | Session Clock | 会话累计耗时（`12m 34s`；Codex 由有状态 MCP 追踪器提供） | 🟢 | 🔵 | 🟢 | 🔵 | `hideWhenZero` (`false`), `rawValue` |
| `api-duration` | API Duration | 累计 API 请求耗时与占比（`API 2m 26s (18%)`） | 🟢 | 🔵 | 🟢 | ⚫ | `showRatio` (`true`), `hideWhenZero` (`false`) |
| `turn-timer` | Turn Timer | 当前轮次实时耗时，支持亚秒级精度（`1.4s`；Grok 原生 / Codex MCP 追踪） | ⚫ | ⚫ | 🟢 | 🔵 | `rawValue` |
| `turn-count` | Turn Count | 会话交互轮次与上下文压缩次数（`8 turns` / `8t · 1c`；Codex 由 MCP 追踪） | 🔵 | 🔵 | 🔵 | 🔵 | `showCompactions` (`true`), `hideWhenZero` (`true`) |
| `session-name` | Session Name | 当前对话 / Thread 标题 | 🟢 | 🟢 | 🟢 | 🟢 | `maxLength`（默认 `24`） |
| `session-id` | Session ID | 当前会话 / Thread ID（支持截断或完整显示） | 🟢 | 🟢 | 🟢 | 🟢 | `length`（默认 `8` \| `full`）, `rawValue` |
| `agent-state` | Agent State | Agent 实时运行态（`thinking`、`working`、`tool_use`、`reviewing`、`authenticating`、`initializing`、`error`、`idle`） | ⚫ | 🟢 | ⚫ | 🟢 | `showIcon` (`true`), `hideStates` |
| `active-agent` | Active Agent | 当前具名 Agent / 角色（Claude `--agent` / AGY `agent.name`） | 🟢 | 🟢 | ⚫ | ⚫ | `showIcon` (`true`), `rawValue` |
| `subagents` | Subagents | 运行中/总子 Agent 数与可选角色摘要（`2/3 agents`） | ⚫ | 🟢 | ⚫ | ⚫ | `showRoles` (`false`), `hideWhenZero` (`true`), `showIcon` |
| `artifacts` | Artifacts | 会话产物计数（Antigravity CLI `artifact_count`） | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `rawValue` |
| `background-tasks` | Background Tasks | 活跃后台任务计数（Antigravity CLI `task_count`） | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `rawValue` |
| `pending-input` | Queued Inputs | 排队等待 Agent 处理的用户输入数（Antigravity CLI `pending_input_count`） | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `rawValue` |
| `sandbox` | Sandbox Status | 执行沙箱状态或权限档位（`sandbox` / `unsandboxed`；Claude 读取分层配置） | 🔵 | 🟢 | ⚫ | 🟢 | `style`: `text` \| `badge` \| `profile`, `hideWhenOff` (`false`), `showNetwork` (`false`), `showFs` (`false`), `showIcon` |
| `cycle-mode` | Cycle / Approval Mode | Agent 执行模式（AGY `Auto`/`Plan`/`Accept Edits`）或 Codex 审批策略与审查者 | ⚫ | 🟢 | ⚫ | 🟢 | `style`: `text` \| `badge`, `showReviewer` (`false`) |
| `output-style` | Output Style | Claude Code 输出风格（默认自动隐藏 `"default"`） | 🟢 | ⚫ | ⚫ | ⚫ | `hideDefault` (`true`), `showIcon` |
| `profile` | Harness Profile | 当前 CLI 配置档位（Codex `config.profile`，默认隐藏 `"default"`） | ⚫ | ⚫ | ⚫ | 🟢 | `hideDefault` (`true`), `rawValue` |
| `thinking` | Thinking Indicator | 深度思考开启或活跃指示（`✦ think`） | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `enabled` \| `active` |
| `tool-confirmation` | Tool Confirmation Alert | 等待工具审批时的高亮醒目告警（`❗ CONFIRM`） | ⚫ | 🟢 | ⚫ | ⚫ | `label`（默认 `CONFIRM`） |
| `effort` | Reasoning Effort | 推理强度档位（`low`、`medium`、`high`、`xhigh`、`max`），支持括号包裹与分级着色 | 🟢 | 🟢 | 🟢 | 🟢 | `brackets`: `off` \| `()` \| `[]` \| `{}` \| `<>`, `levelColors`, `showIcon`, `rawValue` |
| `vim-mode` | Vim Mode | Vim 编辑模式指示（`NORMAL` / `INSERT` / `VISUAL`） | 🟢 | 🟢 | ⚫ | ⚫ | `showIcon`, `rawValue` |
| `fast-mode` | Fast Mode | 快速推理模式开启提示（`fast_mode` / Codex `service_tier: "fast"`） | 🟢 | ⚫ | ⚫ | 🟢 | `rawValue` |
| `version` | CLI Version | 宿主 CLI 版本号 | 🟢 | 🟢 | 🟢 | 🟢 | `rawValue` |
| `account` | Account & Plan | 订阅套餐层级与/或账号标识（Claude 读本地 `.claude.json`，Grok 读额度缓存） | 🔵 | 🟢 | 🔵 | 🟢 | `showPlan` (`true`), `showEmail` (`false`) |
| `skills` | Skills Activity | 通过受控 `--hook` 事件记录的当前活跃或已调用 Claude Code Skills | 🔵 | ⚫ | ⚫ | ⚫ | `mode`: `current` \| `count` \| `list`, `hideWhenEmpty` (`false`), `showIcon` |
| `voice-status` | Voice Status | 从 Claude 本地分层配置读取的语音模式状态（`voiceEnabled`） | 🔵 | ⚫ | ⚫ | ⚫ | `style`: `icon` \| `icon-text` \| `text` \| `word`, `hideWhenOff` (`false`) |
| `remote-control` | Remote Control | 从 Claude 本地分层配置读取的 Remote Control 状态 | 🔵 | ⚫ | ⚫ | ⚫ | `style`: `icon` \| `icon-text` \| `text` \| `word` \| `label-check` \| `label-mark`, `hideWhenOff` (`false`) |
| `claude-status` | Claude Service Status | `status.claude.com` 服务健康状态（5 分钟缓存、无凭据）与可选 48h 8 格色条 | 🔵 | ⚫ | ⚫ | ⚫ | `showHistory` (`false`), `clickable` (`true`), `showIcon` |

### 模型、上下文、Token 与缓存（18）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `model` | Model | 当前模型名称（可选附带推理档位） | 🟢 | 🟢 | 🟢 | 🟢 | `format`: `full` \| `compact`, `showReasoning` (`true`), `showIcon` |
| `context-bar` | Context Progress Bar | 带预警阈值变色的上下文占用进度条（支持 16 格 `line` 风格与反向填充） | 🟢 | 🟢 | 🟢 | 🟢 | `width`（默认 `10`，`line` 为 `16`）, `style`: `blocks` \| `line` \| `braille` \| `ascii` \| `dots`, `warnAt` (`70`), `dangerAt` (`85`), `showPercentage` (`false`), `invertFill` (`false`), `hideWhenZero` |
| `context-percentage` | Context Percentage | 上下文已用或剩余百分比 | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `used` \| `remaining`, `warnAt` (`70`), `dangerAt` (`85`), `hideWhenZero`, `numberFormat` |
| `context-usable` | Context Usable % | 按自动压缩阈值归一化的可用上下文占比（兼容 Claude 分层配置与 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`） | 🟢 | 🟢 | 🟢 | 🟢 | `threshold` (`auto`), `warnAt` (`70`), `dangerAt` (`85`), `hideWhenZero`, `numberFormat` |
| `context-length` | Context Length | 已用 / 上限 Token 数（如 `84.2k/200k`） | 🟢 | 🟢 | 🟢 | 🟢 | `showMax` (`true`), `warnAt` (`70`), `dangerAt` (`85`), `showIcon`, `hideWhenZero`, `numberFormat` |
| `context-window` | Context Window Size | 模型最大上下文窗口容量（如 `200k`、`1M`；支持环境变量覆盖与 `[1m]` 推断） | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`false`), `numberFormat`, `rawValue` |
| `exceeds-200k` | >200k Alert | 上下文超过 200k Token 时的高可见度告警徽标 | 🟢 | 🟢 | ⚫ | ⚫ | `style`: `badge` \| `text`, `rawValue` |
| `compaction-count` | Compaction Counter | 基于 Transcript `compact_boundary` 解析的压缩次数、触发类型与回收 Token 数 | 🔵 | 🔵 | 🔵 | ⚫ | `metric`: `count` \| `auto` \| `manual` \| `unknown` \| `reclaimed`, `showTriggers` (`false`), `showReclaimed` (`false`), `hideWhenZero` (`true`) |
| `tokens-input` | Input Tokens | 会话输入 Token，含缓存（非缓存输入 + 缓存读取 + 缓存写入，满足 `in + out = tot`）并包含 subagent：Claude Code 2.1+ / AGY 汇总主会话与 subagent transcript，Codex 在原生线程总量上加上子线程 rollout，Grok 原生账本已包含 subagent | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `numberFormat`, `rawValue` |
| `tokens-output` | Output Tokens | 会话输出 Token，含 subagent（Claude Code / AGY transcript、Codex 子线程 rollout、Grok 原生账本） | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `numberFormat`, `rawValue` |
| `tokens-cached` | Cached Tokens | Prompt Cache 读写命中 Token 计数（`💾 12.4k`） | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`true`), `hideWhenZero`, `numberFormat`, `rawValue` |
| `tokens-total` | Total Tokens | 会话总 Token（含缓存的输入 + 输出），含 subagent | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`false`), `hideWhenZero`, `numberFormat`, `rawValue` |
| `token-speed` | Token Speed | Token 吞吐率（`⚡ 48.2 tok/s`，支持 API 耗时 / Transcript 滚动窗口 / Codex MCP 增量） | 🟢 | 🔵 | 🟢 | 🔵 | `mode`: `output` \| `input` \| `total`, `style`: `default` \| `compact`, `precision` (`1`), `windowSeconds` (`0–3600`), `showIcon` (`true`), `hideWhenZero`, `numberFormat` |
| `cache-rate` | Cache Hit Rate | 精确按各宿主语义计算的 Prompt Cache 命中率（`🔥 93% (4m)` / `🧊 74%`） | 🟢 | 🟢 | 🟢 | 🟢 | `scope`: `session` \| `turn`, `showTtl` (`true`), `showMisses` (`false`), `showIcon` (`true`), `hideWhenZero`, `numberFormat` |
| `cache-timer` | Cache Warm/Cold Timer | Prompt Cache 温/冷状态与剩余 TTL（兼容数字及 `"5m"`/`"1h"` 与 Transcript 锚点降级） | 🟢 | ⚫ | ⚫ | ⚫ | `showRecacheCost` (`false`), `showTtl`, `fallbackTtl`, `hideWhenZero` |
| `cache-io` | Cache Read / Write | Prompt Cache 读/写 Token 量及可选输入占比（`R:60k W:9.2k (71%)`） | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `both` \| `read` \| `write`, `scope`: `turn` \| `session`, `showShare` (`true`), `hideWhenZero` (`true`), `showIcon` (`true`), `numberFormat` |
| `cache-misses` | Cache Misses | Prompt Cache 未命中比、重建 Token 开销或冷重建估算（Claude Code） | 🟢 | ⚫ | ⚫ | ⚫ | `mode`: `ratio` \| `tokens` \| `if-cold` \| `summary`, `hideWhenZero` (`false`), `showIcon` |
| `last-cache-miss` | Last Cache Miss | 最近一次缓存失效的相对时间与原因（`3m ago, tools changed (+2)`） | 🟢 | ⚫ | ⚫ | ⚫ | `showIcon` (`false`), `rawValue` |

### 费用与额度（10）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `session-cost` | Session Cost | 会话累计美元费用（估算值自动带 `~` 前缀，可选展示子 Agent 费用） | 🟢 | 🟢 | 🟢 | 🟢 | `precision` (`2`), `showSubagent` (`false`), `hideWhenZero`, `numberFormat` |
| `cost-rate` | Cost Burn Rate | 会话消耗速率（`$2.14/hr`，支持按总时长或 API 活跃耗时计算；不足 10s 显示暗色 `$0.00/hr` 基线） | 🟢 | 🔵 | 🟢 | ⚫ | `precision` (`2`), `basis`: `clock` \| `api`, `hideWhenZero` (`false`), `numberFormat` |
| `lines-changed` | Lines Changed | 会话代码增删行数统计（`+42 -11`） | 🟢 | ⚫ | ⚫ | ⚫ | `showIcon` |
| `rate-limit-5h` | Rate Limit (5h) | 5 小时滚动限额，支持节奏指示（`⇡`/`⇣`/`=`）、30 分钟滚动预测、触顶 ETA、时间游标（`▏`）与重置倒计时 | 🟢 | 🟢 | ⚫ | 🟢 | `mode`: `used` \| `remaining`, `showReset` (`true`), `showPace`, `showForecast`, `showLimitEta`, `showBar`, `style`（含 `line`）, `invertFill`, `showTimeCursor`, `warnAt` (`70`), `dangerAt` (`90`) |
| `rate-limit-weekly` | Rate Limit (Weekly) | 7 天 / 每周 / Grok 套餐限额，支持节奏指示、预测、触顶 ETA、时间游标（`▏`）与重置倒计时 | 🟢 | 🟢 | 🔵 | 🟢 | `mode`: `used` \| `remaining`, `showReset` (`true`), `showPace`, `showForecast`, `showLimitEta`, `showBar`, `style`（含 `line`）, `invertFill`, `showTimeCursor`, `warnAt` (`70`), `dangerAt` (`90`) |
| `spend-limit` | Spend Limit / Overage | 支出上限或按需超额使用率与美元金额（Claude `spend_limit` / Grok `on-demand`） | 🟢 | ⚫ | 🔵 | ⚫ | `mode`: `both` \| `usage` \| `amount`, `direction`: `used` \| `remaining`, `showBar`, `showReset`, `hideWhenZero`, `warnAt` (`70`), `dangerAt` (`90`) |
| `model-quota` | Model-Scoped Quota | 按模型或命名桶展示限额（Claude 原生 Sonnet/Opus、AGY 多模型桶、Codex `rate_limits[]`） | 🟢 | 🟢 | ⚫ | 🟢 | `bucket`: `auto` \| `sonnet` \| `opus` \| `<key>`, `direction`: `used` \| `remaining`, `showReset` (`true`), `showBar`, `warnAt` (`70`), `dangerAt` (`90`) |
| `quota-timer` | Quota Timer & Forecast | 配额窗口倒计时、已用时长、本地化重置时刻/日期、触顶倒计时（`limit in 1h13m`）或窗口终值预测 | 🟢 | 🟢 | 🔵 | 🟢 | `window`: `5h` \| `weekly`, `metric`: `reset` \| `elapsed` \| `limit-eta` \| `forecast`, `showDate` (`false`), `timeFormat`: `24h` \| `12h`, `timezone`, `locale`, `hoursOnly` (`false`), `showBar`, `invertFill` |
| `banked-resets` | Banked Resets | Antigravity 存储的额度重置次数与可领取数量（`↻ 3 (1 ready)`） | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `showExpiry` (`false`) |
| `ai-credits` | AI Credits | 剩余 AI 积分（AGY）或已消耗积分（Codex）（`480 cr`） | ⚫ | 🟢 | ⚫ | 🟢 | `lowThreshold` (`20`), `hideWhenZero` (`false`) |

### 工作区与 Git（12）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `cwd` | Working Directory | 当前工作目录路径，支持分段限制与 OSC 8 编辑器可点击超链接 | 🟢 | 🟢 | 🟢 | 🟢 | `format`: `fish` \| `basename` \| `full`, `segments` (`1–20`), `clickable`: `false` \| `true` \| `file` \| `vscode` \| `cursor` \| `zed`, `glyph` |
| `added-dirs` | Added Directories | Claude Code 会话中额外挂载的工作区目录数（`+2 dirs`） | 🟢 | ⚫ | ⚫ | ⚫ | `hideWhenZero` (`true`), `showIcon` (`false`) |
| `git-root-dir` | Repo Root Dir | Git / Jujutsu 仓库根目录名，支持可点击编辑器链接 | 🔵 | 🔵 | 🟢 | 🔵 | `clickable`: `false` \| `true` \| `file` \| `vscode` \| `cursor` \| `zed`, `showIcon` (`true`) |
| `git-branch` | Git Branch | 当前 Git 分支、detached HEAD `(sha)` 或 Jujutsu bookmarks，支持 fish 缩写与直达链接 | 🔵 | 🟢 | 🟢 | 🔵 | `showIcon` (`true`), `fishStyle` (`false`), `clickable` (`false`) |
| `git-changes` | Git Changes | 脏状态 `*`、合并冲突 `!N`、领先/落后 `↑↓`、`+ins -del` 统计，或单项拆分过滤（兼容 Git & JJ） | 🔵 | 🔵 | 🔵 | 🔵 | `part`: `all` \| `status` \| `insertions` \| `deletions` \| `staged` \| `unstaged` \| `untracked` \| `conflicts` \| `ahead-behind`, `showAheadBehind` (`true`), `showDiffStat` (`true`), `showCounts` (`false`), `showClean` (`false`), `untrackedFiles`: `auto` \| `normal` \| `no` (`auto`) |
| `git-sha` | Git Commit SHA | 当前 Git HEAD 短哈希或完整提交哈希 | 🔵 | 🔵 | 🔵 | 🔵 | `length`（默认 `7` \| `full`）, `showIcon` (`true`) |
| `git-worktree` | Git Worktree | 关联 Git Worktree（或 JJ workspace）名称、模式标记、分支或原分支 | 🟢 | 🔵 | 🟢 | 🔵 | `mode`: `name` \| `mode` \| `branch` \| `original-branch`, `fishStyle` (`false`), `rawValue` |
| `git-remote` | Git Remote | 远程仓库 `owner/repo`、`owner` 或 `repo` 及可点击 HTTPS 链接（`dev/xstatusline`） | 🟢 | 🔵 | 🟢 | 🔵 | `format`: `owner/repo` \| `owner` \| `repo`, `ownerOnlyIfFork` (`false`), `clickable` (`true`), `showIcon` |
| `pr-status` | PR / MR Status | 当前分支 GitHub PR `#142 ✓` 或 GitLab `MR #142 ✓`（按需惰性缓存查询 `gh`/`glab`，未启用零开销） | 🟢 | 🔵 | 🔵 | 🔵 | `showDraft` (`true`), `showReview` (`true`), `showTitle` (`false`), `clickable` (`true`), `showIcon` |
| `git-ci-status` | PR / MR CI Checks | 复用 `gh`/`glab` 评审查询的 CI 检查汇总（`✗1 ●1 ✓5`），零额外子进程 | 🔵 | 🔵 | 🔵 | 🔵 | `hideWhenEmpty` (`true`), `clickable` (`false`) |
| `git-fork` | Upstream / Fork | Fork 标识或上游仓库 `owner/repo` 及可点击 HTTPS 链接（基于 `upstream` remote） | 🔵 | 🔵 | 🔵 | 🔵 | `mode`: `badge` \| `upstream-owner` \| `upstream-repo` \| `upstream-owner/repo`, `clickable` (`true`), `showIcon` |
| `vcs-revision` | JJ / VCS Revision | Jujutsu (`jj`) 短 Change ID 与可选提交首行描述，或回退 Git Commit SHA | 🔵 | 🔵 | 🔵 | 🔵 | `showDescription` (`false`), `maxLength` (`32`), `showIcon` (`true`) |

### 系统、布局与自定义（7）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `free-memory` | System Memory | 宿主机内存遥测（`free` / `used` / `percent` / `ratio`），带阈值变色 | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `free` \| `used` \| `percent` \| `ratio`, `warnAt` (`80`), `dangerAt` (`92`), `showIcon` (`true`), `numberFormat` |
| `terminal-width` | Terminal Width | 当前状态栏可用终端列宽（`120 cols`） | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`false`), `rawValue` |
| `separator` | Separator | 相邻 Widget 间的静态分隔符（开启 `inheritSeparatorColors` 时继承前项色彩） | 🟢 | 🟢 | 🟢 | 🟢 | `character`（默认沿用 `defaultSeparator`） |
| `flex-separator` | Flex Separator | 弹性空白伸缩器，将后续组件推向右侧对齐 | 🟢 | 🟢 | 🟢 | 🟢 | 由全局 `flexMode` 控制 |
| `custom-text` | Custom Text | 静态自定义文字或 Emoji 片段 | 🟢 | 🟢 | 🟢 | 🟢 | `text` |
| `custom-command` | Custom Command | 执行自定义 Shell 命令（POSIX 使用 `sh -c`，Windows 使用 `cmd.exe /d /s /c`；支持超时终止、传入 `NormalizedStatusContext` stdin JSON 与 TTL 缓存） | 🟢 | 🟢 | 🟢 | 🟢 | `command`, `timeoutMs` (`1000`), `preserveColors`, `maxWidth`, `metadata.passStdin` (`true`), `metadata.cacheTtlSec` |
| `link` | Hyperlink | 静态可点击 OSC 8 超链接（仅放行 `http`/`https`/`file`/`vscode`/`cursor`/`zed` 安全协议） | 🟢 | 🟢 | 🟢 | 🟢 | `url`, `text`, `showIcon` (`true`) |

---

## ◈ 主题、渐变色、Powerline 与图标

- **11 套精选内置主题** *（全部遵循 WCAG AA `>= 4.5:1` 对比度校准）*：
  `catppuccin-mocha` *（默认）*、`tokyo-night`、`nord`、`nord-aurora`、`dracula`、`gruvbox`、`monokai`、`solarized`、`one-dark`、`default`、`minimal`
- **OKLab 感知均匀前景渐变**：
  在单个组件 `fg` 或全局/按宿主 `globalFg` 上配置即可实现单组件或整行连续渐变：
  - **15 套命名预设（`gradient:<name>`）**：`atlas`、`cristal`、`teen`、`mind`、`morning`、`vice`、`passion`、`fruit`、`instagram`、`retro`、`summer`、`rainbow`、`pastel`、`aurora`、`solar`
  - **自定义 Hex 色标**：短横线格式（`gradient:38bdf8-818cf8-f472b6`）或逗号格式（`gradient:hex:38bdf8,#818cf8,#f472b6`）
  - 支持真彩色与 256 色平滑过渡，在 16 色/无色终端优雅降级，Powerline 模式下完整保留胶囊背景与箭头对比度；在 Codex CLI UI Tree 下按胶囊水平位置采样 OKLab 单色 Hex，严格满足 `<= 256` 节点限制。
- **5 种 Powerline 分隔字形**：`arrow`（`` / ``）、`round`（`` / ``）、`slant`（`` / ``）、`thin`（`` / ``）、`none` *（纯色胶囊模式，无需 Nerd Font）*
- **5 种图标风格（`iconStyle`）**：
  - `emoji+nerd` *（默认）* —— 表现力丰富的 Emoji 搭配 Git/Vim 专用 Nerd Font 字形
  - `emoji` —— 无需安装 Nerd Font，在 macOS Terminal、Warp、Ghostty、iTerm2、Kitty、Windows Terminal 上开箱即美
  - `nerd` —— 纯 Nerd Font 图标体系
  - `text` —— 纯 ASCII 文本标签（`CC`、`AGY`、`GK`、`CDX`、`mdl`、`git`）
  - `none` —— 极简纯文字无图标

---

<a id="cli-参考"></a><a id="cli-子命令参考"></a>
## ◈ CLI 子命令参考

```bash
# 默认入口路由：
xsl                                   # 在交互式 TTY 终端启动 TUI 配置界面
cat payload.json | xsl                # 管道热路径渲染（自动嗅探识别宿主）
cat payload.json | xsl --harness agy  # 指定宿主渲染（claude | agy | grok | codex | generic）
cat hook.json | xsl --hook            # 静默记录 Claude Code Hook 事件（0 字节 stdout，退出码 0）

# 全局参数：
xsl -h | --help | help [subcommand]   # 查看总帮助或指定子命令帮助
xsl -v | --version                    # 输出 CLI 版本号
xsl --hook                            # `xsl hook` 的快捷别名
```

| 子命令 | 说明与参数 |
| :--- | :--- |
| `tui` / `config` | 启动交互式 Ink TUI 配置界面。参数：`--config <文件>`、`--home <目录>` |
| `render` *（或管道输入）* | 解析 stdin JSON 并输出渲染后的状态栏（在默认管道入口收到 Claude `PreToolUse`/`UserPromptSubmit` Hook JSON 时自动静默分流记录，不误渲染状态栏）。参数：`--harness <id>`（支持别名 `claude-code`、`cc`、`antigravity`）、`--format <ansi\|plain\|json>`、`--plain`、`--json`、`--width <列数>`、`--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`、`--config <文件>`、`--no-enrich`（`--skip-enrichers`） |
| `hook` / `--hook` | 静默接收 Claude Code Hook stdin JSON（`PreToolUse` Skill / `UserPromptSubmit`）：严格校验 `session_id` 防路径穿越，原子写入私有缓存（`0o600`），输出 0 字节 stdout 并恒定退出码 `0`。 |
| `install [target]` | 安装至 `claude \| agy \| grok \| codex \| all`（省略目标输出宿主检测表，也可单独执行 `install --sync-hooks`）。参数：`--dry-run`（`-n`）、`--mode <global\|npx\|local>`、`--local-bin <路径>`、`--codex-mode <mcp\|legacy>`、`--refresh-interval <n\|off>`（Claude `1–60` 或 `off`；Grok 秒数）、`--[no-]hide-vim-indicator`（Claude）、`--[no-]stack-with-default`（AGY）、`--sync-hooks`（同步 `_tag: "xstatusline-managed"` 的 Claude `skills` Hook）、`--config <文件>`、`--force`（`-f`，在 `all` 模式下包含未检测到的宿主）、`--home <目录>`、`--json` |
| `uninstall [target]` | 安全卸载 `claude \| agy \| grok \| codex \| all`（省略目标输出宿主检测表；同步清理 `_tag: "xstatusline-managed"` 的 Claude Hook）。参数：`--dry-run`（`-n`）、`--codex-mode <mcp\|legacy>`、`--force`（`-f`，强制移除第三方自定义 Hook）、`--home <目录>`、`--json` |
| `preview [target]` | 使用内置仿真数据在终端静态预览（可选位置参数 `claude \| agy \| grok \| codex \| all`）。参数：`--all`（`-a`）、`--harness <id>`、`--width <列数>`、`--theme <主题>`、`--format <ansi\|plain\|json>`、`--plain`、`--json`、`--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`、`--config <文件>`、`--allow-custom-commands`（显式允许在预览中执行 `custom-command` Shell 命令，默认禁用） |
| `doctor` | 全面诊断 Node.js `>=20`、`CLAUDE_CONFIG_DIR`、`.jj` 仓库下 `jj` 二进制可用性、Claude `skills` Hook 同步状态、四大宿主 CLI 检测状态、损坏配置诊断（零磁盘修改）、Nerd Font/Powerline 字形自检及进程内渲染耗时基准（5 轮，`skipEnrichers`）。参数：`--json`、`--home <目录>`、`--config <文件>` |
| `capture` | 透明抓包代理模式：正常渲染状态栏的同时将真实宿主 stdin payload 记录至 `~/.config/xstatusline/captures/`（或 `--out`，权限 `0o600` 仅属主可读）以便排障。参数：`--harness <id>`、`--out <目录>`（`--out-dir`）、`--redact`、`--width <列数>`、`--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`、`--config <文件>`、`--home <目录>`、`--no-enrich`（`--skip-enrichers`） |
| `export [file]` | 将当前配置导出为标准 `settings.json` 或紧凑的 `xsl1:...` 分享码（stdout 保持纯净以便管道传输；写文件采用原子落盘，目标已存在时需传 `--force`）。参数：`-o` / `--output <文件>`（`-` 表示 stdout）、`--format <json\|code>`、`--code`、`-c` / `--clipboard`、`--compact`、`--strip-commands`、`-f` / `--force`（覆盖前创建 `.bak` 备份）、`--config <文件>` |
| `import [source]` | 从 JSON/分享码文件、`xsl1:...` 分享码、`-`（或管道 stdin）或系统剪贴板导入配置，自动识别原生 `xstatusline` JSON、`xsl1:...` 分享码与 `ccstatusline`（v1–v4）。检测到 `custom-command` 时默认拦截写盘，需显式传入 `--allow-commands` 或 `--strip-commands`。参数：`--from <auto\|xstatusline\|ccstatusline>`（默认 `auto`；`--from ccstatusline` 省略路径时默认读取 `~/.config/ccstatusline/settings.json`）、`--path <文件>`、`--code <字符串>`、`-c` / `--clipboard`、`--merge`（合并覆盖导入对象中显式存在的字段，保留本地其余设置与未触及的宿主覆盖）、`--output <文件>`（`--config <文件>`）、`--allow-commands`、`--strip-commands`、`-n` / `--dry-run`、`-f` / `--force`（覆盖前自动创建 `.bak` 备份）、`--json` |
| `update [action]` | 检查新版本（npm Registry 优先 + GitHub Releases 兜底）、执行手动更新（自动识别 `npm`/`pnpm`/`yarn`/`bun` 全局安装与干净的本地 Git 源码仓库）或管理自动更新策略。快捷子操作：`check`、`status`、`auto`（`enable`）、`notify`、`off`（`disable`）。参数：`-c` / `--check`、`--status`、`--dry-run`、`-y` / `--yes`、`-f` / `--force`、`--version <semver>`、`--channel <latest\|beta\|next>`、`--method <auto\|npm\|pnpm\|yarn\|bun\|git>`、`--source <auto\|npm\|github>`、`--registry <url>`、`--mode <notify\|auto\|off>`、`--interval <小时>`、`--set-channel <通道>`、`--config <文件>`、`--json` |
| `mcp` / `serve` | 启动面向 Codex CLI（`>=0.173.0`）的 stdio JSON-RPC 2.0 MCP 状态栏服务，支持 `settings.json` 实时热重载与按 Thread 状态化计时。参数：`--harness <codex>`、`--capture-dir <目录>`（`--capture <目录>`）、`--redact`、`--config <文件>`、`--no-enrich`（`--skip-enrichers`） |
| `help [subcommand]` | 查看全局帮助或指定子命令帮助（如 `xsl help install`）。 |

### 导出、分享码与配置迁移

```bash
# 1. 导出 / 导入标准 JSON 文件（可直接配合 --config 与 dotfiles 管理）
xsl export -o ./my-statusline.json
xsl preview --all --config ./my-statusline.json
xsl import ./my-statusline.json --dry-run
xsl import ./my-statusline.json --force              # 全量替换（写入前自动创建带时间戳的 .bak 备份）
xsl import ./my-statusline.json --merge --force      # 合并导入，保留本地其余设置与未触及的宿主覆盖

# 2. 通过紧凑的 xsl1:... 分享码分享配置
xsl export --code                                    # 将 xsl1:... 输出至纯净 stdout
xsl import "xsl1:..." --dry-run                      # 也可使用 --code "xsl1:..."

# 3. 通过系统剪贴板一键流转
xsl export --code --clipboard                        # 直接复制分享码到剪贴板
xsl import --clipboard --dry-run                     # 自动识别原生 JSON、xsl1: 与 ccstatusline v1–v4

# 4. 管道对接导出与导入（通过 `-` 或非 TTY 管道自动读取 stdin）
xsl export | xsl import - --dry-run

# 5. 安全处理 custom-command 自定义命令
xsl export --code --strip-commands --clipboard       # 分享前自动脱敏移除自定义命令
xsl import ./shared.json --strip-commands --force    # 导入时移除所有 custom-command
xsl import ./shared.json --allow-commands --force    # 审查后显式信任并保留自定义命令

# 6. 从 ccstatusline（v1–v4）迁移（支持全部非 OAuth 类组件与 v4 样式/缓存选项）
xsl import --from ccstatusline --dry-run             # 默认读取 ~/.config/ccstatusline/settings.json
xsl import --from ccstatusline --path ./ccstatusline.json --merge --force
```

> 🎨 **推荐配置与社区分享帖**：想直接导入[**作者自用的单行三栏纯文本首推配置**](https://github.com/wanghao9610/xstatusline/discussions/1#discussioncomment-20176865)，或浏览、晒出你的 `xsl1:...` 分享码？欢迎前往 [**GitHub Discussions #1**](https://github.com/wanghao9610/xstatusline/discussions/1)！

---

<a id="配置与环境变量"></a>
## ◈ 配置与环境变量

配置文件查找优先级：
1. `$XSTATUSLINE_CONFIG`（若已设置）
2. `$XDG_CONFIG_HOME/xstatusline/settings.json`（若已设置）
3. `~/.config/xstatusline/settings.json`

```json
{
  "version": 1,
  "theme": "catppuccin-mocha",
  "colorLevel": "truecolor",
  "iconStyle": "emoji+nerd",
  "defaultSeparator": " │ ",
  "defaultPadding": " ",
  "defaultPaddingSide": "both",
  "flexMode": "full-until-compact",
  "truncateMode": "smart",
  "globalBold": false,
  "minimalistMode": false,
  "inheritSeparatorColors": false,
  "numberFormat": {
    "token": { "style": "compact", "decimals": 1 },
    "cost": { "style": "precise", "decimals": 2 }
  },
  "cache": {
    "gitTtlSeconds": 2
  },
  "powerline": {
    "enabled": true,
    "style": "arrow",
    "startCap": "",
    "endCap": "",
    "autoAlign": false,
    "continueThemeAcrossLines": false
  },
  "lines": [
    [
      { "id": "1", "type": "harness", "style": "badge" },
      { "id": "2", "type": "model", "showReasoning": true, "dim": "parens" },
      { "id": "3", "type": "context-bar", "width": 10, "warnAt": 70, "dangerAt": 85, "showPercentage": false, "merge": "merge" },
      { "id": "4", "type": "context-percentage", "mode": "used" },
      { "id": "5", "type": "flex-separator" },
      { "id": "6", "type": "rate-limit-5h", "showReset": true, "dim": "parens" },
      { "id": "7", "type": "turn-timer" },
      { "id": "8", "type": "session-cost" }
    ],
    [
      { "id": "9", "type": "cwd", "format": "fish", "clickable": "vscode" },
      { "id": "10", "type": "git-branch", "merge": "merge" },
      { "id": "11", "type": "git-changes" },
      { "id": "12", "type": "agent-state" },
      { "id": "13", "type": "vim-mode" }
    ]
  ],
  "overrides": {
    "codex": {
      "powerline": { "enabled": false },
      "maxLines": 1,
      "codex": { "mode": "mcp", "compact": false, "maxItems": 8 }
    },
    "agy": {
      "theme": "one-dark"
    }
  }
}
```

### 配置项参考

- **顶层与按宿主覆盖字段**（`overrides.claude | agy | grok | codex | generic`）：
  - `theme`：`catppuccin-mocha` \| `tokyo-night` \| `nord` \| `nord-aurora` \| `dracula` \| `gruvbox` \| `monokai` \| `solarized` \| `one-dark` \| `default` \| `minimal`
  - `colorLevel`：`none` \| `16` \| `256` \| `truecolor`（同时受终端色彩能力及 `NO_COLOR`/`FORCE_COLOR` 约束）
  - `iconStyle`：`emoji+nerd` \| `emoji` \| `nerd` \| `text` \| `none`
  - `defaultSeparator` / `defaultPadding` / `defaultPaddingSide`：默认分隔符、内边距（支持 `""`）及内边距方向（`both` \| `left` \| `right`）
  - `flexMode`：`full`（占满终端宽度）\| `full-minus-40`（预留 40 列，下限 60 列）\| `full-until-compact`（Claude 上下文距窗口上限不足约 60k tokens、即 Claude Code 显示 auto-compact 提示时自动收缩：200k 约 `70%`，1M 约 `94%`；无 token 数时按 `>= 70%`）
  - `truncateMode`：`smart`（先按优先级移除低优先级胶囊，再省略号截断）\| `drop` \| `ellipsis` \| `none`
  - `globalBold`、`globalFg`、`globalBg`：全局粗体与兜底前景/背景覆盖（`globalFg` 支持 `gradient:<preset>` 或 Hex 色标整行连续渐变）
  - `minimalistMode`：布尔值；全局等效强制所有组件开启 `rawValue: true`，打造极简纯数值状态栏
  - `inheritSeparatorColors`：布尔值；非 Powerline 模式下默认/手动分隔符自动继承前一个可见组件的 `fg`/`bg`
  - `numberFormat`：`{ token?, speed?, percent?, memory?, cost? }`，每项支持 `{ style?: "precise" | "compact" | "whole", decimals?: 0..6 }`（按指标类型全局覆盖，优先级高于单组件设置）
  - `cache`：`{ gitTtlSeconds?, customCommandTtlSeconds?, terminalWidthTtlSeconds? }`（`gitTtlSeconds: 0` 表示按 `.git/HEAD` 与 `.git/index` mtime 自动失效，零轮询开销）
  - `update` *（全局）*：`{ mode?: "notify" | "auto" | "off", checkIntervalHours?: 1..720, channel?: "latest" | "beta" | "next" }`（默认每 `24h` 在 `latest` 通道执行 `notify` 检查提示；也可经 `xsl update` 或 TUI 主菜单按 `u` / **Terminal Options** 调整）
  - `maxLines`：整数 `1`–`10`（全局或按宿主限制最大渲染行数）
  - `lines`：Widget 行数组（在 `overrides.<harness>.lines` 中可为指定宿主独立覆盖整套行与 Widget 布局）
  - `powerline`：`{ enabled, style, startCap, endCap, autoAlign, continueThemeAcrossLines }`
  - `codex`：`{ mode: "mcp" | "legacy", compact?: boolean, maxItems?: 1..20 }`（也可在 TUI **Terminal Options** 直接配置）
- **通用 Widget 字段**：`fg`、`bg`（支持 `#RRGGBB`、`#RGB`、`ansi256:N`、ANSI 命名色、主题语义 token 如 `accent`/`warn`/`danger`/`widgets.cwd`，`fg` 还支持 `gradient:...`）、`bold`、`dim`（`boolean` \| `"parens"`，仅淡化括号 `(...)` 内容）、`label`、`glyph`（自定义图标，空串 `""` 表示抑制）、`rawValue`、`merge`（`off` \| `merge` \| `merge-no-pad`）、`excludeFromAutoAlign`、`numberFormat`（`{ style?, decimals? }`）、`priority`（`0`–`100`）、`maxLength`、`hideWhenZero`、`hideWhenEmpty`、`hideWhenOff`、`hideDefault`、`hideStates`。

### 环境变量

| 变量名 | 作用说明 |
| :--- | :--- |
| `XSTATUSLINE_CONFIG` | 显式指定 `settings.json` 路径（最高优先级） |
| `XDG_CONFIG_HOME` | 基础配置目录（`$XDG_CONFIG_HOME/xstatusline/settings.json`） |
| `XDG_CACHE_HOME` | 私有缓存基础目录（`$XDG_CACHE_HOME/xstatusline`，默认 `~/.cache/xstatusline`，权限 `0o700`） |
| `CLAUDE_CONFIG_DIR` | 自定义 Claude Code 配置目录（覆盖 `~/.claude`，作用于 `install`、`doctor`、分层配置读取与本地预测历史隔离） |
| `XSTATUSLINE_CONTEXT_WINDOW_SIZE` | 硬性覆盖上下文窗口 Token 容量（支持 `200k`、`1M`、`1000000`；同时兼容 `CCSTATUSLINE_CONTEXT_WINDOW_SIZE`） |
| `XSTATUSLINE_CONTEXT_SIZE_FALLBACK` | 当宿主未下发 `context_window_size` 时的兜底上下文大小（同时兼容 `CCSTATUSLINE_CONTEXT_SIZE_FALLBACK`） |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | 覆盖 `context-usable` 计算所用的 Claude Code 自动压缩窗口（`100k`–`1M`） |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | 下调 `context-usable` 使用的 Claude Code 自动压缩阈值百分比（`1`–`100`，上限 `80%`） |
| `DISABLE_AUTO_COMPACT` | 设为 `1` / `true` / `yes` / `on` 时将 Claude 100% 上下文视为可用（同时兼容 `DISABLE_COMPACT`） |
| `GROK_HOME` | 自定义 Grok CLI 数据目录（`$GROK_HOME/config.toml` 与 `.usage-cache.json`） |
| `XSTATUSLINE_NO_NETWORK` | 设为 `1` / `true` / `yes` 以完全禁用**全部**联网增强器与更新检查（`grok usage --json`、`claude-status`、`pr-status`/`git-ci-status` `gh`/`glab` 查询以及 `xsl update` 检查） |
| `XSTATUSLINE_GIT_MODE` | 控制 Git 探测模式：`auto`（默认，自适应快路径 + 慢仓库后台单飞刷新）、`head-only`（零子进程，仅直读 `.git/HEAD` 与 `commondir`）或 `off`（完全跳过 Git 探测） |
| `XSTATUSLINE_NO_UPDATE_CHECK` | 设为 `1` / `true` / `yes` 以关闭自动后台更新检查（在 `CI=1` 环境下同样自动跳过） |
| `XSTATUSLINE_UPDATE_REGISTRY` | 为 `xsl update` 指定自定义 npm Registry 地址（仅允许 `https://` 或本机回环 `http://`） |
| `XSTATUSLINE_REVIEW_HOSTS` | 逗号分隔的 `pr-status` 与 `git-ci-status` 自托管/企业版 GitHub 或 GitLab 主机白名单（如 `gitlab.corp.example,github:git.internal`；默认仅精确匹配 `github.com` 与 `gitlab.com`） |
| `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY` | 共享 HTTP/HTTPS/SOCKS5 代理配置，统一服务于公开 `claude-status` 与 `xsl update` 请求（macOS 下自动读取 `scutil --proxy`） |
| `NO_COLOR` / `FORCE_COLOR` | 关闭 ANSI 颜色输出（`NO_COLOR=1`）或强制色彩等级（`0`–`3`） |
| `COLUMNS` | 显式覆盖终端列宽 |
| `TMUX` / `TMUX_PANE` | 在管道非 TTY 环境下启用 `tmux` 当前窗格宽度实时探测 |

### 隐私、安全与外部命令

- **`custom-command` 安全边界**：`custom-command` 仅从用户个人的全局配置文件（`~/.config/xstatusline/settings.json`）读取并执行，绝不加载代码仓库本地配置。TUI 实时预览、`xsl doctor` 以及未传 `--allow-custom-commands` 的 `xsl preview` 均默认禁止执行 `custom-command`。导入外部配置或分享码时全量扫描顶层 `lines` 与各宿主 `overrides`：CLI 默认拦截写盘（需显式 `--allow-commands` 或 `--strip-commands`），TUI 弹出安全审查弹窗。对外分享请使用 `--strip-commands`。
- **零 OAuth 凭证抓取承诺**：`xstatusline` **绝不**读取系统钥匙串、`~/.claude/.credentials.json` 或 `~/.grok/auth.json` 中的 OAuth Token，也**绝不**直连 AI 服务商私有配额/账单 HTTP 接口。Claude Code、Antigravity (`agy`) 与 Codex 的额度数据完全来自官方宿主推送的 `stdin` / MCP 数据及纯本地缓存（`$XDG_CACHE_HOME/xstatusline/startup/` 与 `$XDG_CACHE_HOME/xstatusline/usage-history/`，目录 `0o700`、原子文件 `0o600`）。
- **按需公开 `claude-status`（`status.claude.com`）**：仅在 Claude Code 配置了 `claude-status` 组件时通过共享代理层拉取 `https://status.claude.com/api/v2/` 公开状态与故障 JSON（**不发送任何凭据**），5 分钟缓存（失败保留 1 小时内旧缓存），严格受 `XSTATUSLINE_NO_NETWORK=1` 与 `--no-enrich` 门控。
- **受控 Claude `--hook`（`skills`）**：通过 `xsl install claude --sync-hooks`（或 TUI 安装中心）显式启用，仅当 Claude `statusLine` 由 `xstatusline`/`xsl` 管理时写入带 `_tag: "xstatusline-managed"` 标记的 `PreToolUse`（`Skill`）与 `UserPromptSubmit` 条目，安装/卸载绝不破坏第三方用户 Hook。`xsl --hook` / `xsl hook`（及管道静默分流）严格校验 `session_id` 防路径穿越（拒绝 `..`、`/`、`\` 与控制字符），原子写入 `0o600` 哈希缓存，零 stdout 输出并退出 `0`。
- **Grok 额度增强**：在 Grok 下配置了额度/支出/账号组件（`rate-limit-5h`、`rate-limit-weekly`、`spend-limit`、`quota-timer`、`account`）时，仅调用官方 `grok usage --json` CLI 并将结果缓存在 `~/.grok/.usage-cache.json`（TTL 300 秒）；绝不读取 `~/.grok/auth.json` 或直连内部账单 HTTP 接口。设 `XSTATUSLINE_NO_NETWORK=1`、传 `--no-enrich` 或移除相关组件即可完全关闭。
- **按需 `pr-status` 与 `git-ci-status` 查询**：默认布局未启用。手动添加后读取 `~/.ssh/config` 解析 SSH 别名，默认仅针对精确匹配的 `github.com` 与 `gitlab.com` 调用 `gh`（含 `statusCheckRollup`）/ `glab`（含 `head_pipeline`），`git-ci-status` 复用结果零额外子进程。自托管主机需经 `XSTATUSLINE_REVIEW_HOSTS` 显式放行，受 `XSTATUSLINE_NO_NETWORK=1` 与 `--no-enrich` 控制。
- **只读本地增强器与损坏配置保护**：Git、Jujutsu（`jj --ignore-working-copy --no-pager --color never`）与 Transcript 增强器仅使用参数数组调用（`execFile`，无 Shell 拼接）且绝不修改工作区；Claude 分层配置读取严格本地有界（`<= 2 MiB`）；Codex MCP 服务可能调用本地 `ps`/`lsof`/`stty`/`tmux`（`--no-enrich` 可跳过全部增强与探测）。损坏的 `settings.json` 绝不会被自动覆写；运行时缓存采用 `0o700`/`0o600` 原子写入，宿主编辑自动创建时间戳 `.bak` 备份。完整安全说明请参阅 [`SECURITY.md`](./SECURITY.md)。

---

<a id="排障与诊断"></a>
## ◈ 排障与诊断

- **优先运行 `xsl doctor`**：一键检查 Node.js `>=20`、`CLAUDE_CONFIG_DIR`、`.jj` 仓库下 `jj` 命令、Claude `skills` Hook 同步状态、配置文件健康度、四大宿主 CLI 检测状态与版本、Powerline/Nerd Font 字形展示以及进程内渲染管线耗时（可加 `--json` 输出结构化报告）。
- **状态栏出现 `[! config error]`**：表示你的 `settings.json` 存在 JSON 语法或 Schema 校验错误。`xstatusline` 不会修改磁盘原文件，并已自动降级到安全默认布局。请运行 `xsl doctor` 查看具体报错行/字段，手动修复或在 `xsl` TUI 中确认保存（保存前会自动备份 `.bak`）。
- **`skills` 组件始终显示 `none`**：请运行 `xsl install claude --sync-hooks`（或查看 `xsl doctor` 提示）将受控 `_tag: "xstatusline-managed"` 的 `PreToolUse` / `UserPromptSubmit` Hook 同步至 Claude `settings.json`。
- **图标乱码或显示 `[?]` 方块**：安装任意 [Nerd Font](https://www.nerdfonts.com/) 并在终端启用；或在 `xsl` → **Powerline & Themes** 中将 `Icon Style` 设为 `emoji`（或 `text`），并将 `Separator Style` 设为 `none`（纯色胶囊）或关闭 `Powerline Mode`。
- **安全抓取宿主真实 payload 排障**：临时将宿主命令指向 `xsl capture --redact`（默认保存至 `~/.config/xstatusline/captures/`，可用 `--out <目录>` 指定），或向 Codex MCP 传入 `xsl mcp --harness codex --capture-dir ./captures --redact`（保存至 `./captures`）。落盘前会自动脱敏邮箱、Home 路径与凭据，并以 `0o600` 权限写入。
- **Codex CLI MCP 状态栏未生效**：
  - 确认 Codex CLI 版本为 `>=0.173.0`（`codex --version`）。
  - 运行 `xsl doctor` 核对 `~/.codex/config.toml` 中的 `[features] tui_extensions_statusline = true`、`[mcp_servers.xstatusline]` 与 `[tui] status_line_provider`。
  - 修改并保存 `settings.json` 后会在下次 MCP 轮询自动生效，无需重启 Codex。
  - 旧版 Codex 可通过 `xsl install codex --codex-mode legacy` 降级使用自动映射的内置 `status_line`。
- **离线或代理网络环境**：全部联网增强器（`grok usage --json`、公开 `claude-status`、`gh`/`glab` PR/CI 查询）均严格遵循 `XSTATUSLINE_NO_NETWORK=1` 与 `--no-enrich`；HTTP 请求统一共享 `HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 及 macOS `scutil --proxy` 代理配置。
- **新会话启动时显示暗色 `0`**：兼容的指标类 Widget 在首轮完成前显示暗色零基线以避免排版跳动；为对应 Widget 设置 `"hideWhenZero": true`（或在 `WidgetConfigModal` 开启 **Hide When Zero**）即可在产生数据前隐藏。
- **`tmux` 或窄分屏下宽度不准**：默认按 `COLUMNS` → `tmux` 窗格宽度（`$TMUX` + `$TMUX_PANE`）→ 控制/父进程 TTY 顺序自动探测；可通过 `--width <列数>` 或 `COLUMNS` 手动测试或固定宽度。

---

## ◈ 架构概览

`xstatusline` 将轻量级非交互渲染热路径与懒加载 Ink TUI 彻底解耦：

```text
src/cli.ts  （零静态 react / ink / smol-toml 依赖）
 ├─ 渲染热路径：render / hook / capture / preview / mcp
 │   └─ src/core/pipeline.ts
 │       ├─ src/adapters/    （claude、agy、grok、codex、generic 与自动探测）
 │       ├─ src/enrichers/   （按需懒加载：git mtime、jj、transcript、claude-settings、claude-hooks、
 │       │                    claude-status、usage-history、grok-usage、
 │       │                    共享 http-proxy、startup-cache、PR/MR + CI review）
 │       ├─ src/widgets/     （75 个 Widget + 统一 numberFormat -> 规范化 RenderedLine IR）
 │       └─ src/render/      （OKLab 渐变引擎、ansi Powerline/普通样式、plain/json、codex-ui 树）
 ├─ 宿主与配置管理：install / uninstall / doctor / export / import
 │   ├─ src/installers/      （原子 JSON 与注释保留式 TOML 编辑 + 宿主参数 + 受控 Hook + .bak 备份）
 │   └─ src/config/          （Zod 校验、损坏保护、按宿主覆盖、导出/导入/合并、ccstatusline v4）
 ├─ Codex MCP 服务：src/mcp/codex-server.ts（零依赖 stdio JSON-RPC 2.0 + 有状态会话/轮次与 EMA 速率追踪）
 └─ 交互冷路径（仅 TTY 下动态加载）：src/tui/（React 18 + Ink 5 交互式配置界面）
```

---

<a id="贡献新的-harnessadapter"></a><a id="contributing-a-new-harnessadapter"></a>
## ◈ 扩展新宿主适配器

`xstatusline` 通过 `HarnessAdapter` 接口（定义于 `src/core/types.ts`）将宿主输入协议与 Widget/渲染引擎彻底解耦。接入新的终端 Coding Agent CLI（如 OpenCode、Gemini CLI、Aider）只需 4 步：

1. **新建 `src/adapters/<your-harness>.ts`** 实现 `HarnessAdapter`：
   ```ts
   import type { HarnessAdapter, NormalizedStatusContext } from '../core/types.js';

   export const myHarnessAdapter: HarnessAdapter = {
     id: 'my-harness',
     displayName: 'My CLI',
     shortCode: 'MY',
     protocol: 'stdin-ansi',
     detect(payload: unknown): number {
       // 根据宿主独有字段返回 [0, 1] 置信度
       return 0;
     },
     parse(payload: unknown, options): NormalizedStatusContext {
       // 将宿主 JSON 归一化为 NormalizedStatusContext，不存在的字段留空为 undefined
     },
   };
   ```
2. **完成宿主注册清单**：
   - `src/core/types.ts`：在 `HARNESS_IDS` / `PRIMARY_HARNESS_IDS` 中添加新 ID
   - `src/adapters/registry.ts` 与 `src/core/detect.ts`：注册至 `ADAPTER_REGISTRY` / `listAdapters` 与 `detectHarnessFromPayload`
   - `src/adapters/fixtures.ts`：在 `MOCK_RAW_PAYLOADS` 中添加仿真 payload（供 `preview`、TUI 实时预览与测试使用）
   - `src/config/schema.ts`：在 `HarnessOverridesMapSchema` 中添加对应键
   - `src/render/themes.ts` 与 `src/widgets/`：补充 `harnessBadges` / `IconSet`、`src/widgets/harness.ts` 标签及各 Widget 的 `compat` 映射
   - `src/commands/cli-utils.ts`（`HARNESS_ALIASES`）、`src/commands/preview-cmd.ts`（`HARNESS_PREVIEW_LABELS`）、`src/tui/state/scope-helpers.ts`（`HARNESS_META`）
3. **补充安装器规范**：在 `src/installers/manager.ts` 中使用 `updateJsonFile` 或注释保留的 `updateTomlFile` 实现安装与卸载。
4. **本地全量校验**（先构建再运行测试，确保 `tests/cli-e2e.test.ts` 使用最新的 `dist/cli.js`；`pnpm test` 也会自动触发 `pretest` 构建）：
   ```bash
   pnpm install
   pnpm typecheck
   pnpm lint
   pnpm format:check
   pnpm build
   pnpm test
   ```

通用贡献指南请参阅 [`CONTRIBUTING.md`](./CONTRIBUTING.md)。

---

<a id="更新日志"></a><a id="changelog"></a>
## ◈ 更新日志

### v0.6.0

- **仅周额度订阅不再伪造 5h**：未上报 5h 额度时（Claude、Codex、AGY 的仅周额度套餐），`rate-limit-5h` 直接隐藏，不再显示 v0.4.0 引入的暗色 `5h 0%` 基线。
- **额度不再跨条目串用**：Codex 的 5h/周额度只取自单个最匹配且有数据的限额条目，AGY 的滚动窗口限定在当前模型系列内，忽略 Claude/Codex 中被禁用的窗口，启动缓存会清除过期的同级窗口。

### v0.5.0

- **Git 与 JJ 子进程加固、跨进程单飞锁与自适应后台刷新**：以独立进程组 `SIGKILL` + 管道销毁（`bounded-spawn.ts`）和跨进程单飞锁（`proc-lock.ts`，追踪 `workerPid` 与存活/D 状态 `childPids`）替代 `execFile`，并在 Claude、AGY、Grok 与 Codex MCP 间共享。一次渲染热路径默认启用 300ms 软预算，慢仓库自动切换为前台零阻塞降级 + 单个受锁保护的后台 `__git-refresh` 刷新。
- **按需能力探测、`-uno` 自愈与指数退避**：按活跃组件精细推导 Git 探测能力（仅分支/SHA/worktree/根目录时零子进程、优先直读 `.git/config`、磁盘缓存记录 `probedCapabilities` 防跨宿主误命中）；新增 `git-changes.untrackedFiles`（`auto` | `normal` | `no`），以 `15s → 300s` 指数退避替代 2s 截断（`.git/HEAD`/`.git/index`/`.jj` mtime 变更可提前解除），新增 `XSTATUSLINE_GIT_MODE=auto|head-only|off`，并通过 `statusUnavailable: true` 避免 `showClean: true` 误报绿色 `✓`。
- **双语官网、在线演练场与 TUI 修复**：上线双语项目官网与实时配置演练场（`site/`），修复 TUI 输入锁切换同步问题。

### v0.4.0

- **会话 Token 统计修正并计入子代理（Claude、AGY、Codex）**：`tokens-input` 改为包含缓存（非缓存 + 缓存读取 + 缓存写入），保证 `in + out = tot`；Claude 子代理 transcript（`<session>/subagents/agent-*.jsonl`）、AGY 子对话（递归读取 `.system_generated/subagents/`）与 Codex 子线程（通过 `parent_thread_id` 关联的 guardian 审核与多代理线程，排除 fork 继承的历史）现已计入 `tokens-input` / `tokens-output` / `tokens-total`。Grok 原本已正确统计，无需改动。
- **AGY 上下文口径识别**：识别 AGY 1.5.x 的 `total_input_tokens` 实为当前上下文大小，Token 总量改用全会话 transcript 汇总，`context-length` 改用 AGY 自身的上下文大小（与其百分比一致）。
- **`rate-limit-5h` 暗色重置基线**：仅有周额度数据时，`rate-limit-5h` 显示暗色 `0%` 基线而不再消失，并新增 `hideWhenZero` 选项。

### v0.3.2

- **全量 TUI 组件自定义选项与宿主刷新体验对齐**：在 `WidgetConfigModal` 补齐全部 15 个组件的剩余专属选项及通用 `numberFormat`、`maxLength`、`priority`、`excludeFromAutoAlign` 配置项；统一 Claude/Grok 刷新频率预设（`1s`/`2s`/`5s`/`10s`/`30s`/`60s`），`install claude`/`install grok` 按需自动启用 5s 刷新，补全 AGY/Codex 只读宿主参数页，并支持在 `HarnessOverridesMenu` 按 `P` 直达宿主参数。
- **自动会话标题增强、组件默认值与配色对齐**：支持从 Claude transcript/会话注册表与 AGY `annotations/*.pbtxt` 解析自动生成的会话名称；`session-name` 与 `session-id` 空值默认以暗色占位显示（支持 `hideWhenEmpty`）且非空统一使用 `widgets.session` 配色；`tokens-total` 默认带 `tot` 前缀（对齐 `in`/`out` 并支持可选 `showIcon`）；`version` 默认跟随当前宿主品牌色。
- **Codex 多行布局与增强器刷新加固**：Codex MCP 支持多行 `col` 布局、超时后慢渲染回写与实时终端宽度探测；加固 Git/JJ/PR/CI 的 mtime 指纹与临时故障退避，为 Grok 用量增加 60s 缓存与原子锁防并发重复拉取，修复 AGY/Grok 会话计时缓存，并防护 AGY epoch-0 重置时间与同窗口 `startup-cache` 额度回退。

### v0.3.1

- **Claude Code 2.1.x 上下文口径 Token 统计修正**：Claude Code 2.1.x 的 `context_window.total_*_tokens` 只反映最后一次 API 调用而非整个会话。`token-speed` 不再长期低于 ~10 tok/s（改为全会话 transcript 输出 ÷ 累计 API 时间），`tokens-input` / `tokens-output` / `tokens-total` 改为显示全会话 transcript 汇总值而非当前上下文。
- **`full-until-compact` 适配 1M 上下文**：为 auto-compact 提示预留宽度改为在剩余 `<= 60k` token 时触发（不再固定 `70%`），1M 上下文会话在约 94% 前保持全宽，5h/7d 额度组件不再被挤掉。

### v0.3.0

- **账号安全加固（彻底移除 OAuth 凭证复用）**：完全移除 Claude OAuth Usage API 增强器（`claude-usage.ts`）、Grok 直读 `auth.json` / 账单 HTTP 回退路径、纯 OAuth 组件 `extra-usage`（`76 → 75` 个组件）及 `fable` 配额选项，杜绝第三方复用 OAuth Token 调用私有接口触发风控/封号的风险；额度数据全面回归官方宿主 `stdin`/MCP 下发、官方 `grok usage --json` 与纯本地缓存（`startup-cache`、`usage-history`）。
- **跨宿主上下文、缓存与速率准确性对齐**：对齐 4 个宿主的上下文窗口计算（支持 Claude 2.1+ `modelSettings.autoCompactWindow`），统一提示词缓存语义与全会话 transcript 聚合，并消除各宿主下的 token 吞吐量毛刺。
- **Git/MCP 延迟与运行时加固**：新增 3 级 Git 超时回退、过期缓存恢复与后台异步探测，限制 Codex MCP 宽度探测耗时，完善 Turn-0 限流预热及 TUI/更新器稳定性修复。

### v0.2.0

- **28 个新增组件与跨宿主能力解锁**：扩增内置组件覆盖全部 5 大分类——新增 `session-id`、`active-agent`、`artifacts`、`background-tasks`、`pending-input`、`profile`、`skills`、`voice-status`、`remote-control`、`claude-status`、`context-window`、`exceeds-200k`、`compaction-count`、`cache-io`、`cache-misses`、`last-cache-miss`、`spend-limit`、`model-quota`、`quota-timer`、`added-dirs`、`git-root-dir`、`git-sha`、`git-ci-status`、`git-fork`、`vcs-revision`、`free-memory`、`terminal-width` 与 `link`；解锁 Codex 有状态 MCP 计时（`session-clock`/`turn-timer`/`turn-count`）、Claude `sandbox`/`account`、Grok `account`/`spend-limit`、AGY `hg` 与 `Accept Edits` 以及 `line` 进度条与时间游标（`▏`）。
- **手动与自动更新（`xsl update` 与 `UpdateModal`）**：新增 `xsl update` CLI 命令（`--check`、`--status`、`--dry-run`、`--yes`、`--force`、`--version`、`--channel`、`--method`、`--mode`、`--interval`）、双源版本检查（npm Registry 主源 + GitHub Releases 回退）、安装方式自动识别与可选后台自动更新（`update.mode: "notify" | "auto" | "off"`），以及交互式 TUI **Update Manager** 弹窗（主菜单 / 终端选项按 `u`）。
- **11 套精选主题与 OKLab 渐变渲染引擎**：新增 4 套 WCAG AA 主题（`monokai`、`solarized`、`one-dark`、`nord-aurora`）、共享零依赖 OKLab 渐变引擎（15 套预设或自定义 Hex 色标，支持单组件与整行前景连续渐变，Codex UI Tree 按胶囊采样严守 256 节点上限）、统一 `numberFormat`（`precise`/`compact`/`whole`）、`minimalistMode`、`dim: "parens"`、`defaultPaddingSide`、`inheritSeparatorColors`、`excludeFromAutoAlign` 及损坏配置保护（`[! config error]` 告警且不覆写磁盘）。
- **按需懒加载增强器与 `--hook` 集成**：新增共享 HTTP/HTTPS/SOCKS5 代理层、只读 Jujutsu（`jj --ignore-working-copy`）、`.git` mtime 缓存与上游 Fork 探测、`gh`/`glab` CI 检查汇总、Claude 本地分层配置（`CLAUDE_CONFIG_DIR`）、静默 `xsl --hook`/`xsl hook` 技能追踪、`status.claude.com` 48h 健康色条及 30 分钟本地滚动配额预测。
- **宿主参数安装器、TUI 升级与 `ccstatusline` v4 + 合并导入**：新增 `--refresh-interval`、`--[no-]hide-vim-indicator`、`--[no-]stack-with-default`、`--sync-hooks`、`CLAUDE_CONFIG_DIR` 支持、Codex legacy 自动映射、`ccstatusline` v1–v4 迁移、`xsl import --merge` 以及 TUI 渐变选择器 / 宿主参数编辑 / 合并导入 / 损坏配置覆盖确认。

### v0.1.0 — 首个发布版本

- **多宿主适配器与原生 Codex MCP 服务**：原生支持 **Claude Code**、**Antigravity CLI (`agy`)**、**Grok CLI** 与 **Codex CLI（`>=0.173.0`）**，内置零依赖 stdio JSON-RPC 2.0 MCP UI-Tree 服务端（支持 `settings.json` 实时热重载与 `--codex-mode legacy` 降级），并提供支持自动嗅探识别的 `generic` 通用适配器。
- **47 个内置组件与本地增强器**：完整覆盖宿主与会话（18）、模型/上下文/Token/缓存（12）、费用与额度（7）、工作区与 Git（6）及布局与自定义（4）五大分类；结合带缓存的本地 Git、Transcript、Grok 额度、15 分钟启动回填与按需 `gh`/`glab` PR/MR 增强器，并内置首轮零基线防抖动机制。
- **主题、Powerline 与 `<50ms` 极速渲染**：内置 7 套主题（`catppuccin-mocha`、`tokyo-night`、`nord`、`dracula`、`gruvbox`、`default`、`minimal`）、5 种 Powerline 分隔样式（`arrow`、`round`、`slant`、`thin`、`none`）与 5 种图标风格；支持真彩色/256/16/无色降级、智能优先级截断、OSC 8 可点击链接及严格冷热路径隔离。
- **交互式 Ink 配置界面（`xsl` / `xsl tui`）**：提供顶部粘性多宿主实时预览（`Tab` / `1`–`4` 切宿主、`v` 四宿主同屏对比、`w` 宽度模拟）、自适应 3 行/1 行 Aurora Prism 2D OKLab 品牌横幅、双色调快捷键提示栏、可搜索组件选择器、实时同步的 `WidgetConfigModal`、`ItemsEditor` 拖拽排序与 `c` 复制组件、ANSI 256 / `#RRGGBB` 取色器及可复用的**按宿主覆盖作用域**。
- **安全无损安装器与排障工具链**：采用原子 JSON 写入与注释保留式 TOML 更新，支持 `--dry-run` Diff 预览、时间戳 `.bak` 自动备份与第三方 Hook 保护；配套 `xsl preview`、`xsl doctor` 与支持脱敏的 `xsl capture` 抓包诊断命令。
- **配置导出、分享码与 `ccstatusline` 迁移**：在 CLI（`xsl export` / `xsl import`）与 TUI 中均支持标准 JSON、紧凑 `xsl1:...` 分享码、stdin 管道与系统剪贴板流转，自动兼容 `ccstatusline`（v1–v3）配置导入，并内置 `custom-command` 安全审查机制。

---

<a id="致谢"></a>
## ◈ 致谢

- **[`ccstatusline`](https://github.com/sirmalloc/ccstatusline)** —— 特别感谢其在终端状态栏交互体验上的开创性设计，启发了本项目的键盘驱动配置流程与 Powerline 视觉范式。现有 `ccstatusline`（v1–v4）用户可随时通过 `xsl import --from ccstatusline` 一键导入配置。
- **[Ink](https://github.com/vadimdemedes/ink) 与 [React](https://react.dev/)** —— 为交互式终端配置 TUI 提供底层驱动。
- **[Catppuccin](https://catppuccin.com/)、[Tokyo Night](https://github.com/enkia/tokyo-night-vscode-theme)、[Nord](https://www.nordtheme.com/)、[Dracula](https://draculatheme.com/)、[Gruvbox](https://github.com/morhetz/gruvbox)、[Monokai](https://monokai.pro/)、[Solarized](https://ethanschoonover.com/solarized/) 与 [One Dark](https://github.com/atom/atom/tree/master/packages/one-dark-syntax)** —— 为 11 套内置配色主题提供色彩灵感。
- **[Nerd Fonts](https://www.nerdfonts.com/)** —— 为终端内的 Powerline 分隔符与开发者图标提供字形支持。

---

## ◈ 开源协议

[MIT](./LICENSE)
