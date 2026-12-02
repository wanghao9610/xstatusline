<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img src="./assets/banner-dark.svg" alt="xstatusline (xsl)" width="540" />
  </picture>
</h1>

<p>
  <strong>One statusline studio for every terminal coding agent.</strong><br />
  <em>Native support for Claude Code, Antigravity (<code>agy</code>), Grok &amp; Codex · 47 widgets · 7 themes · <code>&lt;50ms</code> hot path</em>
</p>

<p>
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-38bdf8?style=flat-square&logo=node.js&logoColor=white&labelColor=1e293b" alt="Node.js >=20" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.x-818cf8?style=flat-square&logo=typescript&logoColor=white&labelColor=1e293b" alt="TypeScript 5.x" /></a>
  <a href="#supported-harnesses"><img src="https://img.shields.io/badge/Harnesses-Claude%20%7C%20AGY%20%7C%20Grok%20%7C%20Codex-a78bfa?style=flat-square&labelColor=1e293b" alt="Supported Harnesses" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-f472b6?style=flat-square&labelColor=1e293b" alt="License: MIT" /></a>
</p>

<p>
  <a href="#highlights">Highlights</a> ·
  <a href="#supported-harnesses">Harnesses</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#interactive-tui">Interactive Studio</a> ·
  <a href="#built-in-widgets">Widgets (47)</a> ·
  <a href="#cli-reference">CLI</a> ·
  <a href="#configuration">Config</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="#changelog">Changelog</a>
</p>

<br />

<p>
  <img src="./assets/demo.gif" alt="xstatusline interactive TUI walkthrough showing multi-harness preview, live widget editing, Powerline themes, and per-harness overrides" width="840" />
</p>

<p><sub>Live multi-harness preview · 4-harness Compare Mode (<code>v</code>) · searchable Widget Picker · real-time Powerline &amp; themes · Solar Amber per-harness overrides</sub></p>

</div>

---

`xstatusline` (short alias `xsl`) is a fast, keyboard-driven **Cross-CLI** statusline for **every major terminal coding agent CLI**. Maintain a single configuration file to get 47 built-in widgets, 7 curated themes, Powerline pills, per-harness overrides, a live 4-harness Ink TUI, and non-destructive installers — all backed by a sub-50ms hot rendering path.

---

<a id="highlights"></a>
## ◈ Highlights

- **One Config, Every Agent CLI**: Configure once in `~/.config/xstatusline/settings.json` and render natively across **Claude Code**, **Antigravity CLI (`agy`)**, **Grok CLI**, **Codex CLI**, plus a **`generic`** fallback adapter for custom JSON-emitting CLIs.
- **Native Codex CLI MCP Provider**: Includes a built-in stdio JSON-RPC 2.0 MCP server (`xstatusline mcp --harness codex`) implementing `tools/list` and `resources/read` to emit Codex's structured UI Tree with live `settings.json` hot-reload — alongside an optional `--codex-mode legacy` fallback for older builds.
- **Sub-50ms Hot-Path Rendering**: Strict cold/hot path separation keeps `react` and `ink` out of the non-interactive rendering entry point, respecting `agy`'s 300ms throttle, Claude Code's debounce & 5-column footer margin, and Grok's 5-line / 1024-char ANSI-inclusive line cap.
- **Graceful Degradation & Turn-0 Stability**: Widgets unsupported by the active harness hide automatically and collapse orphan separators or Powerline transitions with zero broken arrows or `│ │` artifacts. Compatible metric widgets show dimmed zero baselines on turn 0 (configurable via `hideWhenZero: true`), while a 15-minute startup cache hydrates recent quotas and context limits immediately.
- **Keyboard-Driven Interactive TUI**: Features a sticky live preview (`Tab` / `1–4` to switch harnesses, `v` for 4-harness side-by-side comparison, `w` to simulate narrow terminals), `↑/↓` + Vim `j/k` navigation, live-synced widget options, ANSI 256 & `#RRGGBB` color pickers, a Quick Emoji strip, and reusable **Harness Override Scopes**.
- **Safe, Non-Destructive Installers**: Previews exact unified diffs via `--dry-run`, creates timestamped `.bak` backups before writing, preserves existing comments, blank lines, and unrelated tables in TOML (`~/.grok/config.toml` & `~/.codex/config.toml`) with `smol-toml` pre-write validation, warns and backs up existing custom hooks during `install`, and protects third-party hooks during `uninstall` unless `--force` is passed.
- **Portable Config Export, Share Codes & Safe Import**: Back up or share setups via clean `settings.json` files, compact `xsl1:...` share codes, stdin pipes, or the system clipboard — from either the CLI (`xsl export` / `xsl import`) or the interactive TUI — with automatic format detection (native JSON, share codes, `ccstatusline` v1–v3) and built-in `custom-command` security review.

---

<a id="supported-harnesses"></a>
## ◈ Supported Harnesses

| Harness | Host Config File | Config Key / Section | Protocol | Highlights & Guards |
| :--- | :--- | :--- | :--- | :--- |
| **✻ Claude Code** (`claude`) | `~/.claude/settings.json` | `statusLine: { type: "command", command, padding: 0 }` | `stdin` JSON → `stdout` ANSI | Preserves `refreshInterval` & `hideVimModeIndicator`; reserves 5-col Ink footer margin; live TTY & `tmux` pane width probe; native `rate_limits`, `prompt_cache`, `pr`, `output_style`, `thinking`, `lines-changed`, `fast-mode`, and `vim-mode` |
| **✦ Antigravity CLI** (`agy`) | `~/.gemini/antigravity-cli/settings.json` | `statusLine: { type: "command", command, padding: 0, enabled: true, stack_with_default }` | `stdin` JSON → `stdout` ANSI | Always writes a valid object (never a boolean); preserves `stack_with_default`; symmetric 2-col horizontal margin & `tmux` pane width guard; model-family quota matching, `banked_resets`, `ai_credits`, `subagents`, `sandbox`, `cycle_mode`, `tool_confirmation_pending`, and transcript speed/compaction stats |
| **⊘ Grok CLI** (`grok`) | `~/.grok/config.toml` (or `$GROK_HOME/config.toml`) | `[ui.status_line]` (`type = "command"`, `command`, `padding = 0`, `refresh_interval = 300`) | `stdin` JSON → `stdout` ANSI | Comment-preserving TOML update; sets `refresh_interval = 300` while preserving custom values; enriches `rate-limit-weekly` via `~/.grok/.usage-cache.json` / `grok usage --json` / proxy-aware billing API (disable with `XSTATUSLINE_NO_NETWORK=1`) and session-delta speed fallback; native `turn-timer`, `token-speed`, `cache-rate`, `git-remote`, `session-name`; enforces 5-line & 1024-char ANSI-inclusive cap |
| **❖ Codex CLI** (`codex` `>=0.173.0`) | `~/.codex/config.toml` | `[features]` `tui_extensions_statusline = true`<br>`[mcp_servers.xstatusline]`<br>`[tui]` `status_line_provider = { server = "xstatusline", tool = "statusline" }` | Stdio MCP JSON-RPC 2.0 → Structured UI Tree | Comment-preserving TOML update; live `settings.json` hot-reload; stateful per-thread MCP delta speed tracker; inclusive cache-rate denominator, `fast-mode` (`service_tier === "fast"`), `permissions` (`sandbox`), `approval` (`cycle-mode`), `total_credits`; supports `codex.compact`, `codex.maxItems`, and `--codex-mode legacy` |
| **▸ Generic CLI** (`generic`) | Manual pipe / custom hook | `xstatusline --harness generic` | `stdin` JSON → `stdout` ANSI | Fallback adapter for custom JSON-emitting CLIs (accepts `harness_name`, `model`, `context_window`, `cost`, `workspace`, `vcs`/`git`, `effort`, `vim`, `session_name`, `agent_state`, `version`, `transcript_path`); customizable via `overrides.generic` |

---

<a id="quick-start"></a>
## ◈ Quick Start

### Launch the Interactive Studio

```bash
# Clone, build, and launch from source (requires Node.js >=20 and pnpm)
git clone https://github.com/wanghao9610/xstatusline.git
cd xstatusline
pnpm install
pnpm build
node dist/cli.js

# Optional: link `xstatusline` and `xsl` globally from your local build
npm link
xsl

# Via npm (coming soon — available once published to npm)
# npx xstatusline
# npm install -g xstatusline && xsl
```

### Preview & Install Hooks

Preview host config diffs first with `--dry-run`, then install with automatic `.bak` backups:

```bash
# Inspect detected CLIs and current hook status without modifying any files
xsl install

# Preview unified diffs for all detected CLIs (dry run)
xsl install all --dry-run

# Install into all detected CLIs (automatically creates timestamped .bak backups)
xsl install all

# Or install a single harness (aliases: claude-code, cc, antigravity)
xsl install claude
xsl install agy
xsl install grok
xsl install codex                     # Default: Codex MCP UI-Tree provider (>=0.173.0)
xsl install codex --codex-mode legacy # Optional: Codex built-in status_line items

# Point host hooks at a local build path (ideal when running from source)
xsl install all --mode local
xsl install claude --mode local --local-bin ./dist/cli.js

# Or use npx invocation mode (available once published to npm)
# xsl install all --mode npx
```

If a harness already has a third-party custom statusline command, `install` warns you and creates a timestamped `.bak` backup before updating. Pass `--force` with `install all` to also configure CLIs not currently found on your `PATH`.

### Verify & Diagnose

```bash
# Render realistic side-by-side fixture previews for all 4 harnesses
xsl preview --all --width 100

# Run full diagnostics (Node.js version, detected CLIs, glyphs, config warnings, render latency)
xsl doctor
```

### Safe Uninstall

```bash
xsl uninstall claude --dry-run
xsl uninstall all
```

Third-party statusline hooks and personal shell scripts are never removed during `uninstall` unless you explicitly pass `--force`. For Codex CLI, `uninstall codex` removes the `xstatusline` MCP server and resets `[tui] status_line_provider` while preserving `[features] tui_extensions_statusline = true` so other Codex TUI extensions keep working.

---

<a id="interactive-tui"></a>
## ◈ Interactive Studio

Run `xsl` (or `xstatusline`, `xsl tui`, `xsl config`) in an interactive terminal to open the lazy-loaded Ink configurator with a sticky live preview at the top:

- **Live Multi-Harness Preview**: Press `Tab` or `1`–`4` to switch the top preview across **Claude Code**, **Antigravity (`agy`)**, **Grok**, and **Codex**. Press `v` to toggle **4-Harness Compare Mode**, and `w` to cycle simulated terminal widths (`Auto → 120 → 80 → 60`) to inspect truncation live.
- **Harness Override Scopes**: Open `🔀 Harness Overrides` to enter a per-harness scope (`[✻ Claude Override]`, `[✦ AGY Override]`, `[⊘ Grok Override]`, `[❖ Codex Override]`). The same **Edit Lines**, **Edit Colors**, **Powerline & Themes**, **Terminal Options**, and **Scope Overrides** screens edit only that harness while unset fields inherit cleanly from Global — press `r` on any field to reset it back to Global.
- **Live-Synced Widget Options**: Adjusting options inside `WidgetConfigModal` updates the sticky preview immediately (and is included when pressing `Ctrl+S`); press `Esc` to keep changes and close.
- **Safe Install Center**: Open `🔌 Install & Manage Harnesses` to inspect detected CLI binaries, versions, and hook states, switch invocation mode (`global` / `npx` / `local`), review exact JSON/TOML diffs in a confirmation modal before writing, install all detected harnesses in one keypress (`A`), run `🩺 Doctor`, or import an existing `ccstatusline` config (`I`).
- **Config Export, Share Codes & Safe Import**: Open `📦 Export / Import Config` from the Main Menu to export your live draft (even before saving) to a JSON file (`./xstatusline-config.json` by default, with overwrite confirmation and `.bak` backup), copy a compact `xsl1:...` share code (falling back to an inline viewer card if the clipboard is unavailable), or copy formatted JSON to the clipboard, with a `🔒 Strip Custom Commands` toggle to sanitize shell commands before sharing. Import from a file (`~` expansion & drag-and-drop quote trimming), system clipboard, or pasted share code/JSON with automatic format detection (`xstatusline` JSON, `xsl1:...`, `ccstatusline` v1–v3). Whenever an imported config contains `custom-command` widgets (including importing `ccstatusline` via `I` in Install Center), a security review modal prompts you to **Strip custom commands & load preview**, **Trust & keep commands**, or **Cancel**; imported configs load into your live draft for 4-harness preview before saving with `Ctrl+S` (creating an automatic `.bak` backup of your previous `settings.json`).
- **Smart Input Lock**: While typing in search filters, custom text fields, modal path/paste inputs, or `#RRGGBB` hex inputs, single-key navigation shortcuts (`j`/`k`/`Tab`/`v`/`w`/`1–4`) pause automatically so typing never triggers accidental navigation.

### Keybindings

| Context | Key(s) | Action |
| :--- | :--- | :--- |
| **Global** *(non-input)* | `Tab` / `1`–`4` | Switch live preview harness (`Claude` / `AGY` / `Grok` / `Codex`) |
| **Global** *(non-input)* | `v` | Toggle single-harness preview vs 4-harness Compare Mode |
| **Global** *(non-input)* | `w` | Cycle simulated preview width (`Auto → 120 → 80 → 60`) |
| **Global** | `Ctrl+S` | Save configuration immediately to `settings.json` (auto-creates a `.bak` backup after TUI imports) |
| **Global** | `Ctrl+C` | Safe exit (prompts confirmation on unsaved changes while preserving current screen state) |
| **Menus & Lists** | `↑` / `↓` or `j` / `k` | Move selection up / down |
| **Menus & Lists** | `Enter` / `Esc` | Confirm / go back (from an Override Scope Main Menu, `Esc` returns to Global scope) |
| **Line List (`LineSelector`)** | `Shift+↑/↓` or `K` / `J` | Reorder lines up / down |
| **Line List (`LineSelector`)** | `Enter` / `c` | Edit line widgets (`ItemsEditor`) / jump to line colors (`ColorMenu`; `Esc` returns here) |
| **Line List (`LineSelector`)** | `a` / `d` | Add a new line / delete selected line (confirms non-empty lines; preserves at least 1 line) |
| **Edit Widgets (`ItemsEditor`)** | `Enter` → `↑`/`↓` (`j`/`k`) → `Enter`/`Esc`/`Space` | Grab selected widget, reorder, and drop (`Shift+↑/↓` or `K`/`J` also reorder directly) |
| **Edit Widgets (`ItemsEditor`)** | `←` / `→` | Cycle widget type in place |
| **Edit Widgets (`ItemsEditor`)** | `a` / `c` / `d` | Open searchable `WidgetPicker` (`Enter` on an empty line) / duplicate selected widget below / delete widget |
| **Edit Widgets (`ItemsEditor`)** | `m` / `r` / `e` | Cycle merge mode (`off → merge → merge-no-pad`) / toggle `rawValue` / open live-synced `WidgetConfigModal` |
| **Widget Picker (`WidgetPicker`)** | Type / `Tab` / `Shift+Tab` | Live filter widgets / cycle category tabs forward or backward |
| **Widget Options (`WidgetConfigModal`)** | `↑`/`↓` · `←`/`→`/`Space`/`Enter` · `Esc` | Switch field · toggle boolean / cycle enum / pick emoji · keep changes & close |
| **Edit Colors (`ColorMenu`)** | `←` / `→` · `f` / `b` | Cycle color presets · switch FG/BG target / toggle bold |
| **Edit Colors (`ColorMenu`)** | `a` / `h` | Open ANSI 256 grid (`↑↓←→`/`hjkl` navigate, `Enter` pick) / enter `#RRGGBB` hex |
| **Edit Colors (`ColorMenu`)** | `c` / `r` / `[` `]` | Clone theme palette to line / reset widget color / switch between lines |
| **Powerline, Terminal & Overrides** | `←`/`→`/`Space`/`Enter` · `a`/`h` · `r` | Adjust setting (incl. `Codex Render Mode`, `Codex Compact Mode`, `Codex Max Items`) · ANSI 256 / Hex picker (Global FG/BG) · clear color or reset overridden field to Global |
| **Harness Overrides** | `Enter` / `r` / `g` | Enter harness override scope / reset selected harness overrides / return to Global scope |
| **Install Center** | `←` / `→` | Switch command mode (`global` / `npx` / `local`) |
| **Install Center** | `Enter` / `A` | Preview diff & install/uninstall selected / install all detected uninstalled harnesses (`Enter`/`y` confirm, `Esc`/`n` cancel) |
| **Install Center** | `I` / `D` | Import `ccstatusline` config / open `Doctor` diagnostics |
| **Export / Import (`TransferMenu`)** | `Enter` · `←`/`→`/`Space` | Run selected export/import action · toggle `Strip Custom Commands` |
| **Text Input Modal (`TextInputModal`)** | `Enter` / `Ctrl+U` / `Esc` | Submit file path or pasted share code/JSON / clear input / cancel |
| **Import Security Modal (`ImportSecurityModal`)** | `↑`/`↓` (`j`/`k`) + `Enter` · `V` · `S` / `A` / `Esc` | Review detected `custom-command` widgets · expand/collapse all commands (`V`) · strip & load (`S`) / trust & keep (`A`) / cancel (`Esc`) |

---

<a id="built-in-widgets"></a>
## ◈ Built-in Widgets (47)

Legend: **🟢 Native** (emitted directly by the host CLI) · **🔵 Enriched** (populated via cached local Git/transcript/PR/usage enrichers or stateful MCP delta tracker) · **⚫ Auto-hidden** (gracefully omitted with zero orphan separators).

> **Turn-0 Zero-Baseline Behavior**: Compatible (`🟢`/`🔵`) metric widgets (`context-bar`, `context-percentage`, `context-usable`, `context-length`, `tokens-input`, `tokens-output`, `tokens-cached`, `tokens-total`, `token-speed`, `cache-rate`, `cache-timer`, `session-cost`, `cost-rate`, `session-clock`, `api-duration`) render a dimmed zero baseline before the first turn finishes so your statusline layout stays steady. Set `"hideWhenZero": true` on any widget to hide it until non-zero data arrives.

### Harness & Session (18)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `harness` | Harness Badge | Active CLI harness badge (`✻ CLAUDE`, `✦ AGY`, `⊘ GROK`, `❖ CODEX`) | 🟢 | 🟢 | 🟢 | 🟢 | `style`: `badge` \| `compact` \| `icon` \| `full` |
| `session-clock` | Session Clock | Cumulative elapsed session duration (`12m 34s`) | 🟢 | 🔵 | 🟢 | ⚫ | `hideWhenZero` (`false`), `rawValue` |
| `api-duration` | API Duration | Cumulative active API time with optional session ratio (`API 2m 26s (18%)`) | 🟢 | 🔵 | 🟢 | ⚫ | `showRatio` (`true`), `hideWhenZero` (`false`) |
| `turn-timer` | Turn Timer | Active turn duration with subsecond precision (`1.4s`) | ⚫ | ⚫ | 🟢 | ⚫ | `rawValue` |
| `turn-count` | Turn Count | User turn count and detected compactions (`8 turns` / `8t · 1c`) | 🔵 | 🔵 | 🔵 | ⚫ | `showCompactions` (`true`), `hideWhenZero` (`true`) |
| `session-name` | Session Name | Active conversation / thread title | 🟢 | 🟢 | 🟢 | 🟢 | `maxLength` (default `24`) |
| `agent-state` | Agent State | Live agent activity (`thinking`, `working`, `tool_use`, `idle`) | ⚫ | 🟢 | ⚫ | 🟢 | `showIcon` (`true`) |
| `subagents` | Subagents | Running/total subagents with optional role list (`2/3 agents`) | ⚫ | 🟢 | ⚫ | ⚫ | `showRoles` (`false`), `hideWhenZero` (`true`), `showIcon` |
| `sandbox` | Sandbox Status | Execution sandbox or permission profile (`sandbox` / `unsandboxed`) | ⚫ | 🟢 | ⚫ | 🟢 | `style`: `text` \| `badge` \| `profile`, `hideWhenOff` (`false`), `showIcon` |
| `cycle-mode` | Cycle / Approval Mode | Agent cycle mode (`⚡ Auto`, `◫ Plan`) or Codex approval policy (`on-request`) | ⚫ | 🟢 | ⚫ | 🟢 | `style`: `text` \| `badge` |
| `output-style` | Output Style | Active Claude Code output style (auto-hides `"default"` by default) | 🟢 | ⚫ | ⚫ | ⚫ | `hideDefault` (`true`), `showIcon` |
| `thinking` | Thinking Indicator | Extended thinking enabled/active indicator (`✦ think`) | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `enabled` \| `active` |
| `tool-confirmation` | Tool Confirmation Alert | High-visibility bold alert when tool approval is pending (`❗ CONFIRM`) | ⚫ | 🟢 | ⚫ | ⚫ | `label` (`CONFIRM`) |
| `effort` | Reasoning Effort | Active reasoning effort level (`low`, `medium`, `high`, `xhigh`, `max`) | 🟢 | 🟢 | 🟢 | 🟢 | `rawValue` |
| `vim-mode` | Vim Mode | Editor Vim mode indicator (`NORMAL` / `INSERT` / `VISUAL`) | 🟢 | 🟢 | ⚫ | ⚫ | `rawValue` |
| `fast-mode` | Fast Mode | Indicator shown when fast inference mode is active (`fast_mode` / Codex `service_tier: "fast"`) | 🟢 | ⚫ | ⚫ | 🟢 | `rawValue` |
| `version` | CLI Version | Host harness CLI version string | 🟢 | 🟢 | 🟢 | 🟢 | `rawValue` |
| `account` | Account & Plan | Subscription plan tier and/or account identifier | ⚫ | 🟢 | ⚫ | 🟢 | `showPlan` (`true`), `showEmail` (`false`) |

### Model, Context, Tokens & Cache (12)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `model` | Model | Active LLM model name with optional reasoning effort | 🟢 | 🟢 | 🟢 | 🟢 | `format`: `full` \| `compact`, `showReasoning` (`true`), `showIcon` |
| `context-bar` | Context Progress Bar | Threshold-colored visual progress bar | 🟢 | 🟢 | 🟢 | 🟢 | `width` (`10`), `style`: `blocks` \| `braille` \| `ascii` \| `dots`, `warnAt` (`70`), `dangerAt` (`85`), `showPercentage` (`false`), `hideWhenZero` |
| `context-percentage` | Context Percentage | Context window used or remaining percentage | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `used` \| `remaining`, `warnAt` (`70`), `dangerAt` (`85`), `hideWhenZero` |
| `context-usable` | Context Usable % | Usage normalized against auto-compact threshold (default `80%`) | 🟢 | 🟢 | 🟢 | 🟢 | `threshold` (`80`), `warnAt` (`70`), `dangerAt` (`85`), `hideWhenZero` |
| `context-length` | Context Length | Used vs max context tokens (e.g. `84.2k/200k`) | 🟢 | 🟢 | 🟢 | 🟢 | `showMax` (`true`), `warnAt` (`70`), `dangerAt` (`85`), `showIcon`, `hideWhenZero` |
| `tokens-input` | Input Tokens | Session/current input token count | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `rawValue` |
| `tokens-output` | Output Tokens | Session/current output token count | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `rawValue` |
| `tokens-cached` | Cached Tokens | Prompt cache read + write token count (`💾 12.4k`) | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`true`), `hideWhenZero`, `rawValue` |
| `tokens-total` | Total Tokens | Total session tokens across input, output, and cache | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `rawValue` |
| `token-speed` | Token Speed | Token throughput (`⚡ 48.2 tok/s`) from API duration, transcript, or MCP delta | 🟢 | 🔵 | 🟢 | 🔵 | `mode`: `output` \| `input` \| `total`, `style`: `default` \| `compact`, `precision` (`1`), `showIcon` (`true`), `hideWhenZero` |
| `cache-rate` | Cache Hit Rate | Prompt cache hit % with per-harness denominator accuracy (`🔥 93% (4m)` / `🧊 74%`) | 🟢 | 🟢 | 🟢 | 🟢 | `scope`: `session` \| `turn`, `showTtl` (`true`), `showMisses` (`false`), `showIcon` (`true`), `hideWhenZero` |
| `cache-timer` | Cache Warm/Cold Timer | Prompt cache warm TTL countdown or cold recache cost (`🔥 4m` / `🧊 cold`) | 🟢 | ⚫ | ⚫ | ⚫ | `showRecacheCost` (`false`), `hideWhenZero` |

### Cost & Quota (7)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `session-cost` | Session Cost | Cumulative session USD cost (`~` prefix when estimated + optional subagent cost) | 🟢 | 🟢 | 🟢 | 🟢 | `precision` (`2`), `showSubagent` (`false`), `hideWhenZero` |
| `cost-rate` | Cost Burn Rate | Spend rate in USD/hour (`$2.14/hr`; dimmed `$0.00/hr` baseline under 10s elapsed unless `hideWhenZero: true`) | 🟢 | 🔵 | 🟢 | ⚫ | `precision` (`2`), `hideWhenZero` (`false`) |
| `lines-changed` | Lines Changed | Session code lines added and removed (`+42 -11`) | 🟢 | ⚫ | ⚫ | ⚫ | `showIcon` |
| `rate-limit-5h` | Rate Limit (5h) | 5-hour rolling quota with pace (`⇡`/`⇣`/`=`), forecast, remaining mode, and reset timer | 🟢 | 🟢 | ⚫ | 🟢 | `mode`: `used` \| `remaining`, `showReset` (`true`), `showPace`, `showForecast`, `showBar`, `warnAt` (`70`), `dangerAt` (`90`) |
| `rate-limit-weekly` | Rate Limit (Weekly) | 7-day / weekly / Grok plan quota (`~/.grok/.usage-cache.json`) with pace, forecast, remaining mode, and reset timer | 🟢 | 🟢 | 🔵 | 🟢 | `mode`: `used` \| `remaining`, `showReset` (`true`), `showPace`, `showForecast`, `showBar`, `warnAt` (`70`), `dangerAt` (`90`) |
| `banked-resets` | Banked Resets | Antigravity banked quota resets remaining and claimable count (`↻ 3 (1 ready)`) | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `showExpiry` (`false`) |
| `ai-credits` | AI Credits | Remaining AI credits (AGY) or credits consumed (Codex) (`480 cr`) | ⚫ | 🟢 | ⚫ | 🟢 | `lowThreshold` (`20`), `hideWhenZero` (`false`) |

### Workspace & Git (6)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `cwd` | Working Directory | Workspace path with optional OSC 8 clickable hyperlink | 🟢 | 🟢 | 🟢 | 🟢 | `format`: `fish` \| `basename` \| `full`, `clickable`: `false` \| `true` \| `file` \| `vscode` \| `cursor` |
| `git-branch` | Git Branch | Active Git or Jujutsu branch name | 🔵 | 🟢 | 🟢 | 🔵 | `showIcon` (`true`) |
| `git-changes` | Git Changes | Dirty flag `*`, conflicts `!N`, ahead/behind `↑↓`, and `+ins -del` diff stats | 🔵 | 🔵 | 🔵 | 🔵 | `showAheadBehind` (`true`), `showDiffStat` (`true`), `showCounts` (`false`) |
| `git-worktree` | Git Worktree | Linked git worktree name | 🟢 | 🔵 | 🟢 | 🔵 | `rawValue` |
| `git-remote` | Git Remote | Repository `owner/repo` with clickable HTTPS link (`dev/xstatusline`) | 🟢 | 🔵 | 🟢 | 🔵 | `format`: `owner/repo` \| `repo`, `clickable` (`true`), `showIcon` |
| `pr-status` | PR / MR Status | Active GitHub PR / GitLab MR `#142 ✓` (lazy cached `gh`/`glab`; 0ms when unused) | 🟢 | 🔵 | 🔵 | 🔵 | `showDraft` (`true`), `showReview` (`true`), `clickable` (`true`), `showIcon` |

### Layout & Custom (4)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `separator` | Separator | Static divider between adjacent widgets | 🟢 | 🟢 | 🟢 | 🟢 | `character` (defaults to `defaultSeparator`) |
| `flex-separator` | Flex Separator | Elastic spacer pushing trailing widgets to the right | 🟢 | 🟢 | 🟢 | 🟢 | Controlled by top-level `flexMode` |
| `custom-text` | Custom Text | Static custom label or emoji snippet | 🟢 | 🟢 | 🟢 | 🟢 | `text` |
| `custom-command` | Custom Command | Execute a shell command (`sh -c` on POSIX, `cmd.exe /d /s /c` on Windows) with timeout, stdin JSON (`NormalizedStatusContext`), and optional TTL cache | 🟢 | 🟢 | 🟢 | 🟢 | `command`, `timeoutMs` (`1000`), `preserveColors`, `maxWidth`, `metadata.passStdin` (`true`), `metadata.cacheTtlSec` |

---

## ◈ Themes, Powerline & Icons

- **7 Built-In Themes**: `catppuccin-mocha` *(default)*, `tokyo-night`, `nord`, `dracula`, `gruvbox`, `default`, `minimal`
- **5 Powerline Styles**: `arrow` (`` / ``), `round` (`` / ``), `slant` (`` / ``), `thin` (`` / ``), `none` *(flat colored pills — zero Nerd Font required)*
- **5 Icon Styles (`iconStyle`)**:
  - `emoji+nerd` *(default)* — expressive emojis paired with Nerd Font Git/Vim glyphs
  - `emoji` — zero Nerd Font required; crisp out of the box on macOS Terminal, Warp, Ghostty, iTerm2, Kitty, and Windows Terminal
  - `nerd` — pure Nerd Font glyphs
  - `text` — pure ASCII labels (`CC`, `AGY`, `GK`, `CDX`, `mdl`, `git`)
  - `none` — ultra-minimal text with no icons

---

<a id="cli-reference"></a>
## ◈ CLI Reference

```bash
# Default entry routing:
xsl                                   # Launch interactive TUI when stdin is a TTY
cat payload.json | xsl                # Hot-path render with automatic harness detection
cat payload.json | xsl --harness agy  # Explicit harness render (claude | agy | grok | codex | generic)

# Global flags:
xsl -h | --help | help [subcommand]   # Show top-level or subcommand help
xsl -v | --version                    # Print CLI version
```

| Subcommand | Description & Flags |
| :--- | :--- |
| `tui` / `config` | Launch the interactive Ink configuration TUI. Flags: `--config <file>`, `--home <dir>` |
| `render` *(or piped stdin)* | Parse stdin JSON and output the rendered statusline. Flags: `--harness <id>` (aliases `claude-code`, `cc`, `antigravity`), `--format <ansi\|plain\|json>`, `--plain`, `--json`, `--width <cols>`, `--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`, `--config <file>`, `--no-enrich` (`--skip-enrichers`) |
| `install [target]` | Install into `claude \| agy \| grok \| codex \| all` (omit target to view detection status). Flags: `--dry-run` (`-n`), `--mode <global\|npx\|local>`, `--local-bin <path>`, `--codex-mode <mcp\|legacy>`, `--force` (`-f`, include undetected harnesses on `all`), `--home <dir>`, `--json` |
| `uninstall [target]` | Safely remove from `claude \| agy \| grok \| codex \| all` (omit target to view detection status). Flags: `--dry-run` (`-n`), `--codex-mode <mcp\|legacy>`, `--force` (`-f`, required to remove custom third-party hooks), `--home <dir>`, `--json` |
| `preview [target]` | Render realistic fixture payloads in your terminal (optional positional `claude \| agy \| grok \| codex \| all`). Flags: `--all` (`-a`), `--harness <id>`, `--width <cols>`, `--theme <id>`, `--format <ansi\|plain\|json>`, `--plain`, `--json`, `--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`, `--config <file>`, `--allow-custom-commands` (opt in to execute `custom-command` shell widgets; disabled by default) |
| `doctor` | Inspect Node.js `>=20`, installed CLIs (`claude`/`agy`/`grok`/`codex`), config warnings, Nerd Font/Powerline glyph self-check, and in-process render latency benchmark (5 runs, `skipEnrichers`). Flags: `--json`, `--home <dir>`, `--config <file>` |
| `capture` | Diagnostic passthrough proxy logging timestamped host stdin payloads to `~/.config/xstatusline/captures/` (or `--out`, `0o600` owner-only permissions) while rendering normally. Flags: `--harness <id>`, `--out <dir>` (`--out-dir`), `--redact`, `--width <cols>`, `--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`, `--config <file>`, `--home <dir>`, `--no-enrich` (`--skip-enrichers`) |
| `export [file]` | Export the active configuration as clean `settings.json` or a compact `xsl1:...` share code (stdout stays pure for piping; file writes are atomic and refuse overwrite without `--force`). Flags: `-o` / `--output <file>` (`-` for stdout), `--format <json\|code>`, `--code`, `-c` / `--clipboard`, `--compact`, `--strip-commands`, `-f` / `--force` (creates `.bak` when overwriting), `--config <file>` |
| `import [source]` | Import a configuration from a JSON/code file, `xsl1:...` share code, `-` (or piped stdin), or system clipboard with automatic format detection (`xstatusline` JSON, `xsl1:...`, `ccstatusline` v1–v3). Blocks writing `custom-command` widgets unless `--allow-commands` or `--strip-commands` is passed. Flags: `--from <auto\|xstatusline\|ccstatusline>` (default `auto`; `--from ccstatusline` without a path defaults to `~/.config/ccstatusline/settings.json`), `--path <file>`, `--code <string>`, `-c` / `--clipboard`, `--output <file>` (`--config <file>`), `--allow-commands`, `--strip-commands`, `-n` / `--dry-run`, `-f` / `--force` (creates `.bak` backup), `--json` |
| `mcp` / `serve` | Run the stdio JSON-RPC 2.0 MCP statusline provider for Codex CLI (`>=0.173.0`) with live `settings.json` hot-reload. Flags: `--harness <codex>`, `--capture-dir <dir>` (`--capture <dir>`), `--redact`, `--config <file>`, `--no-enrich` (`--skip-enrichers`) |
| `help [subcommand]` | Display top-level help or help for a specific subcommand (e.g. `xsl help install`). |

### Export, Share Codes & Migration

```bash
# 1. Export / import a clean JSON file (compatible with --config and dotfiles)
xsl export -o ./my-statusline.json
xsl preview --all --config ./my-statusline.json
xsl import ./my-statusline.json --dry-run
xsl import ./my-statusline.json --force              # Creates a timestamped .bak backup

# 2. Share via compact xsl1:... share code
xsl export --code                                    # Prints xsl1:... to stdout
xsl import "xsl1:..." --dry-run                      # Or pass --code "xsl1:..."

# 3. Round-trip via the system clipboard
xsl export --code --clipboard                        # Copy share code directly to clipboard
xsl import --clipboard --dry-run                     # Auto-detects JSON, xsl1:, or ccstatusline

# 4. Pipe export directly into import (stdin via `-` or piped non-TTY)
xsl export | xsl import - --dry-run

# 5. Safe handling of custom-command widgets
xsl export --code --strip-commands --clipboard       # Sanitize custom commands before sharing
xsl import ./shared.json --strip-commands --force    # Remove custom-command widgets on import
xsl import ./shared.json --allow-commands --force    # Explicitly trust and keep custom commands

# 6. Migrate from ccstatusline (v1–v3)
xsl import --from ccstatusline --dry-run             # Reads ~/.config/ccstatusline/settings.json
xsl import --from ccstatusline --path ./ccstatusline.json --force
```

---

<a id="configuration"></a>
## ◈ Configuration

Configuration path resolution order:
1. `$XSTATUSLINE_CONFIG` (if set)
2. `$XDG_CONFIG_HOME/xstatusline/settings.json` (if set)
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

### Schema Options

- **Top-Level & Per-Harness Override Fields** (`overrides.claude | agy | grok | codex | generic`):
  - `theme`: `catppuccin-mocha` \| `tokyo-night` \| `nord` \| `dracula` \| `gruvbox` \| `default` \| `minimal`
  - `colorLevel`: `none` \| `16` \| `256` \| `truecolor` (capped by terminal capability & `NO_COLOR`/`FORCE_COLOR`)
  - `iconStyle`: `emoji+nerd` \| `emoji` \| `nerd` \| `text` \| `none`
  - `defaultSeparator` / `defaultPadding`: custom separator and padding strings (`""` supported for compact layouts)
  - `flexMode`: `full` (fill terminal width) \| `full-minus-40` (reserve 40 cols, floor 60) \| `full-until-compact` (full width until Claude context reaches `>= 70%`)
  - `truncateMode`: `smart` (drop lowest-priority pills, then ellipsis-truncate) \| `drop` \| `ellipsis` \| `none`
  - `globalBold`, `globalFg`, `globalBg`: global typography and fallback foreground/background overrides
  - `maxLines`: integer `1`–`10` (caps visible lines globally or per harness)
  - `lines`: array of widget lines (overrides the full line/widget layout for a specific harness under `overrides.<harness>.lines`)
  - `powerline`: `{ enabled, style, startCap, endCap, autoAlign, continueThemeAcrossLines }`
  - `codex`: `{ mode: "mcp" | "legacy", compact?: boolean, maxItems?: 1..20 }` (also editable in TUI **Terminal Options**)
- **Common Per-Widget Fields**: `fg`, `bg` (`#RRGGBB`, `#RGB`, `ansi256:N`, named ANSI color, or semantic theme token such as `accent`, `warn`, `danger`, `widgets.cwd`), `bold`, `dim`, `label`, `rawValue`, `merge` (`off` \| `merge` \| `merge-no-pad`), `priority` (`0`–`100`), `maxLength`, `hideWhenZero`.

### Environment Variables

| Variable | Effect |
| :--- | :--- |
| `XSTATUSLINE_CONFIG` | Explicit path to `settings.json` (highest priority) |
| `XDG_CONFIG_HOME` | Base config directory (`$XDG_CONFIG_HOME/xstatusline/settings.json`) |
| `XDG_CACHE_HOME` | Base private cache directory (`$XDG_CACHE_HOME/xstatusline`, defaults to `~/.cache/xstatusline`, `0o700`) |
| `GROK_HOME` | Custom Grok CLI home directory (`$GROK_HOME/config.toml`, `auth.json`, & `.usage-cache.json`) |
| `XSTATUSLINE_NO_NETWORK` | Set to `1` / `true` / `yes` to disable Grok quota network and CLI refreshes |
| `GROK_CLI_CHAT_PROXY_BASE_URL` | Override Grok billing proxy base URL for quota refreshes |
| `XSTATUSLINE_REVIEW_HOSTS` | Comma-separated opt-in allowlist of self-hosted/enterprise GitHub or GitLab hostnames for `pr-status` (e.g. `gitlab.corp.example,github:git.internal`; defaults to exact `github.com` and `gitlab.com` only) |
| `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` | Proxy configuration for Grok quota fetches (macOS also auto-reads `scutil --proxy`) |
| `NO_COLOR` / `FORCE_COLOR` | Disable ANSI output (`NO_COLOR=1`) or force ANSI color level (`0`–`3`) |
| `COLUMNS` | Explicit terminal column width override |
| `TMUX` / `TMUX_PANE` | Enables live `tmux` pane width probing when stdio is piped |

### Security & Privacy

- **`custom-command` Safety**: `custom-command` widgets are read **exclusively** from your personal user-level configuration (`~/.config/xstatusline/settings.json`), never from project-local repository files, preventing untrusted repositories from executing arbitrary shell commands. Execution is also suppressed during TUI live preview, `xsl doctor`, and `xsl preview` unless `--allow-custom-commands` is explicitly passed. During config import, `xstatusline` scans both global `lines` and per-harness `overrides` for `custom-command` widgets: the CLI refuses to write by default (listing every command) unless `--allow-commands` or `--strip-commands` is passed, and the interactive TUI opens a security review modal before loading them into your draft. When sharing your setup, pass `--strip-commands` (or enable **Strip Custom Commands** in the TUI) to sanitize commands on export.
- **Grok Quota Enrichment**: When rendering on Grok with any quota widget configured (`rate-limit-5h` or `rate-limit-weekly` — note `rate-limit-5h` is included in the default layout), `xstatusline` first runs `grok usage --json` and, if unavailable or failing, falls back to reading your OAuth/OIDC token from `~/.grok/auth.json` (or `$GROK_HOME/auth.json`) to query `https://cli-chat-proxy.grok.com/v1/billing?format=credits` (cached in `~/.grok/.usage-cache.json`, 300s TTL). Set `XSTATUSLINE_NO_NETWORK=1`, pass `--no-enrich`, or remove quota widgets from your Grok config to disable this completely.
- **Opt-In `pr-status` Lookup**: Not in the default layout. When added, reads `~/.ssh/config` to canonicalize SSH host aliases and invokes `gh` / `glab` only for exact `github.com` and `gitlab.com` remotes by default (opt in to self-hosted hosts via `XSTATUSLINE_REVIEW_HOSTS`; skip with `--no-enrich`).
- **Local Git, Transcript & Codex MCP Probes**: Git and transcript enrichers invoke `git` (`execFile`, no shell) and read harness-reported transcript files locally. The Codex MCP server may run local `ps`, `lsof` (or read `/proc/<pid>/cwd`), `stty`, and `tmux` probes to resolve workspace and terminal width. Pass `--no-enrich` to skip external enrichers and probes.
- **Private Caches & Safe Host Backups**: Runtime caches live under `$XDG_CACHE_HOME/xstatusline` or `~/.cache/xstatusline` (`0o700`), and host/config edits write atomically (`0o600` default for new files, preserving dotfile symlinks and existing modes) with timestamped `.bak` backups. See [`SECURITY.md`](./SECURITY.md) for the full security policy.

---

<a id="troubleshooting"></a>
## ◈ Troubleshooting

- **Run `xsl doctor` first**: Checks Node.js `>=20`, active config warnings, all 4 host CLI installations/versions, Powerline/Nerd Font glyph rendering, and in-process render latency (`xsl doctor --json` for machine-readable output).
- **Garbled icons or `[?]` boxes**: Install a [Nerd Font](https://www.nerdfonts.com/) in your terminal, or open `xsl` → **Powerline & Themes** and set `Icon Style` to `emoji` (or `text`) and `Separator Style` to `none` (flat colored pills) or disable `Powerline Mode`.
- **Inspect live host payloads**: Temporarily point a host hook at `xsl capture --redact` (saves to `~/.config/xstatusline/captures/` by default, or `--out <dir>`), or pass `--capture-dir ./captures --redact` to `xsl mcp --harness codex` (saves to `./captures`). Captured envelopes scrub emails, home prefixes, and credentials before writing with `0o600` permissions.
- **Codex CLI MCP statusline not showing**:
  - Verify Codex CLI is `>=0.173.0` (`codex --version`).
  - Run `xsl doctor` to confirm `[features] tui_extensions_statusline = true`, `[mcp_servers.xstatusline]`, and `[tui] status_line_provider` in `~/.codex/config.toml`.
  - Changes saved to `settings.json` reload automatically on the next MCP poll without restarting Codex.
  - On older Codex builds, install the built-in fallback via `xsl install codex --codex-mode legacy`.
- **Grok quota missing or slow on restricted networks**: Grok quota enrichment caches results in `~/.grok/.usage-cache.json` (300s TTL) and respects `HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` (plus macOS system proxies). Set `XSTATUSLINE_NO_NETWORK=1` for strict offline operation.
- **Dimmed zeros at session start**: Compatible metric widgets render dimmed zero baselines on turn 0 to eliminate layout jitter. Set `"hideWhenZero": true` on any widget (or toggle **Hide When Zero** in `WidgetConfigModal`) to hide it until active.
- **Wrong line width in `tmux` or narrow splits**: `xstatusline` probes `COLUMNS`, `tmux` pane width (`$TMUX` + `$TMUX_PANE`), and controlling/ancestor TTYs automatically. Use `--width <cols>` or `COLUMNS` to test or pin a fixed width.

---

## ◈ Architecture

`xstatusline` cleanly isolates the lightweight non-interactive hot path from the lazy-loaded Ink TUI:

```text
src/cli.ts  (zero static react/ink/smol-toml imports)
 ├─ Hot path: render / capture / preview / mcp
 │   └─ src/core/pipeline.ts
 │       ├─ src/adapters/    (claude, agy, grok, codex, generic + auto-detect)
 │       ├─ src/enrichers/   (git, transcript, grok-usage, startup-cache, lazy PR/MR review)
 │       ├─ src/widgets/     (47 widgets -> canonical RenderedLine IR)
 │       └─ src/render/      (ansi Powerline/plain, plain/json debug, codex-ui Tree)
 ├─ Host & config management: install / uninstall / doctor / export / import
 │   ├─ src/installers/      (atomic JSON & comment-preserving TOML + .bak backups)
 │   └─ src/config/          (Zod schema, defaults, per-harness overrides, export/import & share codes)
 ├─ Codex MCP server: src/mcp/codex-server.ts (zero-dep stdio JSON-RPC 2.0 + EMA speed tracker)
 └─ Cold path (dynamic import on TTY only): src/tui/ (React 18 + Ink 5 interactive configurator)
```

---

<a id="contributing-a-new-harnessadapter"></a>
## ◈ Extending

`xstatusline` decouples host CLI protocols from widgets and renderers via the `HarnessAdapter` interface (`src/core/types.ts`). Adding a new terminal coding agent CLI (such as OpenCode, Gemini CLI, or Aider) takes 4 steps:

1. **Create `src/adapters/<your-harness>.ts`** implementing `HarnessAdapter`:
   ```ts
   import type { HarnessAdapter, NormalizedStatusContext } from '../core/types.js';

   export const myHarnessAdapter: HarnessAdapter = {
     id: 'my-harness',
     displayName: 'My CLI',
     shortCode: 'MY',
     protocol: 'stdin-ansi',
     detect(payload: unknown): number {
       // Return confidence in [0, 1] using unique payload keys
       return 0;
     },
     parse(payload: unknown, options): NormalizedStatusContext {
       // Map host JSON into canonical NormalizedStatusContext; omit unavailable fields
     },
   };
   ```
2. **Register it across the harness touchpoints**:
   - `src/core/types.ts`: add ID to `HARNESS_IDS` / `PRIMARY_HARNESS_IDS`
   - `src/adapters/registry.ts` & `src/core/detect.ts`: register adapter in `ADAPTER_REGISTRY` / `listAdapters` and `detectHarnessFromPayload`
   - `src/adapters/fixtures.ts`: add a realistic sample payload to `MOCK_RAW_PAYLOADS` (used by `preview`, TUI live preview, and tests)
   - `src/config/schema.ts`: add key to `HarnessOverridesMapSchema`
   - `src/render/themes.ts` & `src/widgets/`: add `harnessBadges` / `IconSet` entries, `src/widgets/harness.ts` labels, and widget `compat` entries
   - `src/commands/cli-utils.ts` (`HARNESS_ALIASES`), `src/commands/preview-cmd.ts` (`HARNESS_PREVIEW_LABELS`), `src/tui/state/scope-helpers.ts` (`HARNESS_META`)
3. **Add installer support** in `src/installers/manager.ts` using `updateJsonFile` or comment-preserving `updateTomlFile`.
4. **Verify locally** (build before tests so `tests/cli-e2e.test.ts` runs against a fresh `dist/cli.js`; `pnpm test` also runs `pretest` automatically):
   ```bash
   pnpm install
   pnpm typecheck
   pnpm lint
   pnpm format:check
   pnpm build
   pnpm test
   ```

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for general contribution guidelines.

---

<a id="changelog"></a>
## ◈ Changelog

### v0.1.0 — Initial Release

- **Multi-Harness Adapters & Codex MCP Server**: Native support for **Claude Code**, **Antigravity CLI (`agy`)**, **Grok CLI**, **Codex CLI (`>=0.173.0`)** via a built-in zero-dependency stdio JSON-RPC 2.0 MCP UI-Tree server (with live `settings.json` hot-reload and `--codex-mode legacy` fallback), plus a `generic` adapter with automatic payload detection.
- **47 Built-In Widgets & Local Enrichers**: Full coverage across Harness & Session (18), Model/Context/Tokens/Cache (12), Cost & Quota (7), Workspace & Git (6), and Layout & Custom (4) widgets, backed by cached local Git, transcript, Grok quota, 15-minute startup hydration, and opt-in `gh`/`glab` PR/MR enrichers with turn-0 zero-baseline stability.
- **Themes, Powerline & Sub-50ms Rendering**: 7 built-in themes (`catppuccin-mocha`, `tokyo-night`, `nord`, `dracula`, `gruvbox`, `default`, `minimal`), 5 Powerline separator styles (`arrow`, `round`, `slant`, `thin`, `none`), 5 icon styles, truecolor/256/16/no-color fallback, smart priority truncation, OSC 8 hyperlinks, and strict cold/hot path isolation.
- **Interactive Ink Studio (`xsl` / `xsl tui`)**: Sticky multi-harness live preview (`Tab` / `1`–`4`, 4-harness Compare Mode `v`, width simulation `w`), adaptive 3-row/1-row Aurora Prism 2D OKLab brand banner, dual-tone `KeyHintBar`, searchable `WidgetPicker`, live-synced `WidgetConfigModal`, `ItemsEditor` inline reordering & `c` widget duplication, ANSI 256 / `#RRGGBB` color pickers, and reusable **Harness Override Scopes**.
- **Safe Non-Destructive Installers & Diagnostics**: Atomic JSON and comment-preserving TOML updates with `--dry-run` unified diff previews, timestamped `.bak` backups, third-party hook protection, plus `xsl preview`, `xsl doctor`, and redacted `xsl capture` diagnostics.
- **Portable Export, Share Codes & `ccstatusline` Migration**: Export/import clean JSON, compact `xsl1:...` share codes, stdin pipes, or system clipboard via CLI (`xsl export` / `xsl import`) and TUI, with automatic `ccstatusline` (v1–v3) import and built-in `custom-command` security review gates.

---

<a id="acknowledgments"></a>
## ◈ Acknowledgments

- **[`ccstatusline`](https://github.com/sirmalloc/ccstatusline)** — Special thanks for pioneering and inspiring the clean, keyboard-driven terminal statusline configuration experience and Powerline ergonomics. Existing `ccstatusline` (v1–v3) users can migrate their configuration anytime via `xsl import --from ccstatusline`.
- **[Ink](https://github.com/vadimdemedes/ink) & [React](https://react.dev/)** — Powering the interactive terminal configuration TUI.
- **[Catppuccin](https://catppuccin.com/), [Tokyo Night](https://github.com/enkia/tokyo-night-vscode-theme), [Nord](https://www.nordtheme.com/), [Dracula](https://draculatheme.com/), & [Gruvbox](https://github.com/morhetz/gruvbox)** — Inspiring the palettes of the built-in themes.
- **[Nerd Fonts](https://www.nerdfonts.com/)** — Enabling crisp Powerline separators and developer icons across terminals.

---

## ◈ License

[MIT](./LICENSE)
