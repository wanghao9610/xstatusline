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
  <em>Native support for Claude Code, Antigravity (<code>agy</code>), Grok &amp; Codex · 75 widgets · 11 themes · OKLab gradients · <code>&lt;50ms</code> hot path</em>
</p>

<p>
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://wanghao9610.github.io/xstatusline/"><img src="https://img.shields.io/badge/Website-Live%20Playground-22d3ee?style=flat-square&logo=githubpages&logoColor=white&labelColor=1e293b" alt="Website & Live Playground" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-38bdf8?style=flat-square&logo=node.js&logoColor=white&labelColor=1e293b" alt="Node.js >=20" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.x-818cf8?style=flat-square&logo=typescript&logoColor=white&labelColor=1e293b" alt="TypeScript 5.x" /></a>
  <a href="#supported-harnesses"><img src="https://img.shields.io/badge/Harnesses-Claude%20%7C%20AGY%20%7C%20Grok%20%7C%20Codex-a78bfa?style=flat-square&labelColor=1e293b" alt="Supported Harnesses" /></a>
  <a href="https://github.com/wanghao9610/xstatusline/discussions/1"><img src="https://img.shields.io/badge/Presets-Showcase-34d399?style=flat-square&logo=github&logoColor=white&labelColor=1e293b" alt="Community Config Showcase" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-f472b6?style=flat-square&labelColor=1e293b" alt="License: MIT" /></a>
</p>

<p>
  <a href="https://wanghao9610.github.io/xstatusline/"><strong>Live Playground</strong></a> ·
  <a href="#highlights">Highlights</a> ·
  <a href="#supported-harnesses">Harnesses</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#interactive-tui">Interactive Studio</a> ·
  <a href="#built-in-widgets">Widgets (75)</a> ·
  <a href="#cli-reference">CLI</a> ·
  <a href="#configuration">Config</a> ·
  <a href="https://github.com/wanghao9610/xstatusline/discussions/1">Showcase</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="#changelog">Changelog</a>
</p>

<br />

<p>
  <img src="./assets/demo.gif" alt="xstatusline interactive TUI walkthrough showing multi-harness preview, live widget editing, Powerline themes, and per-harness overrides" width="840" />
</p>

<p><sub>Live multi-harness preview · 4-harness Compare Mode (<code>v</code>) · searchable Widget Picker · real-time Powerline, themes &amp; OKLab gradients · Solar Amber per-harness overrides</sub></p>

</div>

---

`xstatusline` (short alias `xsl`) is a fast, keyboard-driven **Cross-CLI** statusline for **every major terminal coding agent CLI**. Maintain a single configuration file to get **75 built-in widgets**, **11 curated themes**, **OKLab per-widget & whole-line foreground gradients**, unified **number formatting**, **Jujutsu (`jj`) & Mercurial (`hg`) VCS support**, Powerline pills, per-harness overrides, a live 4-harness Ink TUI, and non-destructive installers — all backed by a sub-50ms hot rendering path.

---

<a id="highlights"></a>
## ◈ Highlights

- **One Config, Every Agent CLI & VCS**: Configure once in `~/.config/xstatusline/settings.json` and render natively across **Claude Code** (including `$CLAUDE_CONFIG_DIR`), **Antigravity CLI (`agy`)**, **Grok CLI**, **Codex CLI**, and a **`generic`** fallback adapter — with first-class **Git**, read-only **Jujutsu (`jj --ignore-working-copy`)**, and **Mercurial (`hg`)** support.
- **Native Codex CLI MCP Provider & Stateful Timing**: Includes a built-in zero-dependency stdio JSON-RPC 2.0 MCP server (`xstatusline mcp --harness codex`) implementing `tools/list` and `resources/read` to emit Codex's structured UI Tree (`<= 256` nodes) with live `settings.json` hot-reload and stateful per-thread tracking for `session-clock`, `turn-timer`, `turn-count`, and EMA `token-speed` — alongside `--codex-mode legacy` auto-mapping your active layout to Codex built-in `tui.status_line` items.
- **Sub-50ms Hot-Path Rendering & Lazy Enrichers**: Strict cold/hot path separation keeps `react` and `ink` out of the non-interactive rendering entry point. Extended enrichers (Git mtime cache, JJ, transcript compaction/speed/cache anchors, layered Claude settings, `--hook` skills, public `status.claude.com`, official `grok usage --json`, PR/MR + CI checks) are strictly **lazy-loaded** — zero I/O, zero subprocesses, zero OAuth token harvesting, and zero network calls when their widgets are not configured.
- **OKLab Gradients, Number Formatting & Precision Typography**: Apply perceptually uniform OKLab foreground gradients (`gradient:<preset>` across 15 presets or custom hex stops) per widget or continuously across whole lines (`globalFg`), customize global and per-widget `numberFormat` (`precise` / `compact` / `whole` + `decimals`), toggle `minimalistMode`, apply parenthetical dimming (`dim: "parens"`), control `defaultPaddingSide` (`both` / `left` / `right`), enable `inheritSeparatorColors`, and selectively opt pills out of Powerline alignment with `excludeFromAutoAlign`.
- **Graceful Degradation, Turn-0 Stability & Corrupt-Config Protection**: Unsupported widgets hide automatically with zero orphan separators or broken Powerline arrows. Compatible metric widgets render dimmed zero baselines on turn 0 (configurable via `hideWhenZero: true`), a 15-minute startup cache hydrates recent quotas/context immediately, and corrupt `settings.json` files are **never overwritten on disk** — instead rendering a `[! config error]` warning badge while falling back safely in memory.
- **Keyboard-Driven Interactive TUI**: Sticky live preview (`Tab` / `1–4`, `v` for 4-harness Compare Mode, `w` for simulated terminal widths), `↑/↓` + Vim `j/k` navigation, searchable 75-widget picker, live-synced widget options, ANSI 256 / `#RRGGBB` / **OKLab Gradient Picker (`g`)**, `dim` cycling (`d`: `off → whole → parens`), quick `numberFormat` (`.`) & `excludeFromAutoAlign` (`x`) toggles, cache TTL controls, host parameter editors, and reusable **Harness Override Scopes**.
- **Safe, Non-Destructive Installers & Host Parameters**: Previews exact unified diffs via `--dry-run`, creates timestamped `.bak` backups before writing, preserves comments and unrelated tables in TOML (`~/.grok/config.toml` & `~/.codex/config.toml`) with `smol-toml` pre-write validation, configures host flags (`--refresh-interval`, `--hide-vim-indicator`, `--stack-with-default`, `--sync-hooks` for `_tag: "xstatusline-managed"` Claude `skills` hooks), and protects third-party hooks during `uninstall` unless `--force` is passed.
- **Portable Export, Share Codes, Merge Import & `ccstatusline` v1–v4 Migration**: Export/import clean `settings.json`, compact `xsl1:...` share codes, stdin pipes, or the system clipboard via CLI (`xsl export` / `xsl import --merge`) or TUI (**Replace All** vs **Merge**), with smart option folding across all supported non-OAuth `ccstatusline` v1–v4 widgets and built-in `custom-command` security review.

---

<a id="supported-harnesses"></a>
## ◈ Supported Harnesses

| Harness | Host Config File | Config Key / Section | Protocol | Highlights & Guards |
| :--- | :--- | :--- | :--- | :--- |
| **✻ Claude Code** (`claude`) | `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) | `statusLine: { type: "command", command, padding: 0, refreshInterval?, hideVimModeIndicator? }`<br>Opt-in `hooks` (`_tag: "xstatusline-managed"`) | `stdin` JSON → `stdout` ANSI (+ silent `--hook`) | Honors `$CLAUDE_CONFIG_DIR`; manages `refreshInterval` (`1–60`s), `hideVimModeIndicator`, and opt-in `skills` hooks (`--sync-hooks`); reserves 5-col Ink footer margin; live TTY & `tmux` pane width probe; native `rate_limits` (`five_hour`, `seven_day`, `spend_limit`, `seven_day_sonnet`/`opus`), `prompt_cache` (string/numeric TTL & miss causes), `pr` (`pr`/`mr`), `added_dirs`, `worktree.original_branch`, `active-agent`, `output_style`, `thinking`, `lines-changed`, `fast-mode`, `vim-mode`; opt-in local layered settings (`sandbox`, `voice-status`, `remote-control`, `account`, `context-usable`) and public `claude-status` (zero OAuth token reads) |
| **✦ Antigravity CLI** (`agy`) | `~/.gemini/antigravity-cli/settings.json` | `statusLine: { type: "command", command, padding: 0, enabled: true, stack_with_default? }` | `stdin` JSON → `stdout` ANSI | Always writes a valid object (never a boolean); manages `stack_with_default` (`--[no-]stack-with-default`); symmetric 2-col horizontal margin & `tmux` pane width guard; native `artifacts`, `background-tasks`, `pending-input`, `active-agent`, `exceeds-200k`, `hg` Mercurial VCS, per-model `model-quota`, `banked_resets`, `ai_credits`, `subagents`, `sandbox` (`showNetwork`), `cycle_mode` (`Auto`/`Plan`/`Accept Edits`), `tool_confirmation_pending`, and transcript compaction/speed stats |
| **⊘ Grok CLI** (`grok`) | `~/.grok/config.toml` (or `$GROK_HOME/config.toml`) | `[ui.status_line]` (`type = "command"`, `command`, `padding = 0`, `refresh_interval = 300`) | `stdin` JSON → `stdout` ANSI | Comment-preserving TOML update; manages `refresh_interval` (`--refresh-interval <sec>`); enriches `rate-limit-weekly`, `spend-limit` (on-demand USD), and `account` (`plan`) exclusively via official `grok usage --json` + `~/.grok/.usage-cache.json` (disable with `XSTATUSLINE_NO_NETWORK=1`, never reads `auth.json` or calls billing HTTP APIs directly) and session-delta speed fallback; native `git-root-dir`, `turn-timer`, `token-speed`, `cache-rate`, `git-remote`, `session-name`; enforces 5-line & 1024-char ANSI-inclusive cap |
| **❖ Codex CLI** (`codex` `>=0.173.0`) | `~/.codex/config.toml` | `[features]` `tui_extensions_statusline = true`<br>`[mcp_servers.xstatusline]`<br>`[tui]` `status_line_provider = { server = "xstatusline", tool = "statusline" }` | Stdio MCP JSON-RPC 2.0 → Structured UI Tree | Comment-preserving TOML update; live `settings.json` hot-reload; stateful per-thread MCP tracker unlocks `session-clock`, `turn-timer`, `turn-count`, and EMA `token-speed`; native `profile`, `model-quota` (`rate_limits[]`), `approval.reviewer`, `permissions.file_system` (`showFs`), `permissions.network` (`showNetwork`), `fast-mode`, `total_credits`; samples OKLab gradients per pill to stay within Codex's 256-node UI Tree limit; `--codex-mode legacy` auto-maps active widgets to Codex built-in `tui.status_line` items |
| **▸ Generic CLI** (`generic`) | Manual pipe / custom hook | `xstatusline --harness generic` | `stdin` JSON → `stdout` ANSI | Fallback adapter for custom JSON-emitting CLIs (accepts `harness_name`, `model`, `context_window`, `cost`, `workspace`, `vcs`/`git`, `effort`, `vim`, `session_name`, `agent_state`, `version`, `transcript_path`); customizable via `overrides.generic` |

---

<a id="quick-start"></a>
## ◈ Quick Start

### Launch the Interactive Studio

```bash
# Install globally via npm (recommended — fastest cold start & `xsl` alias)
npm install -g xstatusline && xsl

# Or try instantly via npx (no install required)
npx xstatusline

# Or clone, build, and launch from source (requires Node.js >=20 and pnpm)
git clone https://github.com/wanghao9610/xstatusline.git
cd xstatusline
pnpm install
pnpm build
node dist/cli.js

# Optional: link `xstatusline` and `xsl` globally from your local build
npm link
xsl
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

# Or install a single harness with optional host parameters (aliases: claude-code, cc, antigravity)
xsl install claude --refresh-interval 10 --hide-vim-indicator
xsl install claude --sync-hooks             # Sync managed PreToolUse/UserPromptSubmit hooks for `skills`
xsl install agy --stack-with-default        # Stack xstatusline with Antigravity's default statusline
xsl install grok --refresh-interval 120     # Customize Grok [ui.status_line] refresh_interval
xsl install codex                           # Default: Codex MCP UI-Tree provider (>=0.173.0)
xsl install codex --codex-mode legacy       # Optional: auto-map active layout to Codex built-in items

# Or use npx / a local build path instead of a global binary
xsl install all --mode npx
xsl install all --mode local
xsl install claude --mode local --local-bin ./dist/cli.js
```

If a harness already has a third-party custom statusline command, `install` warns you and creates a timestamped `.bak` backup before updating. Pass `--force` with `install all` to also configure CLIs not currently found on your `PATH`.

### Verify & Diagnose

```bash
# Render realistic side-by-side fixture previews for all 4 harnesses
xsl preview --all --width 110

# Run full diagnostics (Node.js version, CLAUDE_CONFIG_DIR, JJ, skills hooks, detected CLIs, config health, glyphs, latency)
xsl doctor
```

### Safe Uninstall

```bash
xsl uninstall claude --dry-run
xsl uninstall all
```

Third-party statusline hooks and personal shell scripts are never removed during `uninstall` unless you explicitly pass `--force`. Uninstalling Claude Code also cleanly strips any `_tag: "xstatusline-managed"` `skills` hooks without touching user-authored hooks. For Codex CLI, `uninstall codex` removes the `xstatusline` MCP server and resets `[tui] status_line_provider` while preserving `[features] tui_extensions_statusline = true` so other Codex TUI extensions keep working.

---

<a id="interactive-tui"></a>
## ◈ Interactive Studio

Run `xsl` (or `xstatusline`, `xsl tui`, `xsl config`) in an interactive terminal to open the lazy-loaded Ink configurator with a sticky live preview at the top:

- **Live Multi-Harness Preview**: Press `Tab` or `1`–`4` to switch the top preview across **Claude Code**, **Antigravity (`agy`)**, **Grok**, and **Codex**. Press `v` to toggle **4-Harness Compare Mode**, and `w` to cycle simulated terminal widths (`Auto → 120 → 80 → 60`) to inspect truncation live.
- **Harness Override Scopes**: Open `🔀 Harness Overrides` to enter a per-harness scope (`[✻ Claude Override]`, `[✦ AGY Override]`, `[⊘ Grok Override]`, `[❖ Codex Override]`). The same **Edit Lines**, **Edit Colors**, **Powerline & Themes**, **Terminal Options**, and **Scope Overrides** screens edit only that harness while unset fields inherit cleanly from Global — press `r` on any field to reset it back to Global.
- **OKLab Gradients, Dimming & Number Formatting**: In **Edit Colors**, press `g` to open the **Gradient Picker** (15 named OKLab presets or custom hex stops) and `d` to cycle `dim` (`off → whole → parens`). In **Global / Scope Overrides**, toggle **Minimalist Mode**, **Padding Side**, **Inherit Separator Colors**, configure per-kind **Number Formatting**, or press `g` on **Override Foreground** for a continuous whole-line gradient. In **Edit Widgets**, press `.` to cycle per-widget number style and `x` to toggle `excludeFromAutoAlign`.
- **Live-Synced Widget Options & Cache TTLs**: Adjusting widget options inside `WidgetConfigModal` (including custom `glyph`, `effort` brackets & level colors, `cache-io`, `spend-limit`, `quota-timer` window/metric/time format, and `model-quota`) updates the sticky preview immediately; press `Esc` to keep changes and close (advanced schema options such as `quota-timer` `timezone`/`locale` are configured directly in `settings.json`). Adjust `Git Cache TTL`, `Custom Cmd Cache TTL`, and `Width Cache TTL` in **Terminal Options**.
- **Safe Install Center & Host Parameters**: Open `🔌 Install & Manage Harnesses` to inspect detected CLI binaries, versions, and hook states, edit host parameters (Claude `refreshInterval` / `hideVimModeIndicator` / `skills` hook sync, AGY `stack_with_default`, Grok `refresh_interval`), switch invocation mode (`global` / `npx` / `local`), review exact JSON/TOML diffs in a confirmation modal before writing, install all detected harnesses in one keypress (`A`), run `🩺 Doctor`, or import `ccstatusline` (`I`).
- **Config Export, Share Codes, Merge Import & Corrupt-File Recovery**: Open `📦 Export / Import Config` to export your live draft to JSON, copy a compact `xsl1:...` share code, or copy formatted JSON (with a `🔒 Strip Custom Commands` sanitizer). Import from a file, clipboard, or pasted share code/JSON (`xstatusline` JSON, `xsl1:...`, `ccstatusline` v1–v4) choosing between **Replace All** and **Merge** with a change summary preview and a `custom-command` security review modal. If `settings.json` on disk was corrupt at startup, a recovery banner warns you and `Ctrl+S` prompts for explicit confirmation before overwriting (creating a `.bak` backup).
- **Smart Input Lock**: While typing in search filters, custom text fields, modal path/paste inputs, or `#RRGGBB` hex inputs, single-key navigation shortcuts (`j`/`k`/`Tab`/`v`/`w`/`1–4`) pause automatically so typing never triggers accidental navigation.

### Keybindings

| Context | Key(s) | Action |
| :--- | :--- | :--- |
| **Global** *(non-input)* | `Tab` / `1`–`4` | Switch live preview harness (`Claude` / `AGY` / `Grok` / `Codex`) |
| **Global** *(non-input)* | `v` | Toggle single-harness preview vs 4-harness Compare Mode |
| **Global** *(non-input)* | `w` | Cycle simulated preview width (`Auto → 120 → 80 → 60`) |
| **Global** | `Ctrl+S` | Save configuration immediately to `settings.json` (confirms before overwriting a corrupt file; auto-creates `.bak` backup on recovery/import) |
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
| **Edit Widgets (`ItemsEditor`)** | `x` / `.` | Toggle `excludeFromAutoAlign` (when Powerline `autoAlign` is enabled) / cycle widget `numberFormat` (`precise → compact → whole`) |
| **Widget Picker (`WidgetPicker`)** | Type / `Tab` / `Shift+Tab` | Live filter all 75 widgets / cycle category tabs forward or backward |
| **Widget Options (`WidgetConfigModal`)** | `↑`/`↓` · `←`/`→`/`Space`/`Enter` · `Esc` | Switch field · toggle boolean / cycle enum / pick emoji · keep changes & close |
| **Edit Colors (`ColorMenu`)** | `←` / `→` · `f` / `b` / `d` | Cycle color presets · switch FG/BG target / toggle bold / cycle `dim` (`off → whole → parens`) |
| **Edit Colors (`ColorMenu`)** | `a` / `h` / `g` | Open ANSI 256 grid (`↑↓←→`/`hjkl`, `Enter`) / enter `#RRGGBB` hex / open OKLab **Gradient Picker** |
| **Edit Colors (`ColorMenu`)** | `c` / `r` / `[` `]` | Clone theme palette to line / reset widget color / switch between lines |
| **Main Menu & Terminal Options** | `u` | Open the **Update Manager** modal (`UpdateModal`) to check for or install `xstatusline` updates |
| **Powerline, Terminal & Overrides** | `←`/`→`/`Space`/`Enter` · `a`/`h`/`g` · `r` | Adjust setting (incl. `Minimalist Mode`, `Padding Side`, `Inherit Separator Colors`, `Number Formatting`, Cache TTLs, Codex options) · ANSI 256 / Hex / Gradient picker (Global FG/BG) · clear color or reset overridden field to Global |
| **Harness Overrides** | `Enter` / `r` / `g` | Enter harness override scope / reset selected harness overrides / return to Global scope |
| **Install Center** | `←` / `→` | Switch command mode (`global` / `npx` / `local`) |
| **Install Center** | `Enter` / `A` | Preview diff & install/uninstall selected / install all detected uninstalled harnesses (`Enter`/`y` confirm, `Esc`/`n` cancel) |
| **Install Center** | `P` / `H` / `I` / `D` | Edit host statusLine parameters / sync Claude `skills` hooks / import `ccstatusline` config / open `Doctor` diagnostics |
| **Export / Import (`TransferMenu`)** | `Enter` · `←`/`→`/`Space` · `m` | Run selected export/import action · toggle `Strip Custom Commands` · toggle import mode (**Replace All** vs **Merge**) |
| **Text Input Modal (`TextInputModal`)** | `Enter` / `Ctrl+U` / `Esc` | Submit file path or pasted share code/JSON / clear input / cancel |
| **Import Security Modal (`ImportSecurityModal`)** | `↑`/`↓` (`j`/`k`) + `Enter` · `V` · `S` / `A` / `Esc` | Review detected `custom-command` widgets · expand/collapse all commands (`V`) · strip & load (`S`) / trust & keep (`A`) / cancel (`Esc`) |

---

<a id="built-in-widgets"></a>
## ◈ Built-in Widgets (75)

Legend: **🟢 Native** (emitted directly by the host CLI) · **🔵 Enriched** (populated on demand via cached local Git/JJ/transcript/Claude-settings/hook/PR+CI/usage enrichers or the stateful Codex MCP tracker — 0ms/0 I/O when unused) · **⚫ Auto-hidden** (gracefully omitted with zero orphan separators).

> **Turn-0 Zero-Baseline Behavior**: Compatible (`🟢`/`🔵`) metric widgets (`context-bar`, `context-percentage`, `context-usable`, `context-length`, `tokens-input`, `tokens-output`, `tokens-cached`, `tokens-total`, `token-speed`, `cache-rate`, `cache-timer`, `cache-misses`, `session-cost`, `cost-rate`, `session-clock`, `api-duration`) render a dimmed zero baseline before the first turn finishes so your statusline layout stays steady. Set `"hideWhenZero": true` on any widget to hide it until non-zero data arrives.

### Harness & Session (28)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `harness` | Harness Badge | Active CLI harness badge (`✻ CLAUDE`, `✦ AGY`, `⊘ GROK`, `❖ CODEX`) | 🟢 | 🟢 | 🟢 | 🟢 | `style`: `badge` \| `compact` \| `icon` \| `full` |
| `session-clock` | Session Clock | Cumulative elapsed session duration (`12m 34s`; Codex via stateful MCP tracker) | 🟢 | 🔵 | 🟢 | 🔵 | `hideWhenZero` (`false`), `rawValue` |
| `api-duration` | API Duration | Cumulative active API time with optional session ratio (`API 2m 26s (18%)`) | 🟢 | 🔵 | 🟢 | ⚫ | `showRatio` (`true`), `hideWhenZero` (`false`) |
| `turn-timer` | Turn Timer | Active turn duration with subsecond precision (`1.4s`; Grok native / Codex MCP tracker) | ⚫ | ⚫ | 🟢 | 🔵 | `rawValue` |
| `turn-count` | Turn Count | User turn count and detected compactions (`8 turns` / `8t · 1c`; Codex via MCP tracker) | 🔵 | 🔵 | 🔵 | 🔵 | `showCompactions` (`true`), `hideWhenZero` (`true`) |
| `session-name` | Session Name | Active conversation / thread title | 🟢 | 🟢 | 🟢 | 🟢 | `maxLength` (default `24`) |
| `session-id` | Session ID | Active session or thread identifier (truncated or full) | 🟢 | 🟢 | 🟢 | 🟢 | `length` (`8` \| `full`), `rawValue` |
| `agent-state` | Agent State | Live agent activity (`thinking`, `working`, `tool_use`, `reviewing`, `authenticating`, `initializing`, `error`, `idle`) | ⚫ | 🟢 | ⚫ | 🟢 | `showIcon` (`true`), `hideStates` |
| `active-agent` | Active Agent | Active named agent or persona (Claude `--agent` / AGY `agent.name`) | 🟢 | 🟢 | ⚫ | ⚫ | `showIcon` (`true`), `rawValue` |
| `subagents` | Subagents | Running/total delegated subagents with optional role list (`2/3 agents`) | ⚫ | 🟢 | ⚫ | ⚫ | `showRoles` (`false`), `hideWhenZero` (`true`), `showIcon` |
| `artifacts` | Artifacts | Session artifact count (Antigravity CLI `artifact_count`) | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `rawValue` |
| `background-tasks` | Background Tasks | Active background task count (Antigravity CLI `task_count`) | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `rawValue` |
| `pending-input` | Queued Inputs | Queued user inputs waiting for the agent (Antigravity CLI `pending_input_count`) | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `rawValue` |
| `sandbox` | Sandbox Status | Execution sandbox or permission profile (`sandbox` / `unsandboxed`; Claude via layered settings) | 🔵 | 🟢 | ⚫ | 🟢 | `style`: `text` \| `badge` \| `profile`, `hideWhenOff` (`false`), `showNetwork` (`false`), `showFs` (`false`), `showIcon` |
| `cycle-mode` | Cycle / Approval Mode | Agent execution mode (AGY `Auto`/`Plan`/`Accept Edits`) or Codex approval policy with optional reviewer | ⚫ | 🟢 | ⚫ | 🟢 | `style`: `text` \| `badge`, `showReviewer` (`false`) |
| `output-style` | Output Style | Active Claude Code output style (auto-hides `"default"` by default) | 🟢 | ⚫ | ⚫ | ⚫ | `hideDefault` (`true`), `showIcon` |
| `profile` | Harness Profile | Active CLI configuration profile (Codex `config.profile`; hides `"default"` by default) | ⚫ | ⚫ | ⚫ | 🟢 | `hideDefault` (`true`), `rawValue` |
| `thinking` | Thinking Indicator | Extended thinking enabled/active indicator (`✦ think`) | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `enabled` \| `active` |
| `tool-confirmation` | Tool Confirmation Alert | High-visibility bold alert when tool approval is pending (`❗ CONFIRM`) | ⚫ | 🟢 | ⚫ | ⚫ | `label` (`CONFIRM`) |
| `effort` | Reasoning Effort | Active reasoning effort level (`low`, `medium`, `high`, `xhigh`, `max`) with optional brackets & level colors | 🟢 | 🟢 | 🟢 | 🟢 | `brackets`: `off` \| `()` \| `[]` \| `{}` \| `<>`, `levelColors`, `showIcon`, `rawValue` |
| `vim-mode` | Vim Mode | Editor Vim mode indicator (`NORMAL` / `INSERT` / `VISUAL`) | 🟢 | 🟢 | ⚫ | ⚫ | `showIcon`, `rawValue` |
| `fast-mode` | Fast Mode | Indicator shown when fast inference mode is active (`fast_mode` / Codex `service_tier: "fast"`) | 🟢 | ⚫ | ⚫ | 🟢 | `rawValue` |
| `version` | CLI Version | Host harness CLI version string | 🟢 | 🟢 | 🟢 | 🟢 | `rawValue` |
| `account` | Account & Plan | Subscription plan tier and/or account identifier (Claude via local `.claude.json`, Grok via usage cache) | 🔵 | 🟢 | 🔵 | 🟢 | `showPlan` (`true`), `showEmail` (`false`) |
| `skills` | Skills Activity | Active or invoked Claude Code skills tracked via managed `--hook` events | 🔵 | ⚫ | ⚫ | ⚫ | `mode`: `current` \| `count` \| `list`, `hideWhenEmpty` (`false`), `showIcon` |
| `voice-status` | Voice Status | Claude Code voice mode status from local layered settings (`voiceEnabled`) | 🔵 | ⚫ | ⚫ | ⚫ | `style`: `icon` \| `icon-text` \| `text` \| `word`, `hideWhenOff` (`false`) |
| `remote-control` | Remote Control | Claude Code remote control state from local layered settings | 🔵 | ⚫ | ⚫ | ⚫ | `style`: `icon` \| `icon-text` \| `text` \| `word` \| `label-check` \| `label-mark`, `hideWhenOff` (`false`) |
| `claude-status` | Claude Service Status | Live `status.claude.com` health indicator (5m cache, no credentials) with optional 48h 8-bar history strip | 🔵 | ⚫ | ⚫ | ⚫ | `showHistory` (`false`), `clickable` (`true`), `showIcon` |

### Model, Context, Tokens & Cache (18)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `model` | Model | Active LLM model name with optional reasoning effort | 🟢 | 🟢 | 🟢 | 🟢 | `format`: `full` \| `compact`, `showReasoning` (`true`), `showIcon` |
| `context-bar` | Context Progress Bar | Threshold-colored visual progress bar (including 16-cell `line` style & inverted fill) | 🟢 | 🟢 | 🟢 | 🟢 | `width` (`10`, `16` for `line`), `style`: `blocks` \| `line` \| `braille` \| `ascii` \| `dots`, `warnAt` (`70`), `dangerAt` (`85`), `showPercentage` (`false`), `invertFill` (`false`), `hideWhenZero` |
| `context-percentage` | Context Percentage | Context window used or remaining percentage | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `used` \| `remaining`, `warnAt` (`70`), `dangerAt` (`85`), `hideWhenZero`, `numberFormat` |
| `context-usable` | Context Usable % | Usage normalized against auto-compact threshold (honors Claude layered settings & `CLAUDE_CODE_AUTO_COMPACT_WINDOW`) | 🟢 | 🟢 | 🟢 | 🟢 | `threshold` (`auto`), `warnAt` (`70`), `dangerAt` (`85`), `hideWhenZero`, `numberFormat` |
| `context-length` | Context Length | Used vs max context tokens (e.g. `84.2k/200k`) | 🟢 | 🟢 | 🟢 | 🟢 | `showMax` (`true`), `warnAt` (`70`), `dangerAt` (`85`), `showIcon`, `hideWhenZero`, `numberFormat` |
| `context-window` | Context Window Size | Maximum context window token capacity (e.g. `200k`, `1M`; supports env overrides & model `[1m]` hints) | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`false`), `numberFormat`, `rawValue` |
| `exceeds-200k` | >200k Alert | High-visibility alert badge when session context exceeds 200k tokens | 🟢 | 🟢 | ⚫ | ⚫ | `style`: `badge` \| `text`, `rawValue` |
| `compaction-count` | Compaction Counter | Context compaction count, trigger breakdown (`auto`/`manual`/`unknown`), and reclaimed tokens from transcript | 🔵 | 🔵 | 🔵 | ⚫ | `metric`: `count` \| `auto` \| `manual` \| `unknown` \| `reclaimed`, `showTriggers` (`false`), `showReclaimed` (`false`), `hideWhenZero` (`true`) |
| `tokens-input` | Input Tokens | Session input tokens, cache-inclusive (non-cached + cache read + cache write, so `in + out = tot`) with subagents included: Claude Code 2.1+ / AGY sum the main and subagent transcripts, Codex adds child-thread rollouts to the native thread total, Grok's native ledger already covers subagents | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `numberFormat`, `rawValue` |
| `tokens-output` | Output Tokens | Session output tokens, subagents included (Claude Code / AGY transcripts, Codex child-thread rollouts, Grok native ledger) | 🟢 | 🟢 | 🟢 | 🟢 | `hideWhenZero`, `numberFormat`, `rawValue` |
| `tokens-cached` | Cached Tokens | Prompt cache read + write token count (`💾 12.4k`) | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`true`), `hideWhenZero`, `numberFormat`, `rawValue` |
| `tokens-total` | Total Tokens | Total session tokens (cache-inclusive input + output), subagents included | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`false`), `hideWhenZero`, `numberFormat`, `rawValue` |
| `token-speed` | Token Speed | Token throughput (`⚡ 48.2 tok/s`) from API duration, rolling transcript window, or Codex MCP delta | 🟢 | 🔵 | 🟢 | 🔵 | `mode`: `output` \| `input` \| `total`, `style`: `default` \| `compact`, `precision` (`1`), `windowSeconds` (`0–3600`), `showIcon` (`true`), `hideWhenZero`, `numberFormat` |
| `cache-rate` | Cache Hit Rate | Prompt cache hit % with per-harness denominator accuracy (`🔥 93% (4m)` / `🧊 74%`) | 🟢 | 🟢 | 🟢 | 🟢 | `scope`: `session` \| `turn`, `showTtl` (`true`), `showMisses` (`false`), `showIcon` (`true`), `hideWhenZero`, `numberFormat` |
| `cache-timer` | Cache Warm/Cold Timer | Prompt cache warm TTL countdown (numeric or `"5m"`/`"1h"` + transcript anchor fallback) or cold recache cost | 🟢 | ⚫ | ⚫ | ⚫ | `showRecacheCost` (`false`), `showTtl`, `fallbackTtl`, `hideWhenZero` |
| `cache-io` | Cache Read / Write | Prompt cache read and write token volume with optional input share % (`R:60k W:9.2k (71%)`) | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `both` \| `read` \| `write`, `scope`: `turn` \| `session`, `showShare` (`true`), `hideWhenZero` (`true`), `showIcon` (`true`), `numberFormat` |
| `cache-misses` | Cache Misses | Prompt cache miss ratio, recache token cost, cold rebuild cost, or summary (Claude Code) | 🟢 | ⚫ | ⚫ | ⚫ | `mode`: `ratio` \| `tokens` \| `if-cold` \| `summary`, `hideWhenZero` (`false`), `showIcon` |
| `last-cache-miss` | Last Cache Miss | Relative age and cause of the most recent prompt cache miss (`3m ago, tools changed (+2)`) | 🟢 | ⚫ | ⚫ | ⚫ | `showIcon` (`false`), `rawValue` |

### Cost & Quota (10)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `session-cost` | Session Cost | Cumulative session USD cost (`~` prefix when estimated + optional subagent cost) | 🟢 | 🟢 | 🟢 | 🟢 | `precision` (`2`), `showSubagent` (`false`), `hideWhenZero`, `numberFormat` |
| `cost-rate` | Cost Burn Rate | Spend burn rate in USD/hour on wall-clock or active API time basis (`$2.14/hr`; dimmed `$0.00/hr` baseline under 10s unless `hideWhenZero: true`) | 🟢 | 🔵 | 🟢 | ⚫ | `precision` (`2`), `basis`: `clock` \| `api`, `hideWhenZero` (`false`), `numberFormat` |
| `lines-changed` | Lines Changed | Session code lines added and removed (`+42 -11`) | 🟢 | ⚫ | ⚫ | ⚫ | `showIcon` |
| `rate-limit-5h` | Rate Limit (5h) | 5-hour rolling quota with pace (`⇡`/`⇣`/`=`), 30m-rolling forecast, limit ETA, time cursor (`▏`), remaining mode, and reset timer | 🟢 | 🟢 | ⚫ | 🟢 | `mode`: `used` \| `remaining`, `showReset` (`true`), `showPace`, `showForecast`, `showLimitEta`, `showBar`, `style` (incl. `line`), `invertFill`, `showTimeCursor`, `warnAt` (`70`), `dangerAt` (`90`) |
| `rate-limit-weekly` | Rate Limit (Weekly) | 7-day / weekly / Grok plan quota with pace, forecast, limit ETA, time cursor (`▏`), remaining mode, and reset timer | 🟢 | 🟢 | 🔵 | 🟢 | `mode`: `used` \| `remaining`, `showReset` (`true`), `showPace`, `showForecast`, `showLimitEta`, `showBar`, `style` (incl. `line`), `invertFill`, `showTimeCursor`, `warnAt` (`70`), `dangerAt` (`90`) |
| `spend-limit` | Spend Limit / Overage | Spending cap or on-demand overage usage percentage and USD amount (Claude `spend_limit` / Grok `on-demand`) | 🟢 | ⚫ | 🔵 | ⚫ | `mode`: `both` \| `usage` \| `amount`, `direction`: `used` \| `remaining`, `showBar`, `showReset`, `hideWhenZero`, `warnAt` (`70`), `dangerAt` (`90`) |
| `model-quota` | Model-Scoped Quota | Per-model or named quota bucket usage (Claude native Sonnet/Opus, AGY model quotas, Codex `rate_limits[]`) | 🟢 | 🟢 | ⚫ | 🟢 | `bucket`: `auto` \| `sonnet` \| `opus` \| `<key>`, `direction`: `used` \| `remaining`, `showReset` (`true`), `showBar`, `warnAt` (`70`), `dangerAt` (`90`) |
| `quota-timer` | Quota Timer & Forecast | Quota window countdown, elapsed duration, localized reset clock/date, time-to-limit ETA (`limit in 1h13m`), or end-of-window forecast | 🟢 | 🟢 | 🔵 | 🟢 | `window`: `5h` \| `weekly`, `metric`: `reset` \| `elapsed` \| `limit-eta` \| `forecast`, `showDate` (`false`), `timeFormat`: `24h` \| `12h`, `timezone`, `locale`, `hoursOnly` (`false`), `showBar`, `invertFill` |
| `banked-resets` | Banked Resets | Antigravity banked quota resets remaining and claimable count (`↻ 3 (1 ready)`) | ⚫ | 🟢 | ⚫ | ⚫ | `hideWhenZero` (`true`), `showExpiry` (`false`) |
| `ai-credits` | AI Credits | Remaining AI credits (AGY) or credits consumed (Codex) (`480 cr`) | ⚫ | 🟢 | ⚫ | 🟢 | `lowThreshold` (`20`), `hideWhenZero` (`false`) |

### Workspace & Git (12)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `cwd` | Working Directory | Workspace path with optional segment limit and OSC 8 clickable editor hyperlink | 🟢 | 🟢 | 🟢 | 🟢 | `format`: `fish` \| `basename` \| `full`, `segments` (`1–20`), `clickable`: `false` \| `true` \| `file` \| `vscode` \| `cursor` \| `zed`, `glyph` |
| `added-dirs` | Added Directories | Count of extra workspace directories added to a Claude Code session (`+2 dirs`) | 🟢 | ⚫ | ⚫ | ⚫ | `hideWhenZero` (`true`), `showIcon` (`false`) |
| `git-root-dir` | Repo Root Dir | Git / Jujutsu repository root directory basename with optional clickable editor link | 🔵 | 🔵 | 🟢 | 🔵 | `clickable`: `false` \| `true` \| `file` \| `vscode` \| `cursor` \| `zed`, `showIcon` (`true`) |
| `git-branch` | Git Branch | Active Git branch, detached HEAD `(sha)`, or Jujutsu bookmarks with optional fish abbreviation & clickable URL | 🔵 | 🟢 | 🟢 | 🔵 | `showIcon` (`true`), `fishStyle` (`false`), `clickable` (`false`) |
| `git-changes` | Git Changes | Dirty flag `*`, conflicts `!N`, ahead/behind `↑↓`, `+ins -del` diff stats, or single-part split mode (Git & JJ) | 🔵 | 🔵 | 🔵 | 🔵 | `part`: `all` \| `status` \| `insertions` \| `deletions` \| `staged` \| `unstaged` \| `untracked` \| `conflicts` \| `ahead-behind`, `showAheadBehind` (`true`), `showDiffStat` (`true`), `showCounts` (`false`), `showClean` (`false`), `untrackedFiles`: `auto` \| `normal` \| `no` (`auto`) |
| `git-sha` | Git Commit SHA | Short or full commit hash of the active Git HEAD | 🔵 | 🔵 | 🔵 | 🔵 | `length` (`7` \| `full`), `showIcon` (`true`) |
| `git-worktree` | Git Worktree | Linked git worktree (or JJ workspace) name, mode badge, branch, or original branch | 🟢 | 🔵 | 🟢 | 🔵 | `mode`: `name` \| `mode` \| `branch` \| `original-branch`, `fishStyle` (`false`), `rawValue` |
| `git-remote` | Git Remote | Repository `owner/repo`, `owner`, or `repo` with clickable HTTPS link (`dev/xstatusline`) | 🟢 | 🔵 | 🟢 | 🔵 | `format`: `owner/repo` \| `owner` \| `repo`, `ownerOnlyIfFork` (`false`), `clickable` (`true`), `showIcon` |
| `pr-status` | PR / MR Status | Active GitHub PR `#142 ✓` or GitLab `MR #142 ✓` (lazy cached `gh`/`glab`; 0ms when unused) | 🟢 | 🔵 | 🔵 | 🔵 | `showDraft` (`true`), `showReview` (`true`), `showTitle` (`false`), `clickable` (`true`), `showIcon` |
| `git-ci-status` | PR / MR CI Checks | CI check rollup counts (`✗1 ●1 ✓5`) piggybacking on the cached `gh`/`glab` review lookup with zero extra subprocesses | 🔵 | 🔵 | 🔵 | 🔵 | `hideWhenEmpty` (`true`), `clickable` (`false`) |
| `git-fork` | Upstream / Fork | Fork badge or upstream repository `owner/repo` with clickable HTTPS URL (via `upstream` remote) | 🔵 | 🔵 | 🔵 | 🔵 | `mode`: `badge` \| `upstream-owner` \| `upstream-repo` \| `upstream-owner/repo`, `clickable` (`true`), `showIcon` |
| `vcs-revision` | JJ / VCS Revision | Jujutsu (`jj`) short change ID + optional first-line description, or fallback Git commit SHA | 🔵 | 🔵 | 🔵 | 🔵 | `showDescription` (`false`), `maxLength` (`32`), `showIcon` (`true`) |

### System, Layout & Custom (7)

| Widget Type | Name | Description | CC | AGY | GK | CDX | Key Options |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `free-memory` | System Memory | Host RAM telemetry (`free`, `used`, `percent`, or `ratio`) with threshold coloring | 🟢 | 🟢 | 🟢 | 🟢 | `mode`: `free` \| `used` \| `percent` \| `ratio`, `warnAt` (`80`), `dangerAt` (`92`), `showIcon` (`true`), `numberFormat` |
| `terminal-width` | Terminal Width | Effective terminal column width available to the statusline (`120 cols`) | 🟢 | 🟢 | 🟢 | 🟢 | `showIcon` (`false`), `rawValue` |
| `separator` | Separator | Static divider between adjacent widgets (optionally inherits prior widget colors via `inheritSeparatorColors`) | 🟢 | 🟢 | 🟢 | 🟢 | `character` (defaults to `defaultSeparator`) |
| `flex-separator` | Flex Separator | Elastic spacer pushing trailing widgets to the right | 🟢 | 🟢 | 🟢 | 🟢 | Controlled by top-level `flexMode` |
| `custom-text` | Custom Text | Static custom label or emoji snippet | 🟢 | 🟢 | 🟢 | 🟢 | `text` |
| `custom-command` | Custom Command | Execute a shell command (`sh -c` on POSIX, `cmd.exe /d /s /c` on Windows) with timeout, stdin JSON (`NormalizedStatusContext`), and optional TTL cache | 🟢 | 🟢 | 🟢 | 🟢 | `command`, `timeoutMs` (`1000`), `preserveColors`, `maxWidth`, `metadata.passStdin` (`true`), `metadata.cacheTtlSec` |
| `link` | Hyperlink | Static clickable OSC 8 hyperlink with sanitized URL schemes (`http`/`https`/`file`/`vscode`/`cursor`/`zed`) | 🟢 | 🟢 | 🟢 | 🟢 | `url`, `text`, `showIcon` (`true`) |

---

## ◈ Themes, Gradients, Powerline & Icons

- **11 Curated Themes** *(all WCAG AA `>= 4.5:1` contrast calibrated)*:
  `catppuccin-mocha` *(default)*, `tokyo-night`, `nord`, `nord-aurora`, `dracula`, `gruvbox`, `monokai`, `solarized`, `one-dark`, `default`, `minimal`
- **OKLab Foreground Gradients**:
  Set `fg` on any widget or `globalFg` globally/per-harness for continuous whole-line sweeps:
  - **15 named presets (`gradient:<name>`)**: `atlas`, `cristal`, `teen`, `mind`, `morning`, `vice`, `passion`, `fruit`, `instagram`, `retro`, `summer`, `rainbow`, `pastel`, `aurora`, `solar`
  - **Custom hex stops**: dash-separated (`gradient:38bdf8-818cf8-f472b6`) or comma-separated (`gradient:hex:38bdf8,#818cf8,#f472b6`)
  - Renders smoothly in truecolor & 256-color terminals, degrades cleanly to ANSI-16 / plain text, preserves Powerline pill backgrounds & arrows, and samples OKLab hex per pill on Codex CLI UI Trees (`<= 256` nodes).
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
cat hook.json | xsl --hook            # Record Claude Code hook event silently (0 stdout, exit 0)

# Global flags:
xsl -h | --help | help [subcommand]   # Show top-level or subcommand help
xsl -v | --version                    # Print CLI version
xsl --hook                            # Shorthand for `xsl hook`
```

| Subcommand | Description & Flags |
| :--- | :--- |
| `tui` / `config` | Launch the interactive Ink configuration TUI. Flags: `--config <file>`, `--home <dir>` |
| `render` *(or piped stdin)* | Parse stdin JSON and output the rendered statusline (also silently dispatches Claude `PreToolUse`/`UserPromptSubmit` hook JSON when piped through wrapped commands). Flags: `--harness <id>` (aliases `claude-code`, `cc`, `antigravity`), `--format <ansi\|plain\|json>`, `--plain`, `--json`, `--width <cols>`, `--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`, `--config <file>`, `--no-enrich` (`--skip-enrichers`) |
| `hook` / `--hook` | Silent Claude Code hook receiver (`PreToolUse` Skill / `UserPromptSubmit`): validates `session_id`, persists activity atomically to private cache (`0o600`), emits zero stdout bytes, and always exits `0`. |
| `install [target]` | Install into `claude \| agy \| grok \| codex \| all` (omit target to view detection status, or run `install --sync-hooks` standalone). Flags: `--dry-run` (`-n`), `--mode <global\|npx\|local>`, `--local-bin <path>`, `--codex-mode <mcp\|legacy>`, `--refresh-interval <n\|off>` (Claude `1–60` or `off`; Grok seconds), `--[no-]hide-vim-indicator` (Claude), `--[no-]stack-with-default` (AGY), `--sync-hooks` (sync `_tag: "xstatusline-managed"` Claude `skills` hooks), `--config <file>`, `--force` (`-f`, include undetected harnesses on `all`), `--home <dir>`, `--json` |
| `uninstall [target]` | Safely remove from `claude \| agy \| grok \| codex \| all` (omit target to view detection status; also cleans up `_tag: "xstatusline-managed"` Claude hooks). Flags: `--dry-run` (`-n`), `--codex-mode <mcp\|legacy>`, `--force` (`-f`, required to remove custom third-party hooks), `--home <dir>`, `--json` |
| `preview [target]` | Render realistic fixture payloads in your terminal (optional positional `claude \| agy \| grok \| codex \| all`). Flags: `--all` (`-a`), `--harness <id>`, `--width <cols>`, `--theme <id>`, `--format <ansi\|plain\|json>`, `--plain`, `--json`, `--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`, `--config <file>`, `--allow-custom-commands` (opt in to execute `custom-command` shell widgets; disabled by default) |
| `doctor` | Inspect Node.js `>=20`, `CLAUDE_CONFIG_DIR`, Jujutsu (`jj`) binary when inside a `.jj` repo, Claude `skills` hook sync status, installed CLIs (`claude`/`agy`/`grok`/`codex`), corrupt/invalid config health (without modifying disk), Nerd Font/Powerline glyph self-check, and in-process render latency benchmark (5 runs, `skipEnrichers`). Flags: `--json`, `--home <dir>`, `--config <file>` |
| `capture` | Diagnostic passthrough proxy logging timestamped host stdin payloads to `~/.config/xstatusline/captures/` (or `--out`, `0o600` owner-only permissions) while rendering normally. Flags: `--harness <id>`, `--out <dir>` (`--out-dir`), `--redact`, `--width <cols>`, `--color-level <none\|16\|256\|truecolor\|0\|1\|2\|3>`, `--config <file>`, `--home <dir>`, `--no-enrich` (`--skip-enrichers`) |
| `export [file]` | Export the active configuration as clean `settings.json` or a compact `xsl1:...` share code (stdout stays pure for piping; file writes are atomic and refuse overwrite without `--force`). Flags: `-o` / `--output <file>` (`-` for stdout), `--format <json\|code>`, `--code`, `-c` / `--clipboard`, `--compact`, `--strip-commands`, `-f` / `--force` (creates `.bak` when overwriting), `--config <file>` |
| `import [source]` | Import a configuration from a JSON/code file, `xsl1:...` share code, `-` (or piped stdin), or system clipboard with automatic format detection (`xstatusline` JSON, `xsl1:...`, `ccstatusline` v1–v4). Blocks writing `custom-command` widgets unless `--allow-commands` or `--strip-commands` is passed. Flags: `--from <auto\|xstatusline\|ccstatusline>` (default `auto`; `--from ccstatusline` without a path defaults to `~/.config/ccstatusline/settings.json`), `--path <file>`, `--code <string>`, `-c` / `--clipboard`, `--merge` (overlay imported fields onto existing `settings.json`, preserving untouched settings and harness overrides), `--output <file>` (`--config <file>`), `--allow-commands`, `--strip-commands`, `-n` / `--dry-run`, `-f` / `--force` (creates `.bak` backup), `--json` |
| `update [action]` | Check for releases (npm Registry primary + GitHub Releases fallback), manually upgrade (`npm`/`pnpm`/`yarn`/`bun` global or clean Git checkout), or manage automatic updates. Actions: `check`, `status`, `auto` (`enable`), `notify`, `off` (`disable`). Flags: `-c` / `--check`, `--status`, `--dry-run`, `-y` / `--yes`, `-f` / `--force`, `--version <semver>`, `--channel <latest\|beta\|next>`, `--method <auto\|npm\|pnpm\|yarn\|bun\|git>`, `--source <auto\|npm\|github>`, `--registry <url>`, `--mode <notify\|auto\|off>`, `--interval <hours>`, `--set-channel <channel>`, `--config <file>`, `--json` |
| `mcp` / `serve` | Run the stdio JSON-RPC 2.0 MCP statusline provider for Codex CLI (`>=0.173.0`) with live `settings.json` hot-reload and stateful per-thread session/turn timing. Flags: `--harness <codex>`, `--capture-dir <dir>` (`--capture <dir>`), `--redact`, `--config <file>`, `--no-enrich` (`--skip-enrichers`) |
| `help [subcommand]` | Display top-level help or help for a specific subcommand (e.g. `xsl help install`). |

### Export, Share Codes & Migration

```bash
# 1. Export / import a clean JSON file (compatible with --config and dotfiles)
xsl export -o ./my-statusline.json
xsl preview --all --config ./my-statusline.json
xsl import ./my-statusline.json --dry-run
xsl import ./my-statusline.json --force              # Full replace (creates timestamped .bak backup)
xsl import ./my-statusline.json --merge --force      # Merge onto existing config, keeping untouched overrides

# 2. Share via compact xsl1:... share code
xsl export --code                                    # Prints xsl1:... to stdout
xsl import "xsl1:..." --dry-run                      # Or pass --code "xsl1:..."

# 3. Round-trip via the system clipboard
xsl export --code --clipboard                        # Copy share code directly to clipboard
xsl import --clipboard --dry-run                     # Auto-detects JSON, xsl1:, or ccstatusline v1–v4

# 4. Pipe export directly into import (stdin via `-` or piped non-TTY)
xsl export | xsl import - --dry-run

# 5. Safe handling of custom-command widgets
xsl export --code --strip-commands --clipboard       # Sanitize custom commands before sharing
xsl import ./shared.json --strip-commands --force    # Remove custom-command widgets on import
xsl import ./shared.json --allow-commands --force    # Explicitly trust and keep custom commands

# 6. Migrate from ccstatusline (v1–v4 — maps supported non-OAuth widgets & v4 display/cache settings)
xsl import --from ccstatusline --dry-run             # Reads ~/.config/ccstatusline/settings.json
xsl import --from ccstatusline --path ./ccstatusline.json --merge --force
```

> 🎨 **Recommended & Community Setups**: Grab the [**author's recommended 3-zone pure-text daily driver**](https://github.com/wanghao9610/xstatusline/discussions/1#discussioncomment-20176865) or browse & share `xsl1:...` setups in [**GitHub Discussions #1**](https://github.com/wanghao9610/xstatusline/discussions/1).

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

### Schema Options

- **Top-Level & Per-Harness Override Fields** (`overrides.claude | agy | grok | codex | generic`):
  - `theme`: `catppuccin-mocha` \| `tokyo-night` \| `nord` \| `nord-aurora` \| `dracula` \| `gruvbox` \| `monokai` \| `solarized` \| `one-dark` \| `default` \| `minimal`
  - `colorLevel`: `none` \| `16` \| `256` \| `truecolor` (capped by terminal capability & `NO_COLOR`/`FORCE_COLOR`)
  - `iconStyle`: `emoji+nerd` \| `emoji` \| `nerd` \| `text` \| `none`
  - `defaultSeparator` / `defaultPadding` / `defaultPaddingSide`: custom separator, padding strings (`""` supported), and padding placement (`both` \| `left` \| `right`)
  - `flexMode`: `full` (fill terminal width) \| `full-minus-40` (reserve 40 cols, floor 60) \| `full-until-compact` (full width until Claude context is within ~60k tokens of the window, when Claude Code shows its auto-compact notice: `70%` of 200k, `~94%` of 1M; `>= 70%` when token counts are unknown)
  - `truncateMode`: `smart` (drop lowest-priority pills, then ellipsis-truncate) \| `drop` \| `ellipsis` \| `none`
  - `globalBold`, `globalFg`, `globalBg`: global typography and fallback foreground/background overrides (`globalFg` also accepts `gradient:<preset>` or hex-stop gradients for continuous whole-line sweeps)
  - `minimalistMode`: boolean; globally forces raw values (`rawValue: true`) across widgets for ultra-compact bars
  - `inheritSeparatorColors`: boolean; in non-Powerline mode, default/manual separators inherit the preceding visible widget's `fg`/`bg`
  - `numberFormat`: `{ token?, speed?, percent?, memory?, cost? }`, each `{ style?: "precise" | "compact" | "whole", decimals?: 0..6 }` (overrides per-widget `numberFormat` by kind)
  - `cache`: `{ gitTtlSeconds?, customCommandTtlSeconds?, terminalWidthTtlSeconds? }` (`gitTtlSeconds: 0` reuses cached Git status indefinitely until `.git/HEAD` or `.git/index` mtime changes)
  - `update` *(global)*: `{ mode?: "notify" | "auto" | "off", checkIntervalHours?: 1..720, channel?: "latest" | "beta" | "next" }` (defaults to `notify` every `24h` on `latest`; also configurable via `xsl update` or TUI `u` Update Manager / **Terminal Options**)
  - `maxLines`: integer `1`–`10` (caps visible lines globally or per harness)
  - `lines`: array of widget lines (overrides the full line/widget layout for a specific harness under `overrides.<harness>.lines`)
  - `powerline`: `{ enabled, style, startCap, endCap, autoAlign, continueThemeAcrossLines }`
  - `codex`: `{ mode: "mcp" | "legacy", compact?: boolean, maxItems?: 1..20 }` (also editable in TUI **Terminal Options**)
- **Common Per-Widget Fields**: `fg`, `bg` (`#RRGGBB`, `#RGB`, `ansi256:N`, named ANSI color, semantic theme token such as `accent`, `warn`, `danger`, `widgets.cwd`, or `gradient:...` on `fg`), `bold`, `dim` (`boolean` \| `"parens"` — dims only parenthesized substrings `(...)`), `label`, `glyph` (custom icon override; `""` suppresses), `rawValue`, `merge` (`off` \| `merge` \| `merge-no-pad`), `excludeFromAutoAlign`, `numberFormat` (`{ style?, decimals? }`), `priority` (`0`–`100`), `maxLength`, `hideWhenZero`, `hideWhenEmpty`, `hideWhenOff`, `hideDefault`, `hideStates`.

### Environment Variables

| Variable | Effect |
| :--- | :--- |
| `XSTATUSLINE_CONFIG` | Explicit path to `settings.json` (highest priority) |
| `XDG_CONFIG_HOME` | Base config directory (`$XDG_CONFIG_HOME/xstatusline/settings.json`) |
| `XDG_CACHE_HOME` | Base private cache directory (`$XDG_CACHE_HOME/xstatusline`, defaults to `~/.cache/xstatusline`, `0o700`) |
| `CLAUDE_CONFIG_DIR` | Custom Claude Code configuration directory (overrides `~/.claude` for `install`, `doctor`, layered settings, and local usage-history profile isolation) |
| `XSTATUSLINE_CONTEXT_WINDOW_SIZE` | Hard override for context window size in tokens (accepts `200k`, `1M`, `1000000`; also honors `CCSTATUSLINE_CONTEXT_WINDOW_SIZE`) |
| `XSTATUSLINE_CONTEXT_SIZE_FALLBACK` | Fallback context window size when host payload omits `context_window_size` (also honors `CCSTATUSLINE_CONTEXT_SIZE_FALLBACK`) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | Override Claude Code auto-compact window in tokens (`100k`–`1M`) used by `context-usable` |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | Lower Claude Code's auto-compact threshold percentage (`1`–`100`, capped at `80%`) used by `context-usable` |
| `DISABLE_AUTO_COMPACT` | Set to `1` / `true` / `yes` / `on` to treat 100% of Claude's context window as usable in `context-usable` (also honors `DISABLE_COMPACT`) |
| `GROK_HOME` | Custom Grok CLI home directory (`$GROK_HOME/config.toml` & `.usage-cache.json`) |
| `XSTATUSLINE_NO_NETWORK` | Set to `1` / `true` / `yes` to disable **all** network enrichers and update checks (`grok usage --json`, `claude-status`, `pr-status`/`git-ci-status` `gh`/`glab` lookups, and `xsl update` checks) |
| `XSTATUSLINE_GIT_MODE` | Control Git probing mode: `auto` (default, adaptive fast-path + slow-repo background refresh), `head-only` (zero subprocesses; direct `.git/HEAD` & `commondir` read only), or `off` (skip Git probing completely) |
| `XSTATUSLINE_NO_UPDATE_CHECK` | Set to `1` / `true` / `yes` to disable automatic background update checks (also auto-disabled under `CI=1`) |
| `XSTATUSLINE_UPDATE_REGISTRY` | Custom npm registry URL (`https://` or loopback `http://`) for `xsl update` checks and installs |
| `XSTATUSLINE_REVIEW_HOSTS` | Comma-separated opt-in allowlist of self-hosted/enterprise GitHub or GitLab hostnames for `pr-status` & `git-ci-status` (e.g. `gitlab.corp.example,github:git.internal`; defaults to exact `github.com` and `gitlab.com` only) |
| `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` | Shared HTTP/HTTPS/SOCKS5 proxy configuration for public `claude-status` and `xsl update` fetches (macOS also auto-reads `scutil --proxy`) |
| `NO_COLOR` / `FORCE_COLOR` | Disable ANSI output (`NO_COLOR=1`) or force ANSI color level (`0`–`3`) |
| `COLUMNS` | Explicit terminal column width override |
| `TMUX` / `TMUX_PANE` | Enables live `tmux` pane width probing when stdio is piped |

### Security & Privacy

- **`custom-command` Safety**: `custom-command` widgets are read **exclusively** from your personal user-level configuration (`~/.config/xstatusline/settings.json`), never from project-local repository files, preventing untrusted repositories from executing arbitrary shell commands. Execution is suppressed during TUI live preview, `xsl doctor`, and `xsl preview` unless `--allow-custom-commands` is explicitly passed. During config import, `xstatusline` scans both global `lines` and per-harness `overrides` for `custom-command` widgets: the CLI refuses to write by default unless `--allow-commands` or `--strip-commands` is passed, and the TUI opens a security review modal. Use `--strip-commands` when sharing configs.
- **Zero OAuth Credential Harvesting**: `xstatusline` **never** reads OAuth tokens from OS keychains, `~/.claude/.credentials.json`, or `~/.grok/auth.json`, and **never** calls private AI provider quota/billing HTTP endpoints directly. Claude Code, Antigravity (`agy`), and Codex quotas come exclusively from official host-pushed `stdin` / MCP payloads paired with purely local caches (`$XDG_CACHE_HOME/xstatusline/startup/` and `$XDG_CACHE_HOME/xstatusline/usage-history/` with `0o700` dirs / `0o600` atomic files).
- **Opt-In `claude-status` (`status.claude.com`)**: Triggered **only** when `claude-status` is configured on Claude Code. Fetches public status/incident JSON from `https://status.claude.com/api/v2/` via the shared proxy with **no credentials**, cached for 5 minutes (1-hour stale fallback). Strictly gated by `XSTATUSLINE_NO_NETWORK=1` and `--no-enrich`.
- **Controlled Claude `--hook` (`skills`)**: Opt-in via `xsl install claude --sync-hooks` (or TUI Install Center). Writes only `_tag: "xstatusline-managed"` `PreToolUse` (`Skill`) and `UserPromptSubmit` entries when Claude's `statusLine` points to `xstatusline`/`xsl`, never clobbering third-party user hooks on install or `uninstall`. `xsl --hook` / `xsl hook` (and silent piped dispatch) validates `session_id` strictly against path traversal (`..`, `/`, `\`, control chars), writes `0o600` hashed state, emits zero stdout bytes, and exits `0`.
- **Grok Quota Enrichment**: When rendering on Grok with quota/spend/account widgets configured (`rate-limit-5h`, `rate-limit-weekly`, `spend-limit`, `quota-timer`, `account`), `xstatusline` exclusively invokes the official `grok usage --json` CLI binary and caches the result locally in `~/.grok/.usage-cache.json` (300s TTL); it never reads `~/.grok/auth.json` or calls internal billing HTTP endpoints directly. Disable with `XSTATUSLINE_NO_NETWORK=1`, `--no-enrich`, or by removing those widgets from your Grok config.
- **Opt-In `pr-status` & `git-ci-status` Lookup**: Absent from the default layout. When added, reads `~/.ssh/config` to canonicalize SSH host aliases and invokes `gh` (including `statusCheckRollup`) / `glab` (`head_pipeline`) only for exact `github.com` and `gitlab.com` remotes by default (`git-ci-status` piggybacks with zero extra subprocesses). Opt in to self-hosted hosts via `XSTATUSLINE_REVIEW_HOSTS`; disable with `XSTATUSLINE_NO_NETWORK=1` or `--no-enrich`.
- **Read-Only Local Enrichers & Corrupt-Config Preservation**: Git, Jujutsu (`jj --ignore-working-copy --no-pager --color never`), and transcript enrichers use argument arrays (`execFile`, no shell) and never mutate working copies. Layered Claude settings reads are strictly local and bounded (`<= 2 MiB`). The Codex MCP server may run local `ps`, `lsof` (or read `/proc/<pid>/cwd`), `stty`, and `tmux` probes (`--no-enrich` skips all enrichers/probes). Corrupt `settings.json` files are never auto-overwritten on disk. Runtime caches use `0o700`/`0o600` atomic writes, and host edits create timestamped `.bak` backups. See [`SECURITY.md`](./SECURITY.md) for the full security policy.

---

<a id="troubleshooting"></a>
## ◈ Troubleshooting

- **Run `xsl doctor` first**: Checks Node.js `>=20`, `CLAUDE_CONFIG_DIR`, `jj` availability (in `.jj` repos), Claude `skills` hook sync, active config health, all 4 host CLI installations/versions, Powerline/Nerd Font glyph rendering, and in-process render latency (`xsl doctor --json` for machine-readable output).
- **Statusline shows `[! config error]`**: Your `settings.json` has invalid JSON or fails schema validation. `xstatusline` left your file untouched on disk and rendered using safe defaults. Run `xsl doctor` to see the exact syntax/schema error, fix the file, or open `xsl` and confirm saving in the TUI (which backs up the broken file as `.bak`).
- **`skills` widget always shows `none`**: Run `xsl install claude --sync-hooks` (or check `xsl doctor`) to install the `_tag: "xstatusline-managed"` `PreToolUse` / `UserPromptSubmit` hooks into Claude's `settings.json`.
- **Garbled icons or `[?]` boxes**: Install a [Nerd Font](https://www.nerdfonts.com/) in your terminal, or open `xsl` → **Powerline & Themes** and set `Icon Style` to `emoji` (or `text`) and `Separator Style` to `none` (flat colored pills) or disable `Powerline Mode`.
- **Inspect live host payloads**: Temporarily point a host hook at `xsl capture --redact` (saves to `~/.config/xstatusline/captures/` by default, or `--out <dir>`), or pass `--capture-dir ./captures --redact` to `xsl mcp --harness codex` (saves to `./captures`). Captured envelopes scrub emails, home prefixes, and credentials before writing with `0o600` permissions.
- **Codex CLI MCP statusline not showing**:
  - Verify Codex CLI is `>=0.173.0` (`codex --version`).
  - Run `xsl doctor` to confirm `[features] tui_extensions_statusline = true`, `[mcp_servers.xstatusline]`, and `[tui] status_line_provider` in `~/.codex/config.toml`.
  - Changes saved to `settings.json` reload automatically on the next MCP poll without restarting Codex.
  - On older Codex builds, install the auto-mapped built-in fallback via `xsl install codex --codex-mode legacy`.
- **Strict offline or proxied networks**: All network enrichers (`grok usage --json`, public `claude-status`, and `gh`/`glab` PR/CI lookups) respect `XSTATUSLINE_NO_NETWORK=1` and `--no-enrich`. HTTP fetches share proxy support for `HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` and macOS `scutil --proxy`.
- **Dimmed zeros at session start**: Compatible metric widgets render dimmed zero baselines on turn 0 to eliminate layout jitter. Set `"hideWhenZero": true` on any widget (or toggle **Hide When Zero** in `WidgetConfigModal`) to hide it until active.
- **Wrong line width in `tmux` or narrow splits**: `xstatusline` probes `COLUMNS`, `tmux` pane width (`$TMUX` + `$TMUX_PANE`), and controlling/ancestor TTYs automatically. Use `--width <cols>` or `COLUMNS` to test or pin a fixed width.

---

## ◈ Architecture

`xstatusline` cleanly isolates the lightweight non-interactive hot path from the lazy-loaded Ink TUI:

```text
src/cli.ts  (zero static react/ink/smol-toml imports)
 ├─ Hot path: render / hook / capture / preview / mcp
 │   └─ src/core/pipeline.ts
 │       ├─ src/adapters/    (claude, agy, grok, codex, generic + auto-detect)
 │       ├─ src/enrichers/   (lazy: git mtime, jj, transcript, claude-settings, claude-hooks,
 │       │                    claude-status, usage-history, grok-usage,
 │       │                    shared http-proxy, startup-cache, PR/MR + CI review)
 │       ├─ src/widgets/     (75 widgets + unified numberFormat -> canonical RenderedLine IR)
 │       └─ src/render/      (OKLab gradient engine, ansi Powerline/plain, plain/json, codex-ui Tree)
 ├─ Host & config management: install / uninstall / doctor / export / import
 │   ├─ src/installers/      (atomic JSON & comment-preserving TOML + host params + managed hooks + .bak)
 │   └─ src/config/          (Zod schema, safe recovery, per-harness overrides, export/import/merge, ccstatusline v4)
 ├─ Codex MCP server: src/mcp/codex-server.ts (zero-dep stdio JSON-RPC 2.0 + stateful session/turn & EMA speed trackers)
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

### v0.6.0

- **Weekly-Only Quotas Without Fake 5h**: `rate-limit-5h` is now omitted when no 5h bucket is reported (weekly-only plans on Claude, Codex, and AGY) instead of showing the v0.4.0 dimmed `5h 0%` baseline.
- **No Cross-Entry Quota Bleed**: Codex takes 5h/weekly from a single best-matching populated rate-limit entry, AGY rolling windows stay within the active model family, disabled Claude/Codex windows are ignored, and the startup cache evicts stale sibling windows.

### v0.5.0

- **Git & JJ Subprocess Hardening, Single-Flight Locks & Adaptive Background Refresh**: Replaced `execFile` with detached process-group `SIGKILL` + pipe cleanup (`bounded-spawn.ts`) and cross-process single-flight locks (`proc-lock.ts`, tracking `workerPid` and live/D-state `childPids`) shared across Claude, AGY, Grok, and Codex MCP. One-shot `render` now enforces a 300ms soft budget and automatically transitions slow repos to zero-blocking foreground rendering backed by a single lock-protected detached `__git-refresh` worker.
- **On-Demand Capability Probing, `-uno` Self-Healing & Exponential Backoff**: Active widgets now drive exact Git probe capabilities (zero subprocesses for branch/sha/worktree/root-dir, direct `.git/config` remote parsing, `probedCapabilities` cache isolation). Added `git-changes.untrackedFiles` (`auto` | `normal` | `no`), replaced the 2s degraded cap with `15s → 300s` exponential backoff (early-breaking on `.git/HEAD` / `.git/index` / `.jj` mtime changes), added `XSTATUSLINE_GIT_MODE=auto|head-only|off`, and suppressed false clean `✓` via `statusUnavailable: true`.
- **Bilingual Website, Live Playground & TUI Fix**: Shipped the interactive bilingual site/playground (`site/`) and synchronized TUI input lock transitions.

### v0.4.0

- **Accurate Session Token Totals with Subagents (Claude, AGY, Codex)**: `tokens-input` is now cache-inclusive (non-cached + cache read + cache write) so `in + out = tot`; Claude subagent transcripts (`<session>/subagents/agent-*.jsonl`), AGY child conversations (recursive, from `.system_generated/subagents/`), and Codex child threads (guardian reviews and multi-agent workers linked by `parent_thread_id`, forked history excluded) are now added to `tokens-input` / `tokens-output` / `tokens-total`. Grok already counted both and is unchanged.
- **AGY Context-Scoped Payload Detection**: AGY 1.5.x `total_input_tokens` is recognized as the live context, so token totals come from full-session transcripts and `context-length` uses AGY's own context size (matching its percentage).
- **Dimmed `rate-limit-5h` Reset Baseline**: On weekly-only quota payloads `rate-limit-5h` shows a muted `0%` baseline instead of disappearing, with a new `hideWhenZero` option.

### v0.3.2

- **Complete TUI Widget Options & Aligned Host Refresh UX**: Exposed every remaining widget-specific option across 15 widgets plus universal `numberFormat`, `maxLength`, `priority`, and `excludeFromAutoAlign` controls in `WidgetConfigModal`; aligned Claude/Grok refresh presets (`1s`/`2s`/`5s`/`10s`/`30s`/`60s`), auto-configured 5s refresh on `install claude`/`install grok`, added read-only AGY/Codex Host Parameters, and linked `HarnessOverridesMenu` (`P`) directly to Host Parameters.
- **Auto-Named Session Titles, Widget Defaults & Color Alignment**: Enriched `session-name` from Claude transcripts/session registry and AGY `annotations/*.pbtxt`; added muted/dim empty placeholders (`hideWhenEmpty`) and matching `widgets.session` colors for `session-name` & `session-id`, default `tot` prefix (+ opt-in `showIcon`) for `tokens-total`, and harness-matched default colors for `version`.
- **Multi-Line Codex UI & Enricher Refresh Hardening**: Added multi-line `col` layout and post-timeout render recovery for Codex MCP, hardened Git/JJ/PR/CI mtime fingerprints and transient-failure backoff, added atomic fetch locking and 60s TTL for Grok usage, fixed AGY/Grok live session clocks, and guarded AGY epoch-0 resets & stale `startup-cache` quota downgrades.

### v0.3.1

- **Claude Code 2.1.x Context-Scoped Token Totals**: Claude Code 2.1.x reports `context_window.total_*_tokens` for the last API call rather than the session. `token-speed` no longer collapses below ~10 tok/s (full-session transcript output ÷ cumulative API time), and `tokens-input` / `tokens-output` / `tokens-total` now show full-session transcript sums instead of the current context.
- **`full-until-compact` on 1M-Context Models**: The auto-compact notice reservation now triggers on `<= 60k` tokens of headroom instead of a fixed `70%`, so 1M-context sessions keep full width (and the 5h/7d quota widgets) until ~94%.

### v0.3.0

- **Account-Safety Hardening (Zero OAuth Token Harvesting)**: Removed the Claude OAuth Usage API enricher (`claude-usage.ts`), Grok's direct `auth.json` / billing HTTP API fallback, the OAuth-only `extra-usage` widget (`76 → 75` widgets), and `fable` quota options so `xstatusline` never extracts provider OAuth tokens or calls private quota/billing endpoints directly. Quota telemetry now relies strictly on official host `stdin`/MCP payloads, official `grok usage --json`, and purely local caches (`startup-cache` & `usage-history`).
- **Cross-Harness Context, Cache & Speed Accuracy**: Aligned context window calculations (including Claude 2.1+ `modelSettings.autoCompactWindow`), unified prompt cache semantics and full-session transcript aggregation, and eliminated token throughput spikes across all 4 harnesses.
- **Git/MCP Latency & Runtime Hardening**: Added 3-tier Git timeout fallback with stale cache recovery and background probing, bounded Codex MCP width probing, Turn-0 rate limit hydration, and TUI/updater reliability fixes.

### v0.2.0

- **28 New Widgets & Cross-Harness Unlocks**: Expanded built-in widgets across all 5 categories — adding `session-id`, `active-agent`, `artifacts`, `background-tasks`, `pending-input`, `profile`, `skills`, `voice-status`, `remote-control`, `claude-status`, `context-window`, `exceeds-200k`, `compaction-count`, `cache-io`, `cache-misses`, `last-cache-miss`, `spend-limit`, `model-quota`, `quota-timer`, `added-dirs`, `git-root-dir`, `git-sha`, `git-ci-status`, `git-fork`, `vcs-revision`, `free-memory`, `terminal-width`, and `link`. Unlocked Codex stateful MCP timing (`session-clock`, `turn-timer`, `turn-count`), Claude `sandbox`/`account`, Grok `account`/`spend-limit`, AGY `hg` VCS & `Accept Edits`, and `line` bar styles + time cursors (`▏`).
- **Manual & Automatic Updates (`xsl update` & `UpdateModal`)**: Added the `xsl update` CLI command (`--check`, `--status`, `--dry-run`, `--yes`, `--force`, `--version`, `--channel`, `--method`, `--mode`, `--interval`), dual-source release checks (npm Registry + GitHub Releases fallback) with install-method detection and opt-in background auto-updates (`update.mode: "notify" | "auto" | "off"`), plus the interactive TUI **Update Manager** (`u` on Main Menu / Terminal Options).
- **11 Curated Themes & OKLab Foreground Gradients**: Added 4 WCAG AA themes (`monokai`, `solarized`, `one-dark`, `nord-aurora`), a shared zero-dependency OKLab gradient engine (`gradient:<preset>` across 15 presets or custom hex stops for per-widget and whole-line foregrounds, with per-pill sampling on Codex UI Trees), unified `numberFormat` (`precise`/`compact`/`whole`), `minimalistMode`, `dim: "parens"`, `defaultPaddingSide`, `inheritSeparatorColors`, `excludeFromAutoAlign`, and corrupt `settings.json` preservation with `[! config error]` warnings.
- **Lazy Phase 2 Enrichers & `--hook` Integration**: Added shared HTTP/HTTPS/SOCKS5 proxy transport, read-only Jujutsu (`jj --ignore-working-copy`), `.git` mtime-aware caching & upstream fork detection, `gh`/`glab` CI check rollups, Claude layered settings (`CLAUDE_CONFIG_DIR`), silent `xsl --hook` / `xsl hook` skills tracking, `status.claude.com` 48h health strip, and 30m rolling local quota forecasting.
- **Host Parameter Installers, TUI Studio Upgrades & `ccstatusline` v4 + Merge Import**: Added `--refresh-interval`, `--[no-]hide-vim-indicator`, `--[no-]stack-with-default`, `--sync-hooks`, `CLAUDE_CONFIG_DIR` support, Codex legacy item auto-mapping, `ccstatusline` v1–v4 migration, `xsl import --merge`, and TUI Gradient Picker / Host Params / Merge / corrupt-config recovery confirmation.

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

- **[`ccstatusline`](https://github.com/sirmalloc/ccstatusline)** — Special thanks for pioneering and inspiring the clean, keyboard-driven terminal statusline configuration experience and Powerline ergonomics. Existing `ccstatusline` (v1–v4) users can migrate their configuration anytime via `xsl import --from ccstatusline`.
- **[Ink](https://github.com/vadimdemedes/ink) & [React](https://react.dev/)** — Powering the interactive terminal configuration TUI.
- **[Catppuccin](https://catppuccin.com/), [Tokyo Night](https://github.com/enkia/tokyo-night-vscode-theme), [Nord](https://www.nordtheme.com/), [Dracula](https://draculatheme.com/), [Gruvbox](https://github.com/morhetz/gruvbox), [Monokai](https://monokai.pro/), [Solarized](https://ethanschoonover.com/solarized/), & [One Dark](https://github.com/atom/atom/tree/master/packages/one-dark-syntax)** — Inspiring the palettes of the 11 built-in themes.
- **[Nerd Fonts](https://www.nerdfonts.com/)** — Enabling crisp Powerline separators and developer icons across terminals.

---

## ◈ License

[MIT](./LICENSE)
