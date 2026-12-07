# Changelog

All notable changes to **xstatusline (`xsl`)** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.1] - 2026-12-06

### Fixed

- **Claude `token-speed` stuck below ~10 tok/s**: Claude Code 2.1.x reports `context_window.total_output_tokens` scoped to the last API call (equal to `current_usage.output_tokens`) while `cost.total_api_duration_ms` is cumulative, so `output ÷ API time` collapsed toward zero. Native speed is now only derived from provably cumulative totals; otherwise the transcript enricher divides full-session transcript output tokens by the cumulative API duration (forcing the incremental full-session scan, and never dividing tail-only sums).
- **Claude `tokens-input` / `tokens-output` / `tokens-total` showing the current context instead of session totals**: In Claude Code 2.1.x, `total_input_tokens` is the last call's context size (input + cache read/write) and `total_output_tokens` the last call's output. When these widgets are active, the transcript enricher now replaces them with full-session transcript sums deduped per `message.id` (non-cached input, output, and input + output + cache read/write for the total) via the incremental full-session scan, falling back to the payload values when only the transcript tail can be read (> 32 MiB). Configs without these widgets never open the transcript for it. The adapter also marks context-scoped `tokens.input` as cache-inclusive.
- **`full-until-compact` shrinking too early on 1M-context models**: The 40-column reservation for Claude Code's auto-compact notice now triggers on token headroom (`<= 60k` tokens left, matching Claude Code's `53k` warning buffer plus slack) instead of a fixed `70%`, so 1M-context sessions keep full width (and lower-priority widgets such as the 5h/7d quotas) until ~94%. 200k windows still reserve at 70%.

## [0.3.0] - 2026-12-05

### Removed

- **Claude OAuth Usage API & Grok Direct Billing HTTP Fallback (Account-Safety Hardening)**:
  - Removed `src/enrichers/claude-usage.ts` completely: `xstatusline` no longer reads OAuth credentials from macOS Keychain (`Claude Code-credentials`) or `~/.claude/.credentials.json`, no longer calls `https://api.anthropic.com/api/oauth/usage`, and no longer uses `CLAUDE_SECURESTORAGE_CONFIG_DIR`.
  - Removed Grok CLI's direct `~/.grok/auth.json` token lookup and `https://cli-chat-proxy.grok.com/v1/billing?format=credits` HTTP fallback (and `GROK_CLI_CHAT_PROXY_BASE_URL`). Grok quota enrichment now exclusively invokes the official `grok usage --json` CLI binary and reads `~/.grok/.usage-cache.json`.
  - Hard-removed the OAuth-only `extra-usage` widget (`76 → 75` built-in widgets), `ExtraUsageInfo`, `weekdaysOnly`, and OAuth-only `fable` quota bucket/window options along with their `ccstatusline` importer mappings (`extra-usage-*`, `fable-weekly-*`).

### Changed

- `model-quota` on Claude Code is now strictly native (`compat.claude = "native"`), consuming `rate_limits.seven_day_sonnet` and `rate_limits.seven_day_opus` directly from official Claude Code `stdin` payloads.
- Purely local 30-minute rolling 5h forecast samples (`src/enrichers/usage-history.ts`) now store cache files under `$XDG_CACHE_HOME/xstatusline/usage-history/`.

### Fixed

- **Cross-Harness Context, Cache & Throughput Accuracy**: Aligned context window math across all 4 harnesses (including Claude 2.1+ `modelSettings.autoCompactWindow`), unified prompt cache semantics with full-session transcript aggregation, eliminated token throughput spikes across Grok/Codex/AGY/Claude, guarded bogus `cache-io` percentages without `current_usage`, and recovered synthetic context from transcripts.
- **Git & Codex MCP Latency Hardening**: Added a 3-tier Git timeout fallback with stale cache recovery and soft-timeout background probing, bounded Codex MCP width probing, and enforced MCP soft budgets for `jj` and `review`.
- **Runtime, Enricher & TUI Reliability**: Hydrated Claude Turn-0 rate limits with per-bucket startup cache TTLs, guarded stale tmux `COLUMNS` width, scoped 5h usage history per harness/account, handled async spawn errors on background updates, and fixed Powerline merge cap inversion, decimal cycling, and harness override display leaks.

## [0.2.0] - 2026-12-02

### Added

- **29 New Widgets (47 → 76 total)** across all 4 harnesses (**Claude Code**, **Antigravity CLI (`agy`)**, **Grok CLI**, **Codex CLI**):
  - Context, cache & compaction: `context-window`, `exceeds-200k`, `compaction-count`, `cache-io`, `cache-misses`, `last-cache-miss`
  - Quotas, billing & spending: `spend-limit`, `extra-usage`, `model-quota`, `quota-timer`
  - Session & agent: `session-id`, `active-agent`, `artifacts`, `background-tasks`, `pending-input`, `profile`, `skills`, `voice-status`, `remote-control`, `claude-status`
  - Workspace, VCS & CI: `added-dirs`, `git-root-dir`, `git-sha`, `git-ci-status`, `git-fork`, `vcs-revision` (native Jujutsu `jj` & Mercurial `hg`)
  - System & custom: `free-memory`, `terminal-width`, `link`
- **Manual & Automatic Updates (`xsl update`)**:
  - New `xsl update` CLI command (`--check`, `--status`, `--dry-run`, `--yes`, `--force`, `--version`, `--channel`, `--method`, `--source`, `--registry`, `--mode`, `--interval`, `--set-channel`, plus shorthand actions `auto`/`notify`/`off`/`check`/`status`).
  - Dual-source release checks (npm Registry primary + GitHub Releases fallback) with automatic install-method detection (`npm`, `pnpm`, `yarn`, `bun`, `npx`/`dlx`, and clean local Git checkout), atomic PID locking, private cache (`0o700`/`0o600`), and opt-in non-blocking background auto-updates (`update.mode: "notify" | "auto" | "off"`).
  - New Ink TUI **Update Manager** modal (`u` on Main Menu / Terminal Options), startup update badge, and Global auto-update rows in **Terminal Options** & **Doctor**.
- **OKLab Gradients, 4 New Themes & Visual Upgrades**:
  - Shared OKLab foreground gradient engine (15 presets + custom 2-stop `#RRGGBB-#RRGGBB` stops) for per-widget & whole-line ANSI sweeps and pill-sampled Codex UI Trees (`<= 256` nodes).
  - 4 new WCAG AA themes (`monokai`, `solarized`, `one-dark`, `nord-aurora` — 11 curated themes total).
  - Global & per-widget `numberFormat` (`precise`/`compact`/`whole` + `decimals`), `minimalistMode`, `dim: "parens"`, `defaultPaddingSide`, `inheritSeparatorColors`, `excludeFromAutoAlign`, `line` progress bars with time cursor, custom widget `glyph`, and corrupt-config `[! config error]` preservation badge.
- **4-Harness Deepening & Opt-In Enrichers**:
  - Shared zero-dependency HTTP/HTTPS/SOCKS5 proxy transport (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` + macOS `scutil --proxy`) strictly gated by `XSTATUSLINE_NO_NETWORK=1` & `--no-enrich`.
  - Codex MCP stateful per-thread session tracker unlocking `session-clock`, `turn-timer`, and `turn-count`.
  - Read-only Jujutsu (`jj --ignore-working-copy`), Git `.git/HEAD`+`index` mtime-aware caching, GitHub/GitLab CI check rollups, Transcript compaction boundary & rolling speed window enricher, and opt-in Claude settings / `status.claude.com` / OAuth usage / controlled `_tag: "xstatusline-managed"` Skills hook (`xsl hook` / `--hook`).
  - 4-harness host parameter management (`$CLAUDE_CONFIG_DIR`, Claude `refreshInterval`/`hideVimModeIndicator`, AGY `stack_with_default`, Grok `refresh_interval`, Codex legacy item auto-mapping).
- **`ccstatusline` v4 Parity & Safe Config Merge**:
  - Lossless mapping of all 103+ `ccstatusline` v1–v4 widgets and v4 display/cache settings.
  - `xsl import --merge` & TUI **TransferMenu** **Replace All / Merge** toggle with targeted `custom-command` security review.
- **TUI Studio Upgrades**:
  - `GradientPickerModal`, 3-state `Dim`/`Dim()` cycling, v4 Global Overrides, configurable Cache TTLs, Install Center Host Parameters & Claude Skills Hooks sync, and explicit corrupt `settings.json` overwrite confirmation with `.bak`.

### Compatibility

- Fully backward-compatible additive `version: 1` config schema; existing `settings.json` files and `xsl1:` share codes continue to work unchanged.

## [0.1.0] - 2026-12-02

### Added

- Initial public release of **xstatusline (`xsl`)** supporting Claude Code, Antigravity CLI (`agy`), Grok CLI, and Codex CLI (`>=0.173.0` MCP UI Tree), with 47 widgets, 7 themes, Powerline renderer, interactive Ink TUI Studio, host installers, `xsl1:` share codes, and `doctor`/`preview`/`capture` CLI commands.
