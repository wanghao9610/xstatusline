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
  <em>原生适配 Claude Code、Antigravity (<code>agy</code>)、Grok 与 Codex · 47 个组件 · 7 套主题 · <code>&lt;50ms</code> 极速渲染</em>
</p>

<p>
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-38bdf8?style=flat-square&logo=node.js&logoColor=white&labelColor=1e293b" alt="Node.js >=20" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.x-818cf8?style=flat-square&logo=typescript&logoColor=white&labelColor=1e293b" alt="TypeScript 5.x" /></a>
  <a href="#支持的宿主-cli"><img src="https://img.shields.io/badge/Harnesses-Claude%20%7C%20AGY%20%7C%20Grok%20%7C%20Codex-a78bfa?style=flat-square&labelColor=1e293b" alt="支持的宿主 CLI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-f472b6?style=flat-square&labelColor=1e293b" alt="License: MIT" /></a>
</p>

<p>
  <a href="#核心特性">核心特性</a> ·
  <a href="#支持的宿主-cli">支持的宿主</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#交互式-tui">交互式配置界面</a> ·
  <a href="#内置-widget">内置组件 (47)</a> ·
  <a href="#cli-参考">CLI 参考</a> ·
  <a href="#配置与环境变量">配置</a> ·
  <a href="#排障与诊断">排障与诊断</a> ·
  <a href="#更新日志">更新日志</a>
</p>

<br />

<p>
  <img src="./assets/demo.gif" alt="xstatusline 交互式 TUI 配置演示：多宿主实时预览、搜索添加组件、主题与 Powerline 换肤及按宿主覆盖" width="840" />
</p>

<p><sub>多宿主实时预览 · 四宿主同屏对比 (<code>v</code>) · 可搜索组件选择器 · Powerline 与主题实时换肤 · 琥珀金按宿主覆盖态</sub></p>

</div>

---

`xstatusline`（短别名 `xsl`）是一款专为**主流终端 Coding Agent CLI** 打造的极速、跨 CLI（Cross-CLI）键盘驱动状态栏。只需维护一份配置文件，即可开箱即用地拥有 47 个内置 Widget、7 套精选主题、Powerline 胶囊样式、按宿主独立覆盖、支持四宿主实时同屏预览的交互式 Ink TUI，以及安全无损的自动安装器——同时保持 `< 50ms` 的非交互热路径渲染速度。

---

<a id="核心特性"></a>
## ◈ 核心特性

- **一份配置，适配多宿主 CLI**：在 `~/.config/xstatusline/settings.json` 一次配置，即可原生渲染 **Claude Code**、**Antigravity CLI (`agy`)**、**Grok CLI**、**Codex CLI**，并内置面向自定义 JSON CLI 的 **`generic`** 通用兜底适配器。
- **原生 Codex CLI MCP 提供者**：内置 stdio JSON-RPC 2.0 MCP 服务（`xstatusline mcp --harness codex`），完整实现 `tools/list` 与 `resources/read` 并输出 Codex 结构化 UI Tree，支持 `settings.json` 实时热重载；同时保留 `--codex-mode legacy` 兼容旧版内置 `status_line`。
- **`< 50ms` 极速热路径渲染**：严格分离冷热路径，非交互渲染入口零 `react` / `ink` 依赖，轻松满足 `agy` 300ms 节流、Claude Code 防抖与 5 列底部边距保留，以及 Grok 5 行 / 单行 1024 字符（含 ANSI 转义）硬限制。
- **优雅降级与首轮零抖动**：当前宿主不支持的 Widget 自动隐藏并折叠悬空分隔符与 Powerline 过渡箭头，不留空块或 `│ │` 残影。宿主兼容的指标类 Widget 在首轮完成前显示暗色零基线（可通过 `hideWhenZero: true` 隐藏），配合 15 分钟启动缓存立即回填最近限额与上下文上限。
- **键盘驱动的交互式 TUI**：顶部粘性多宿主实时预览（`Tab` / `1–4` 切宿主、`v` 四宿主同屏对比、`w` 模拟窄屏宽度验证截断），支持 `↑/↓` + Vim `j/k` 导航、实时同步的 Widget 选项弹窗、ANSI 256 色盘与 `#RRGGBB` 十六进制取色、快捷 Emoji 工具条，以及零重复的 **Harness Override 覆盖作用域**。
- **安全无损的自动安装器**：`--dry-run` 预览完整 Unified Diff，写入前自动创建时间戳 `.bak` 备份；TOML 编辑器在更新 `~/.grok/config.toml` 和 `~/.codex/config.toml` 时**完整保留原有注释、空行与无关配置节**并通过 `smol-toml` 落盘前校验；`install` 遇已有第三方自定义 Hook 会告警并备份 `.bak`，`uninstall` 默认保护第三方 Hook 不被误删（除非显式传入 `--force`）。
- **便携的配置导出、分享码与安全导入**：通过 CLI（`xsl export` / `xsl import`）或交互式 TUI 导出标准 `settings.json`、紧凑的 `xsl1:...` 分享码、stdin 管道或系统剪贴板；导入时自动识别原生 JSON、分享码与 `ccstatusline`（v1–v3），并内置 `custom-command` 安全审查保护。

---

<a id="支持的宿主-cli"></a>
## ◈ 支持的宿主 CLI

| 宿主 CLI | 宿主配置文件 | 写入键 / 节区 | 通信协议 | 特性与安全约束 |
| :--- | :--- | :--- | :--- | :--- |
| **✻ Claude Code** (`claude`) | `~/.claude/settings.json` | `statusLine: { type: "command", command, padding: 0 }` | `stdin` JSON → `stdout` ANSI | 保留已有 `refreshInterval` 与 `hideVimModeIndicator`；自动预留 5 列 Ink 底部边距；支持实时 TTY 与 `tmux` 窗格宽度探测；原生支持 `rate_limits`、`prompt_cache`、`pr`、`output_style`、`thinking`、`lines-changed`、`fast-mode`、`vim-mode` |
| **✦ Antigravity CLI** (`agy`) | `~/.gemini/antigravity-cli/settings.json` | `statusLine: { type: "command", command, padding: 0, enabled: true, stack_with_default }` | `stdin` JSON → `stdout` ANSI | 强制写入对象结构（修复非法布尔值）；保留已有 `stack_with_default`；对称 2 列水平边距与 `tmux` 窗格宽度校正；按模型家族匹配限额，支持 `banked_resets`、`ai_credits`、`subagents`、`sandbox`、`cycle_mode`、`tool_confirmation_pending` 及 transcript 速率/压缩统计 |
| **⊘ Grok CLI** (`grok`) | `~/.grok/config.toml`（或 `$GROK_HOME/config.toml`） | `[ui.status_line]`（`type = "command"`, `command`, `padding = 0`, `refresh_interval = 300`） | `stdin` JSON → `stdout` ANSI | 注释保留式 TOML 定点更新；默认写入 `refresh_interval = 300` 并保留已有自定义值；通过 `~/.grok/.usage-cache.json` / `grok usage --json` / 账单 API（自动适配代理，可设 `XSTATUSLINE_NO_NETWORK=1` 禁用联网）本地增强 `rate-limit-weekly` 与会话增量速率估算；原生支持 `turn-timer`、`token-speed`、`cache-rate`、`git-remote`、`session-name`；严格遵守 5 行及单行 1024 字符（含 ANSI）限制 |
| **❖ Codex CLI** (`codex` `>=0.173.0`) | `~/.codex/config.toml` | `[features]` `tui_extensions_statusline = true`<br>`[mcp_servers.xstatusline]`<br>`[tui]` `status_line_provider = { server = "xstatusline", tool = "statusline" }` | Stdio MCP JSON-RPC 2.0 → 结构化 UI Tree | 注释保留式 TOML 更新；`settings.json` 修改实时热重载；内置按 Thread 追踪的 MCP 吞吐率 EMA 计算器；精确处理包含式缓存分母、`fast-mode`（`service_tier === "fast"`）、`permissions`（`sandbox`）、`approval`（`cycle-mode`）、`total_credits`；支持 `codex.compact`、`codex.maxItems` 及 `--codex-mode legacy` |
| **▸ Generic CLI** (`generic`) | 手动管道 / 自定义 Hook | `xstatusline --harness generic` | `stdin` JSON → `stdout` ANSI | 面向自定义 JSON 输出 CLI 的通用兜底适配器（兼容 `harness_name`、`model`、`context_window`、`cost`、`workspace`、`vcs`/`git`、`effort`、`vim`、`session_name`、`agent_state`、`version`、`transcript_path`），可通过 `overrides.generic` 独立定制 |

---

<a id="快速上手"></a>
## ◈ 快速上手

### 启动交互式配置界面

```bash
# 从源码克隆、构建并启动（需要 Node.js >=20 与 pnpm）
git clone https://github.com/wanghao9610/xstatusline.git
cd xstatusline
pnpm install
pnpm build
node dist/cli.js

# 可选：将本地构建产物全局链接为 `xstatusline` 与 `xsl` 命令
npm link
xsl

# 通过 npm 安装体验（即将推出——发布至 npm 后可用）
# npx xstatusline
# npm install -g xstatusline && xsl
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

# 或单独安装指定宿主（支持别名：claude-code、cc、antigravity）
xsl install claude
xsl install agy
xsl install grok
xsl install codex                     # 默认：Codex MCP UI-Tree 模式（>=0.173.0）
xsl install codex --codex-mode legacy # 可选：旧版 Codex 内置 status_line 模式

# 将宿主 Hook 指向本地构建产物（从源码运行时推荐）
xsl install all --mode local
xsl install claude --mode local --local-bin ./dist/cli.js

# 或使用 npx 模式（发布至 npm 后可用）
# xsl install all --mode npx
```

执行 `install` 时，若目标宿主已存在第三方自定义状态栏命令，安装器会输出警告并在覆盖前自动备份原文件为带时间戳的 `.bak`。使用 `install all --force` 可为尚未在 `PATH` 中检测到的宿主一并写入配置。

### 终端预览与环境诊断

```bash
# 在终端中并排预览四大宿主的仿真渲染效果
xsl preview --all --width 100

# 全面诊断运行环境（Node.js 版本、宿主检测、字形自检、配置告警与渲染耗时）
xsl doctor
```

### 安全卸载

```bash
xsl uninstall claude --dry-run
xsl uninstall all
```

卸载器会识别并保护非 `xstatusline` / `xsl` 的第三方状态栏配置与个人自定义脚本，除非显式传入 `--force`。卸载 Codex CLI（`uninstall codex`）时会移除 `xstatusline` MCP 服务并重置 `[tui] status_line_provider`，同时保留 `[features] tui_extensions_statusline = true` 以免影响其他 Codex TUI 扩展。

---

<a id="交互式-tui"></a>
## ◈ 交互式配置界面

在交互式终端直接运行 `xsl`（或 `xstatusline`、`xsl tui`、`xsl config`），即可启动懒加载 Ink 配置界面：

- **顶部粘性多宿主实时预览**：按 `Tab` 或 `1`–`4` 在 **Claude Code / Antigravity (`agy`) / Grok / Codex** 之间实时切换预览；按 `v` 展开**四宿主同屏对比模式**；按 `w` 循环模拟终端宽度（`Auto → 120 → 80 → 60`）即时检验窄屏截断效果。
- **按宿主覆盖作用域（Harness Override Scope）**：进入 `🔀 Harness Overrides` 选中任意宿主后，顶部切换为对应徽标的作用域标识（`[✻ Claude Override]`、`[✦ AGY Override]`、`[⊘ Grok Override]`、`[❖ Codex Override]`），随后直接复用同一套 **Edit Lines / Edit Colors / Powerline & Themes / Terminal Options / Scope Overrides** 编辑器，未设置的字段自动继承 Global 配置；按 `r` 可随时将单个字段重置回 Global 继承。
- **实时同步的 Widget 选项弹窗**：在 `WidgetConfigModal` 中修改任意选项时，顶部实时预览会同步刷新（按 `Ctrl+S` 时一并保存）；按 `Esc` 保留更改并关闭弹窗。
- **安全安装中心**：进入 `🔌 Install & Manage Harnesses` 一览四大 CLI 的检测版本与 Hook 状态，支持切换调用方式（`global` / `npx` / `local`）、在落盘前弹窗核对完整 Diff、按 `A` 一键安装全部已检测到但尚未安装的宿主、运行 `🩺 Doctor` 诊断，或导入已有的 `ccstatusline` 配置（`I`）。
- **配置导出、分享码与安全导入**：在主菜单进入 `📦 Export / Import Config`，基于当前实时草稿（保存前亦可）导出为 JSON 文件（默认 `./xstatusline-config.json`，覆盖已有文件前弹窗确认并创建 `.bak` 备份）、复制紧凑的 `xsl1:...` 分享码（剪贴板不可用时自动展示内联分享码卡片供手动复制），或复制格式化 JSON 到剪贴板，并提供 `🔒 Strip Custom Commands` 开关在分享前一键剥离自定义命令。支持从文件（兼容 `~` 路径展开与拖拽文件自动去引号）、系统剪贴板或粘贴分享码/JSON 导入，并自动识别格式（原生 `xstatusline` JSON、`xsl1:...` 分享码、`ccstatusline` v1–v3）。若导入配置包含 `custom-command`（含安装中心按 `I` 导入 `ccstatusline`），将自动弹出安全审查弹窗，由你显式选择**剥离命令后加载预览**、**信任并保留命令**或**取消**；导入结果先载入实时草稿供顶部四宿主预览，按 `Ctrl+S` 落盘时自动为原 `settings.json` 创建 `.bak` 备份。
- **输入态防误触锁**：在搜索框、自定义文本、路径/粘贴输入弹窗或 `#RRGGBB` 十六进制输入框中输入文字时，单键导航热键（`j`/`k`/`Tab`/`v`/`w`/`1–4`）会自动暂停，避免打字误触发。

### 快捷键速查

| 作用域 | 按键 | 功能说明 |
| :--- | :--- | :--- |
| **全局** *（非文本输入态）* | `Tab` / `1`–`4` | 切换顶部实时预览宿主（`Claude` / `AGY` / `Grok` / `Codex`） |
| **全局** *（非文本输入态）* | `v` | 切换单宿主预览 / 四宿主同屏对比模式 |
| **全局** *（非文本输入态）* | `w` | 循环模拟终端预览宽度（`Auto → 120 → 80 → 60`） |
| **全局** | `Ctrl+S` | 立即保存配置至 `settings.json`（通过 TUI 导入后保存时自动创建 `.bak` 备份） |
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
| **组件选择器 (`WidgetPicker`)** | 直接键入 / `Tab` / `Shift+Tab` | 实时搜索过滤 / 正向或反向切换分类标签 |
| **属性配置弹窗 (`WidgetConfigModal`)** | `↑`/`↓` · `←`/`→`/`Space`/`Enter` · `Esc` | 切换字段 · 开关布尔项 / 轮换枚举 / 插入快捷 Emoji · 保留更改并关闭 |
| **配色编辑器 (`ColorMenu`)** | `←` / `→` · `f` / `b` | 切换预设色 · 切换前景/背景目标 / 切换粗体 |
| **配色编辑器 (`ColorMenu`)** | `a` / `h` | 打开 ANSI 256 色网格（`↑↓←→`/`hjkl` 移动，`Enter` 确认）/ 输入 `#RRGGBB` 十六进制色值 |
| **配色编辑器 (`ColorMenu`)** | `c` / `r` / `[` `]` | 复制当前主题色到本行 / 重置单个 Widget 配色 / 切换编辑行 |
| **Powerline / 终端 / 全局覆盖** | `←`/`→`/`Space`/`Enter` · `a`/`h` · `r` | 调整选项（含 `Codex Render Mode`、`Codex Compact Mode`、`Codex Max Items`）· ANSI 256 / Hex 取色（全局 FG/BG）· 清除颜色或在覆盖作用域重置回 Global |
| **宿主覆盖菜单 (`HarnessOverridesMenu`)** | `Enter` / `r` / `g` | 进入选中宿主覆盖作用域 / 重置选中宿主全部覆盖 / 返回 Global 作用域 |
| **安装管理中心 (`InstallMenu`)** | `←` / `→` | 切换命令调用方式（`global` / `npx` / `local`） |
| **安装管理中心 (`InstallMenu`)** | `Enter` / `A` | 弹窗确认 Diff 并安装或卸载选中宿主 / 一键安装全部已检测但未安装的宿主（`Enter`/`y` 确认，`Esc`/`n` 取消） |
| **安装管理中心 (`InstallMenu`)** | `I` / `D` | 导入 `ccstatusline` 配置 / 打开 `Doctor` 环境诊断 |
| **导出与导入 (`TransferMenu`)** | `Enter` · `←`/`→`/`Space` | 执行选中的导出/导入操作 · 切换 `Strip Custom Commands` 开关 |
| **文本输入弹窗 (`TextInputModal`)** | `Enter` / `Ctrl+U` / `Esc` | 提交文件路径或粘贴的分享码/JSON / 清空输入 / 取消 |
| **导入安全审查弹窗 (`ImportSecurityModal`)** | `↑`/`↓`（`j`/`k`）+ `Enter` · `V` · `S` / `A` / `Esc` | 审查检测到的 `custom-command` · 展开/折叠全部命令（`V`）· 剥离并加载（`S`）/ 信任并保留（`A`）/ 取消（`Esc`） |

---

<a id="内置-widget"></a>
## ◈ 内置组件（47）

图例：**🟢 原生字段**（宿主 CLI 直接下发） · **🔵 本地增强**（通过带缓存的本地 Git / Transcript / PR / 额度增强器或有状态 MCP 增量追踪器补齐） · **⚫ 自动隐藏**（无数据时自动省略且不留残余分隔符）。

> **首轮零基线说明**：宿主兼容（`🟢`/`🔵`）的指标类 Widget（`context-bar`、`context-percentage`、`context-usable`、`context-length`、`tokens-input`、`tokens-output`、`tokens-cached`、`tokens-total`、`token-speed`、`cache-rate`、`cache-timer`、`session-cost`、`cost-rate`、`session-clock`、`api-duration`）在首轮完成前会以暗色零基线占位以防止状态栏抖动。在任意组件上设置 `"hideWhenZero": true` 即可在产生非零数据前自动隐藏。

### 宿主与会话状态（18）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `harness` | Harness Badge | 当前宿主 CLI 徽标（`✻ CLAUDE`、`✦ AGY`、`⊘ GROK`、`❖ CODEX`） | 🟢 | 🟢 | 🟢 | 🟢 | `style`: `badge` \| `compact` \| `icon` \| `full` |
| `session-clock` | Session Clock | 会话累计耗时（如 `12m 34s`） | 🟢 | 🔵 | 🟢 | ⚫ | `hideWhenZero` (`false`), `rawValue` |
| `api-duration` | API Duration | 累计 API 请求耗时与占比（如 `API 2m 26s (18%)`） | 🟢 | 🔵 | 🟢 | ⚫ | `showRatio` (`true`), `hideWhenZero` (`false`) |
| `turn-timer` | Turn Timer | 当前轮次实时耗时，支持亚秒级精度（如 `1.4s`） | ⚫ | ⚫ | 🟢 | ⚫ | `rawValue` |
| `turn-count` | Turn Count | 会话交互轮次与检测到的上下文压缩次数（`8 turns` / `8t · 1c`） | 🔵 | 🔵 | 🔵 | ⚫ | `showCompactions` (`true`), `hideWhenZero` (`true`) |
| `session-name` | Session Name | 当前对话 / Thread 标题 | 🟢 | 🟢 | 🟢 | 🟢 | `maxLength`（默认 `24`） |
| `agent-state` | Agent State | Agent 实时运行态（`thinking`、`working`、`tool_use`、`idle`） | ⚫ | 🟢 | ⚫ | 🟢 | `showIcon` (`true`) |
| `subagents` | Subagents | 运行中/总子 Agent 数与可选角色摘要（`2/3 agents`） | ⚫ | 🟢 | ⚫ | ⚫ | `showRoles` (`false`), `hideWhenZero` (`true`), `showIcon` |
| `sandbox` | Sandbox Status | 执行沙箱状态或权限档位（`sandbox` / `unsandboxed`） | ⚫ | 🟢 | ⚫ | 🟢 | `style`: `text` \| `badge` \| `profile`, `hideWhenOff` (`false`), `showIcon` |
| `cycle-mode` | Cycle / Approval Mode | Agent 执行模式（`⚡ Auto`、`◫ Plan`）或 Codex 审批策略（`on-request`） | ⚫ | 🟢 | ⚫ | 🟢 | `style`: `text` \| `badge` |
| `output-style` | Output Style | Claude Code 输出风格（默认自动隐藏 `"default"`） | 🟢 | ⚫ | ⚫ | ⚫ | `hideDefault` (`true`), `showIcon` |
| `thinking` | Thinking Indicator | 深度思考开启或活跃指示（`✦ think`） | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `enabled` \| `active` |
| `tool-confirmation` | Tool Confirmation Alert | 等待工具审批时的高亮醒目告警（`❗ CONFIRM`） | ⚫ | 🟢 | ⚫ | ⚫ | `label`（默认 `CONFIRM`） |
| `effort` | Reasoning Effort | 推理强度档位（`low`、`medium`、`high`、`xhigh`、`max`） | 🟢 | 🟢 | 🟢 | 🟢 | `rawValue` |
| `vim-mode` | Vim Mode | Vim 编辑模式指示（`NORMAL` / `INSERT` / `VISUAL`） | 🟢 | 🟢 | ⚫ | ⚫ | `rawValue` |
| `fast-mode` | Fast Mode | 快速推理模式开启提示（`fast_mode` / Codex `service_tier: "fast"`） | 🟢 | ⚫ | ⚫ | 🟢 | `rawValue` |
| `version` | CLI Version | 宿主 CLI 版本号 | 🟢 | 🟢 | 🟢 | 🟢 | `rawValue` |
| `account` | Account & Plan | 订阅套餐层级与/或账号标识 | ⚫ | 🟢 | ⚫ | 🟢 | `showPlan` (`true`), `showEmail` (`false`) |

### 模型、上下文、Token 与缓存（12）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `model` | Model | 当前模型名称（可选附带推理档位） | 🟢 | 🟢 | 🟢 | 🟢 | `format`: `full` \| `compact`, `showReasoning` (`true`), `showIcon` |
| `context-bar` | Context Progress Bar | 带预警阈值变色的上下文占用进度条 | 🟢 | 🟢 | 🟢 | 🟢 | `width` (`10`), `style`: `blocks` \| `braille` \| `ascii` \| `dots`, `warnAt` (`70`), `dangerAt` (`85`), `showPercentage` (`false`), `hideWhenZero` |
| `context-percentage` | Context Percentage | 上下文已用或剩余百分比 | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `used` \| `remaining`, `warnAt` (`70`), `dangerAt` (`85`), `hideWhenZero` |
| `context-usable` | Context Usable % | 按自动压缩阈值（默认 `80%`）归一化的可用上下文占比 | 🟢 | 🟢 | 🟢 | 🟢 | `threshold` (`80`), `warnAt` (`70`), `dangerAt` (`85`), `hideWhenZero` |
| `context-length` | Context Length | 已用 / 上限 Token 数（如 `84.2k/200k`） | 🟢 | 🟢 | 🟢 | 🟢 | `showMax` (`true`), `warnAt` (`70`), `dangerAt` (`85`), `showIcon`, `hideWhenZero` |
| `tokens-input` | Input Tokens | 输入 Token 计数 | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `rawValue` |
| `tokens-output` | Output Tokens | 输出 Token 计数 | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `rawValue` |
| `tokens-cached` | Cached Tokens | Prompt Cache 读写命中 Token 计数（`💾 12.4k`） | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`true`), `hideWhenZero`, `rawValue` |
| `tokens-total` | Total Tokens | 输入、输出与缓存汇总总 Token 数 | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `rawValue` |
| `token-speed` | Token Speed | Token 吞吐率（`⚡ 48.2 tok/s`，支持 API 耗时 / Transcript / MCP 增量） | 🟢 | 🔵 | 🟢 | 🔵 | `mode`: `output` \| `input` \| `total`, `style`: `default` \| `compact`, `precision` (`1`), `showIcon` (`true`), `hideWhenZero` |
| `cache-rate` | Cache Hit Rate | 精确按各宿主语义计算的 Prompt Cache 命中率（`🔥 93% (4m)` / `🧊 74%`） | 🟢 | 🟢 | 🟢 | 🟢 | `scope`: `session` \| `turn`, `showTtl` (`true`), `showMisses` (`false`), `showIcon` (`true`), `hideWhenZero` |
| `cache-timer` | Cache Warm/Cold Timer | Prompt Cache 温/冷状态与剩余 TTL（`🔥 4m` / `🧊 cold`） | 🟢 | ⚫ | ⚫ | ⚫ | `showRecacheCost` (`false`), `hideWhenZero` |

### 费用与额度（7）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `session-cost` | Session Cost | 会话累计美元费用（估算值自动带 `~` 前缀，可选展示子 Agent 费用） | 🟢 | 🟢 | 🟢 | 🟢 | `precision` (`2`), `showSubagent` (`false`), `hideWhenZero` |
| `cost-rate` | Cost Burn Rate | 会话消耗速率（`$2.14/hr`；运行不足 10 秒时显示暗色 `$0.00/hr` 基线，可设 `hideWhenZero: true` 隐藏） | 🟢 | 🔵 | 🟢 | ⚫ | `precision` (`2`), `hideWhenZero` (`false`) |
| `lines-changed` | Lines Changed | 会话代码增删行数统计（`+42 -11`） | 🟢 | ⚫ | ⚫ | ⚫ | `showIcon` |
| `rate-limit-5h` | Rate Limit (5h) | 5 小时滚动限额，支持节奏指示（`⇡`/`⇣`/`=`）、预测、剩余模式与重置倒计时 | 🟢 | 🟢 | ⚫ | 🟢 | `mode`: `used` \| `remaining`, `showReset` (`true`), `showPace`, `showForecast`, `showBar`, `warnAt` (`70`), `dangerAt` (`90`) |
| `rate-limit-weekly` | Rate Limit (Weekly) | 7 天 / 每周 / Grok 套餐限额（`~/.grok/.usage-cache.json`），支持节奏指示、预测、剩余模式与重置倒计时 | 🟢 | 🟢 | 🔵 | 🟢 | `mode`: `used` \| `remaining`, `showReset` (`true`), `showPace`, `showForecast`, `showBar`, `warnAt` (`70`), `dangerAt` (`90`) |
| `banked-resets` | Banked Resets | Antigravity 存储的额度重置次数与可领取数量（`↻ 3 (1 ready)`） | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `showExpiry` (`false`) |
| `ai-credits` | AI Credits | 剩余 AI 积分（AGY）或已消耗积分（Codex）（`480 cr`） | ⚫ | 🟢 | ⚫ | 🟢 | `lowThreshold` (`20`), `hideWhenZero` (`false`) |

### 工作区与 Git（6）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `cwd` | Working Directory | 当前工作目录路径，支持 OSC 8 可点击超链接 | 🟢 | 🟢 | 🟢 | 🟢 | `format`: `fish` \| `basename` \| `full`, `clickable`: `false` \| `true` \| `file` \| `vscode` \| `cursor` |
| `git-branch` | Git Branch | 当前 Git 或 Jujutsu 分支名 | 🔵 | 🟢 | 🟢 | 🔵 | `showIcon` (`true`) |
| `git-changes` | Git Changes | 脏状态 `*`、合并冲突 `!N`、领先/落后 `↑↓` 与 `+ins -del` 变更统计 | 🔵 | 🔵 | 🔵 | 🔵 | `showAheadBehind` (`true`), `showDiffStat` (`true`), `showCounts` (`false`) |
| `git-worktree` | Git Worktree | 当前关联的 Git Worktree 名称 | 🟢 | 🔵 | 🟢 | 🔵 | `rawValue` |
| `git-remote` | Git Remote | 远程仓库 `owner/repo` 与可点击 HTTPS 链接（`dev/xstatusline`） | 🟢 | 🔵 | 🟢 | 🔵 | `format`: `owner/repo` \| `repo`, `clickable` (`true`), `showIcon` |
| `pr-status` | PR / MR Status | 当前分支 GitHub PR / GitLab MR 状态 `#142 ✓`（按需惰性缓存查询 `gh`/`glab`，未启用零开销） | 🟢 | 🔵 | 🔵 | 🔵 | `showDraft` (`true`), `showReview` (`true`), `clickable` (`true`), `showIcon` |

### 布局与自定义（4）

| Widget 类型 | 名称 | 说明 | CC | AGY | GK | CDX | 主要配置项 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `separator` | Separator | 相邻 Widget 间的静态分隔符 | 🟢 | 🟢 | 🟢 | 🟢 | `character`（默认沿用 `defaultSeparator`） |
| `flex-separator` | Flex Separator | 弹性空白伸缩器，将后续组件推向右侧对齐 | 🟢 | 🟢 | 🟢 | 🟢 | 由全局 `flexMode` 控制 |
| `custom-text` | Custom Text | 静态自定义文字或 Emoji 片段 | 🟢 | 🟢 | 🟢 | 🟢 | `text` |
| `custom-command` | Custom Command | 执行自定义 Shell 命令（POSIX 使用 `sh -c`，Windows 使用 `cmd.exe /d /s /c`；支持超时终止、传入 `NormalizedStatusContext` stdin JSON 与 TTL 缓存） | 🟢 | 🟢 | 🟢 | 🟢 | `command`, `timeoutMs` (`1000`), `preserveColors`, `maxWidth`, `metadata.passStdin` (`true`), `metadata.cacheTtlSec` |

---

## ◈ 主题、Powerline 与图标

- **7 套内置主题**：`catppuccin-mocha` *（默认）*、`tokyo-night`、`nord`、`dracula`、`gruvbox`、`default`、`minimal`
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

# 全局参数：
xsl -h | --help | help [subcommand]   # 查看总帮助或指定子命令帮助
xsl -v | --version                    # 输出 CLI 版本号
```

| 子命令 | 说明与参数 |
| :--- | :--- |
| `tui` / `config` | 启动交互式 Ink TUI 配置界面。参数：`--config <文件>`、`--home <目录>` |
| `render` *（或管道输入）* | 解析 stdin JSON 并输出渲染后的状态栏。参数：`--harness <id>`（支持别名 `claude-code`、`cc`、`antigravity`）、`--format <ansi\|plain\|json>`、`--plain`、`--json`、`--width <列数>`、`--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`、`--config <文件>`、`--no-enrich`（`--skip-enrichers`） |
| `install [target]` | 安装至 `claude \| agy \| grok \| codex \| all`（省略目标则输出宿主检测状态表）。参数：`--dry-run`（`-n`）、`--mode <global\|npx\|local>`、`--local-bin <路径>`、`--codex-mode <mcp\|legacy>`、`--force`（`-f`，在 `all` 模式下包含未检测到的宿主）、`--home <目录>`、`--json` |
| `uninstall [target]` | 安全卸载 `claude \| agy \| grok \| codex \| all`（省略目标则输出宿主检测状态表）。参数：`--dry-run`（`-n`）、`--codex-mode <mcp\|legacy>`、`--force`（`-f`，强制移除第三方自定义 Hook）、`--home <目录>`、`--json` |
| `preview [target]` | 使用内置仿真数据在终端静态预览（可选位置参数 `claude \| agy \| grok \| codex \| all`）。参数：`--all`（`-a`）、`--harness <id>`、`--width <列数>`、`--theme <主题>`、`--format <ansi\|plain\|json>`、`--plain`、`--json`、`--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`、`--config <文件>`、`--allow-custom-commands`（显式允许在预览中执行 `custom-command` Shell 命令，默认禁用） |
| `doctor` | 全面诊断 Node.js `>=20`、本机已安装 CLI（`claude`/`agy`/`grok`/`codex`）、配置文件告警、Nerd Font/Powerline 字形自检及进程内渲染管线耗时基准（5 轮，`skipEnrichers`）。参数：`--json`、`--home <目录>`、`--config <文件>` |
| `capture` | 透明抓包代理模式：正常渲染状态栏的同时将真实宿主 stdin payload 记录至 `~/.config/xstatusline/captures/`（或 `--out`，权限 `0o600` 仅属主可读）以便排障。参数：`--harness <id>`、`--out <目录>`（`--out-dir`）、`--redact`、`--width <列数>`、`--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`、`--config <文件>`、`--home <目录>`、`--no-enrich`（`--skip-enrichers`） |
| `export [file]` | 将当前配置导出为标准 `settings.json` 或紧凑的 `xsl1:...` 分享码（stdout 保持纯净以便管道传输；写文件采用原子落盘，目标已存在时需传 `--force`）。参数：`-o` / `--output <文件>`（`-` 表示 stdout）、`--format <json\|code>`、`--code`、`-c` / `--clipboard`、`--compact`、`--strip-commands`、`-f` / `--force`（覆盖前创建 `.bak` 备份）、`--config <文件>` |
| `import [source]` | 从 JSON/分享码文件、`xsl1:...` 分享码、`-`（或管道 stdin）或系统剪贴板导入配置，自动识别原生 `xstatusline` JSON、`xsl1:...` 分享码与 `ccstatusline`（v1–v3）。检测到 `custom-command` 时默认拦截写盘，需显式传入 `--allow-commands` 或 `--strip-commands`。参数：`--from <auto\|xstatusline\|ccstatusline>`（默认 `auto`；`--from ccstatusline` 省略路径时仍默认读取 `~/.config/ccstatusline/settings.json`）、`--path <文件>`、`--code <字符串>`、`-c` / `--clipboard`、`--output <文件>`（`--config <文件>`）、`--allow-commands`、`--strip-commands`、`-n` / `--dry-run`、`-f` / `--force`（覆盖前自动创建 `.bak` 备份）、`--json` |
| `mcp` / `serve` | 启动面向 Codex CLI（`>=0.173.0`）的 stdio JSON-RPC 2.0 MCP 状态栏服务，支持 `settings.json` 实时热重载。参数：`--harness <codex>`、`--capture-dir <目录>`（`--capture <目录>`）、`--redact`、`--config <文件>`、`--no-enrich`（`--skip-enrichers`） |
| `help [subcommand]` | 查看全局帮助或指定子命令帮助（如 `xsl help install`）。 |

### 导出、分享码与配置迁移

```bash
# 1. 导出 / 导入标准 JSON 文件（可直接配合 --config 与 dotfiles 管理）
xsl export -o ./my-statusline.json
xsl preview --all --config ./my-statusline.json
xsl import ./my-statusline.json --dry-run
xsl import ./my-statusline.json --force              # 写入前自动创建带时间戳的 .bak 备份

# 2. 通过紧凑的 xsl1:... 分享码分享配置
xsl export --code                                    # 将 xsl1:... 输出至纯净 stdout
xsl import "xsl1:..." --dry-run                      # 也可使用 --code "xsl1:..."

# 3. 通过系统剪贴板一键流转
xsl export --code --clipboard                        # 直接复制分享码到剪贴板
xsl import --clipboard --dry-run                     # 自动识别原生 JSON、xsl1: 与 ccstatusline

# 4. 管道对接导出与导入（通过 `-` 或非 TTY 管道自动读取 stdin）
xsl export | xsl import - --dry-run

# 5. 安全处理 custom-command 自定义命令
xsl export --code --strip-commands --clipboard       # 分享前自动脱敏移除自定义命令
xsl import ./shared.json --strip-commands --force    # 导入时移除所有 custom-command
xsl import ./shared.json --allow-commands --force    # 审查后显式信任并保留自定义命令

# 6. 从 ccstatusline（v1–v3）迁移
xsl import --from ccstatusline --dry-run             # 默认读取 ~/.config/ccstatusline/settings.json
xsl import --from ccstatusline --path ./ccstatusline.json --force
```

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
  "flexMode": "full-until-compact",
  "truncateMode": "smart",
  "globalBold": false,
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
      { "id": "2", "type": "model", "showReasoning": true },
      { "id": "3", "type": "context-bar", "width": 10, "warnAt": 70, "dangerAt": 85, "showPercentage": false, "merge": "merge" },
      { "id": "4", "type": "context-percentage", "mode": "used" },
      { "id": "5", "type": "flex-separator" },
      { "id": "6", "type": "rate-limit-5h", "showReset": true },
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
      "theme": "tokyo-night"
    }
  }
}
```

### 配置项参考

- **顶层与按宿主覆盖字段**（`overrides.claude | agy | grok | codex | generic`）：
  - `theme`：`catppuccin-mocha` \| `tokyo-night` \| `nord` \| `dracula` \| `gruvbox` \| `default` \| `minimal`
  - `colorLevel`：`none` \| `16` \| `256` \| `truecolor`（同时受终端色彩能力及 `NO_COLOR`/`FORCE_COLOR` 约束）
  - `iconStyle`：`emoji+nerd` \| `emoji` \| `nerd` \| `text` \| `none`
  - `defaultSeparator` / `defaultPadding`：默认分隔符与内边距（支持空字符串 `""` 实现紧凑排版）
  - `flexMode`：`full`（占满终端宽度）\| `full-minus-40`（预留 40 列，下限 60 列）\| `full-until-compact`（Claude 上下文达到 `>= 70%` 后自动收缩）
  - `truncateMode`：`smart`（先按优先级移除低优先级胶囊，再省略号截断）\| `drop` \| `ellipsis` \| `none`
  - `globalBold`、`globalFg`、`globalBg`：全局粗体与兜底前景色/背景色覆盖
  - `maxLines`：整数 `1`–`10`（全局或按宿主限制最大渲染行数）
  - `lines`：Widget 行数组（在 `overrides.<harness>.lines` 中可为指定宿主独立覆盖整套行与 Widget 布局）
  - `powerline`：`{ enabled, style, startCap, endCap, autoAlign, continueThemeAcrossLines }`
  - `codex`：`{ mode: "mcp" | "legacy", compact?: boolean, maxItems?: 1..20 }`（也可在 TUI **Terminal Options** 直接配置）
- **通用 Widget 字段**：`fg`、`bg`（支持 `#RRGGBB`、`#RGB`、`ansi256:N`、ANSI 命名色或主题语义 token 如 `accent`、`warn`、`danger`、`widgets.cwd`）、`bold`、`dim`、`label`、`rawValue`、`merge`（`off` \| `merge` \| `merge-no-pad`）、`priority`（`0`–`100`）、`maxLength`、`hideWhenZero`。

### 环境变量

| 变量名 | 作用说明 |
| :--- | :--- |
| `XSTATUSLINE_CONFIG` | 显式指定 `settings.json` 路径（最高优先级） |
| `XDG_CONFIG_HOME` | 基础配置目录（`$XDG_CONFIG_HOME/xstatusline/settings.json`） |
| `XDG_CACHE_HOME` | 私有缓存基础目录（`$XDG_CACHE_HOME/xstatusline`，默认 `~/.cache/xstatusline`，权限 `0o700`） |
| `GROK_HOME` | 自定义 Grok CLI 数据目录（`$GROK_HOME/config.toml`、`auth.json` 与 `.usage-cache.json`） |
| `XSTATUSLINE_NO_NETWORK` | 设为 `1` / `true` / `yes` 以完全禁用 Grok 额度联网与 CLI 刷新 |
| `GROK_CLI_CHAT_PROXY_BASE_URL` | 覆盖 Grok 额度查询的账单代理基地址 |
| `XSTATUSLINE_REVIEW_HOSTS` | 逗号分隔的 `pr-status` 自托管/企业版 GitHub 或 GitLab 主机白名单（如 `gitlab.corp.example,github:git.internal`；默认仅精确匹配 `github.com` 与 `gitlab.com`） |
| `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY` | Grok 额度请求代理配置（macOS 下也会自动读取 `scutil --proxy` 系统代理） |
| `NO_COLOR` / `FORCE_COLOR` | 关闭 ANSI 颜色输出（`NO_COLOR=1`）或强制色彩等级（`0`–`3`） |
| `COLUMNS` | 显式覆盖终端列宽 |
| `TMUX` / `TMUX_PANE` | 在管道非 TTY 环境下启用 `tmux` 当前窗格宽度实时探测 |

### 隐私、安全与外部命令

- **`custom-command` 安全边界**：`custom-command` 仅从用户个人的全局配置文件（`~/.config/xstatusline/settings.json`）读取并执行，绝不加载代码仓库本地配置，防止不可信项目注入任意 Shell 命令。TUI 实时预览、`xsl doctor` 以及未传 `--allow-custom-commands` 的 `xsl preview` 均默认禁止执行 `custom-command`。导入外部配置或分享码时，`xstatusline` 会全量扫描顶层 `lines` 与各宿主 `overrides` 中的 `custom-command`：CLI 默认拦截写盘并逐条列出待执行命令，需显式传入 `--allow-commands` 放行或 `--strip-commands` 剥离；交互式 TUI 则会弹出安全审查弹窗，确认后才加载至草稿。对外分享配置时，可使用 `--strip-commands`（或在 TUI 中开启 **Strip Custom Commands**）一键移除自定义命令。
- **Grok 额度增强**：在 Grok 下配置了任意额度 Widget（`rate-limit-5h` 或 `rate-limit-weekly`——注意默认布局包含 `rate-limit-5h`）时，`xstatusline` 会优先调用 `grok usage --json`，若不可用或失败则回退读取 `~/.grok/auth.json`（或 `$GROK_HOME/auth.json`）中的 OAuth/OIDC 凭据请求 `https://cli-chat-proxy.grok.com/v1/billing?format=credits`（缓存于 `~/.grok/.usage-cache.json`，TTL 300 秒）。设置 `XSTATUSLINE_NO_NETWORK=1`、传入 `--no-enrich` 或从 Grok 配置中移除额度 Widget 即可完全关闭。
- **按需启用的 `pr-status` 查询**：默认布局未启用。手动添加后，会读取 `~/.ssh/config` 解析 SSH 别名，默认仅针对精确匹配的 `github.com` 与 `gitlab.com` 远程调用 `gh` / `glab`（如需自托管域名请通过 `XSTATUSLINE_REVIEW_HOSTS` 显式放行；也可通过 `--no-enrich` 跳过）。
- **本地 Git、Transcript 与 Codex MCP 探测**：Git 与 Transcript 增强器仅使用参数数组调用本地 `git`（`execFile`，无 Shell 拼接）并读取宿主提供的日志路径；Codex MCP 服务可能调用本地 `ps`、`lsof`（或读取 `/proc/<pid>/cwd`）、`stty` 与 `tmux` 探测工作目录和终端列宽。传入 `--no-enrich` 可跳过上述外部增强与探测。
- **私有缓存与安全备份**：运行时缓存保存于 `$XDG_CACHE_HOME/xstatusline` 或 `~/.cache/xstatusline`（权限 `0o700`）；宿主与自身配置均以原子写入落盘（新文件默认 `0o600`，保留 dotfiles 符号链接与原有权限）并创建带时间戳的 `.bak` 备份。完整安全说明请参阅 [`SECURITY.md`](./SECURITY.md)。

---

<a id="排障与诊断"></a>
## ◈ 排障与诊断

- **优先运行 `xsl doctor`**：一键检查 Node.js `>=20`、配置文件告警、四大宿主 CLI 检测状态与版本、Powerline/Nerd Font 字形展示以及进程内渲染管线耗时（可加 `--json` 输出结构化报告）。
- **图标乱码或显示 `[?]` 方块**：安装任意 [Nerd Font](https://www.nerdfonts.com/) 并在终端启用；或在 `xsl` → **Powerline & Themes** 中将 `Icon Style` 设为 `emoji`（或 `text`），并将 `Separator Style` 设为 `none`（纯色胶囊）或关闭 `Powerline Mode`。
- **安全抓取宿主真实 payload 排障**：临时将宿主命令指向 `xsl capture --redact`（默认保存至 `~/.config/xstatusline/captures/`，可用 `--out <目录>` 指定），或向 Codex MCP 传入 `xsl mcp --harness codex --capture-dir ./captures --redact`（保存至 `./captures`）。落盘前会自动脱敏邮箱、Home 路径与凭据，并以 `0o600` 权限写入。
- **Codex CLI MCP 状态栏未生效**：
  - 确认 Codex CLI 版本为 `>=0.173.0`（`codex --version`）。
  - 运行 `xsl doctor` 核对 `~/.codex/config.toml` 中的 `[features] tui_extensions_statusline = true`、`[mcp_servers.xstatusline]` 与 `[tui] status_line_provider`。
  - 修改并保存 `settings.json` 后会在下次 MCP 轮询自动生效，无需重启 Codex。
  - 旧版 Codex 可通过 `xsl install codex --codex-mode legacy` 降级使用内置 `status_line`。
- **受限网络下 Grok 额度缺失或变慢**：Grok 额度增强会缓存至 `~/.grok/.usage-cache.json`（TTL 300 秒）并遵循 `HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 及 macOS 系统代理；如需严格离线，请设置 `XSTATUSLINE_NO_NETWORK=1`。
- **新会话启动时显示暗色 `0`**：兼容的指标类 Widget 在首轮完成前显示暗色零基线以避免排版跳动；为对应 Widget 设置 `"hideWhenZero": true`（或在 `WidgetConfigModal` 开启 **Hide When Zero**）即可在产生数据前隐藏。
- **`tmux` 或窄分屏下宽度不准**：默认按 `COLUMNS` → `tmux` 窗格宽度（`$TMUX` + `$TMUX_PANE`）→ 控制/父进程 TTY 顺序自动探测；可通过 `--width <列数>` 或 `COLUMNS` 手动测试或固定宽度。

---

## ◈ 架构概览

`xstatusline` 将轻量级非交互渲染热路径与懒加载 Ink TUI 彻底解耦：

```text
src/cli.ts  （零静态 react / ink / smol-toml 依赖）
 ├─ 渲染热路径：render / capture / preview / mcp
 │   └─ src/core/pipeline.ts
 │       ├─ src/adapters/    （claude、agy、grok、codex、generic 与自动探测）
 │       ├─ src/enrichers/   （git、transcript、grok-usage、startup-cache、按需 PR/MR）
 │       ├─ src/widgets/     （47 个 Widget -> 统一 RenderedLine 中间表示 IR）
 │       └─ src/render/      （ansi Powerline/普通样式、plain/json 调试、codex-ui 树）
 ├─ 宿主与配置管理：install / uninstall / doctor / export / import
 │   ├─ src/installers/      （原子 JSON 与注释保留式 TOML 编辑 + .bak 备份）
 │   └─ src/config/          （Zod 校验、默认配置、按宿主覆盖、配置导出/导入与分享码）
 ├─ Codex MCP 服务：src/mcp/codex-server.ts（零依赖 stdio JSON-RPC 2.0 + EMA 吞吐率追踪）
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

- **[`ccstatusline`](https://github.com/sirmalloc/ccstatusline)** —— 特别感谢其在终端状态栏交互体验上的开创性设计，启发了本项目的键盘驱动配置流程与 Powerline 视觉范式。现有 `ccstatusline`（v1–v3）用户可随时通过 `xsl import --from ccstatusline` 一键导入配置。
- **[Ink](https://github.com/vadimdemedes/ink) 与 [React](https://react.dev/)** —— 为交互式终端配置 TUI 提供底层驱动。
- **[Catppuccin](https://catppuccin.com/)、[Tokyo Night](https://github.com/enkia/tokyo-night-vscode-theme)、[Nord](https://www.nordtheme.com/)、[Dracula](https://draculatheme.com/) 与 [Gruvbox](https://github.com/morhetz/gruvbox)** —— 为内置配色主题提供色彩灵感。
- **[Nerd Fonts](https://www.nerdfonts.com/)** —— 为终端内的 Powerline 分隔符与开发者图标提供字形支持。

---

## ◈ 开源协议

[MIT](./LICENSE)
