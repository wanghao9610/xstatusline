# Changelog

All notable changes to **xstatusline (`xsl`)** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.10.0] - 2026-12-30

### Fixed

- Codex now renders the status line in a worker thread so synchronous configuration and filesystem reads cannot block MCP response timers. Slow refreshes reuse the previous frame only for the same thread. If a render stalls for 10 seconds, the next poll starts a new worker.
- Workspace probes now get their soft timeout budget after local modules load. The overall render deadline still applies.

### Testing

- Added regression coverage for blocked Codex renders and cross-thread fallback. Limited test concurrency during npm publishing and stabilized module tracing and proxy cancellation tests.

## [0.9.4] - 2026-12-30

### Performance

- **Zero-`zod` Hot-Path Config Caching**: Added `src/config/fast-load.ts` and split schema constants into `src/config/constants.ts` so one-shot renders bypass loading and executing `zod` on warm runs by reading a content-verified (`size`, `mtimeMs`, `ino`, `sha256`, `appVersion`) validated config cache entry (`config-validated`), falling back transparently to full `zod` schema validation and refreshing the cache only on cold start, config edits, or upgrades.
- **Slimmed Hot-Path Render Bundle**: Lazy-loaded non-active harness adapters, enrichers (`transcript`, `claude-settings`, `agy-orchestrator`, `codex-subagents`, `grok-usage`), and preview-only pipeline helpers (`src/core/preview-pipeline.ts`) so the one-shot render entry avoids parsing and importing unused modules at startup.
- **Process-Uptime Hard Render Budget**: Enforced a global wall-clock hard budget (`DEFAULT_RENDER_HARD_TIMEOUT_MS = 3500`, configurable via `XSTATUSLINE_HARD_TIMEOUT_MS`, `0` to disable) anchored to `process.uptime()` across startup, dynamic imports, stdin reading, and pipeline execution—clamping soft enricher timeouts to preserve render headroom, skipping non-essential enrichers, tmux probes, disk cache writes, and auto-update checks when budget is tight or exhausted, and guaranteeing timely output before host `SIGKILL` limits.
- **Deadline-Cancelled Transcript & Subagent Scanning**: Propagated `deadlineMs` through transcript, subagent, and AGY orchestrator scanning loops so large or slow-filesystem session logs stop cleanly on budget expiration instead of blocking past the soft timeout.
- **Bounded Hot-Path Cache Pruning**: Updated automatic cache pruning (`maybePruneCacheDir`) to stamp before sweeping (preventing multi-process stampedes), skip `compile-cache` on the hot path, and bound both inspected entries and wall-clock time via `maxEntries` and `deadlineMs`.

## [0.9.3] - 2026-12-27

### Fixed

- **AGY Orchestrator Thinking Effort Display**: Inferred Planner and Executor reasoning effort for Antigravity CLI Orchestrator sessions when the host statusline payload omits `model.effort`, using a per-role 3-tier fallback (`~/.gemini/antigravity-cli/settings.json` `orchestrator.planner`/`executor` with planner family conflict detection → active `transcript.jsonl` `PLANNER_RESPONSE` model suffixes via head-peek and tail scan, filtering helper models such as `flash-lite` and handling same-model different-effort handoffs → official AGY default `high`). Equal roles collapse to a single value (e.g. `high`), while distinct roles render as `planner/executor` (e.g. `xhigh/medium`) across `effort`, `model`, and `thinking` widgets while keeping native `model.effort` highest priority and leaving non-Orchestrator models untouched.
- **Dual-Role `effort` Widget Level Coloring**: Styled slash-delimited dual-role effort values (`xhigh/medium`) with independent per-level semantic colors and muted separators/brackets under `levelColors` without mid-segment SGR resets, preserving Powerline backgrounds and degrading cleanly under `NO_COLOR`, explicit `fg`, and plain-text output.

## [0.9.2] - 2026-12-27

### Fixed

- **Multi-Session Quota Preservation Across Stale Sibling Omissions**: Startup quota caching now preserves and hydrates valid cached 5-hour/weekly windows when an idle sibling session omits a window alongside a stale or unchanged sibling bucket (preventing multi-session Claude Code, Codex, and AGY panes from wiping `5h` to `5h --` and breaking Turn-0 hydration or regression protection). Explicit window disablement (`disabled: true` / `enabled: false`), new sibling reset windows, higher or confirmed-lower sibling usage, and omissions sustained past the confirmation/guard window still evict immediately.
- **Expired Live Quota Window Guard**: Prevented already-expired live quota windows (`resetsAt <= now`) from overwriting unexpired cached windows (`resetsAt > now`).
- **Claude & AGY Quota Parsing Alignment**: Added `remaining_percentage` fallback and ISO-8601 `resets_at` parsing for Claude `rate_limits` windows, and aligned AGY `enabled: false` and active-family disablement metadata handling with Claude and Codex.

## [0.9.0] - 2026-12-27

### Fixed

- **Non-Blocking Workspace I/O & Soft Render Budget**: Moved workspace filesystem discovery and `.git`/`.jj` metadata reads in VCS, project-cost, and review enrichers to async `fs.promises`, bounded all hot-path enrichers under a shared soft render timeout (`renderSoftTimeoutMs`), and triggered immediate CLI exit (`flushStdoutAndExit`) when any slow enricher is abandoned so network filesystem stalls (BeeGFS FUSE, NFS) no longer hang until the host's 5 s SIGKILL timeout.
- **Reduced Workspace Traversal**: Combined upward `.jj` and `.git` detection so pure Git repos stop immediately without probing parent directories for `.jj`, skipped VCS discovery completely when `XSTATUSLINE_GIT_MODE=off`, reused single-pass `.git` inspection across fallback paths without repeating `.git` stats on timeout, and reused resolved `repoRoot` in `project-cost` without re-walking the directory tree.
- **AGY Tmux Width Probing**: Skipped synchronous `tmux` subprocess calls in AGY whenever the payload already reports a valid non-80 `terminal_width`, and added async, TTL-cached (`cache.terminalWidthTtlSeconds`) tmux pane width probing for missing or stale `80`-column frames.

### Changed

- **Slow-Repo Untracked Retry Interval**: Extended `SELF_HEAL_UNTRACKED_INTERVAL_MS` from 10 minutes to 60 minutes, retained `slowRepo` cache state across the interval, and added `XSTATUSLINE_GIT_SELF_HEAL_UNTRACKED=off` to disable automatic `--untracked-files=normal` retries on slow repositories.
- **POSIX Local Install Command**: Local installs (`--mode local`) for `agy`, `claude`, and `grok` on POSIX now prefix the shell command with `exec` so the host shell replaces itself directly with Node instead of leaving orphan processes on `SIGKILL`.

## [0.8.4] - 2026-12-24

### Fixed

- Codex now returns the previous status line when a refresh takes longer than 150 ms and lets the render finish in the background. The first render retains its 700 ms budget.
- Queued Codex status line reads now count time spent waiting toward their timeout, reducing delays when polls overlap.
- Five-hour and weekly usage indicators now accept confirmed decreases within a reset window while filtering stale readings from other sessions.

## [0.8.3] - 2026-12-24

### Added

- Choose `decode`, `api` or `wall` timing for `token-speed` in settings or the TUI. Each widget can use its own window. Set `showEstimate: true` to mark estimated generation rates with `~`. An unavailable explicit measurement displays as `—`.
- Set `scope` to `session` or `turn` on input, output, total and cached token widgets. Cached tokens can show reads, writes or both.

### Fixed

- Codex now uses response timing when available and avoids subtracting first-token latency from earlier reasoning. Claude Code and Grok track API usage deltas. Antigravity separates planner time from elapsed time. Pi tracks nonempty streaming deltas. Run `xsl install pi` and reload the extension to enable the new Pi timing data.
- Input and total token widgets account for cache reads and writes once, including when the host reports only the latest call.

## [0.8.2] - 2026-12-24

### Fixed

- **Codex token speed** now uses matching rollout batches from the current turn, counts overlapping tool waits once, and falls back to MCP deltas. The default window covers 30 seconds of active time. Short turns and stale speed samples no longer distort the next measurement.
- **Claude Code, Antigravity, Grok and Pi token speed** now handle timing gaps more accurately. Claude preserves measured API timing, Antigravity excludes idle gaps before user input, Grok accounts for paired tool waits and delayed usage updates, and Pi clears stale rates on unmeasurable calls. Reload the managed Pi extension after updating it with `xsl install pi`.
- **Prompt cache hit rates** now distinguish session totals from individual calls and avoid double-counting cached input. Pi uses cumulative counts for session rates, and Codex keeps the parent cache denominator when adding subagent tokens. Missing turn rates no longer inherit session rates. Positive rates below 0.5% display as `<1%` with default formatting.

## [0.8.1] - 2026-12-22

### Fixed

- **AGY Orchestrator Quota Selection**: Recognize `Orchestrator` and Gemini 4 codenames (`neon`, `carbon`, `hydrogen`, `helium`, `argon`) as the `gemini` model family (while still prioritizing `claude` / `gpt` when named), and treat `3p-*` / `third-party` quota keys as third-party pools rather than unscoped defaults. AGY now selects `gemini-5h` / `gemini-weekly` instead of `3p-5h` / `3p-weekly` when running Orchestrator, never falls back to `3p-5h` on weekly-only Gemini plans, and still routes third-party Orchestrator planners (such as Claude) to `3p-*` quotas.

## [0.8.0] - 2026-12-22

### Added

- **Pi CLI Support**: `xsl install pi` installs a managed, zero-dependency extension at `~/.pi/agent/extensions/xstatusline.ts` (or under `$PI_CODING_AGENT_DIR`) that replaces Pi's footer. 52 of the 76 widgets work on Pi, including context, session tokens, cost, prompt cache, token speed, turn timer, compactions, and the live agent state with `thinking`.
  - `--refresh-interval <1-60|off>` sets a periodic refresh, and `/xstatusline` inside Pi toggles or refreshes the footer. Status lines from other extensions are kept.
  - `pi` is available wherever a harness can be chosen: `--harness`, `preview`, `doctor`, `uninstall`, `overrides.pi`, and the TUI (preview key `5`). Extensions that xstatusline does not manage are never removed without `--force`.
- **Project Cost Widget**: `project-cost` shows the total cost of all recorded sessions in the current project, across harnesses (`scope: "all"`) or for the active one (`scope: "harness"`), with an optional session count (`showCounts`).
  - Subdirectories, git worktrees (including those of bare repositories), and jj workspaces count as one project. A repository nested inside another is its own project.
  - Costs are recorded on every harness even when the widget is not in the layout, and past Pi sessions are imported from their transcripts. A session that moves to another project, or is forked in Pi, is counted only once.
  - Totals are kept in `~/.cache/xstatusline/project-cost/`. A ledger that cannot be read is never overwritten, and a corrupt one is kept as a backup.
  - Turns to the warning color at `$25` and the danger color at `$100` by default.
- **CNY Cost Display**: `session-cost`, `project-cost`, `cost-rate`, and `spend-limit` accept `currency: "USD" | "CNY"` and `exchangeRate` (default `7.2`; `1` changes only the symbol). The rate converts between USD and CNY only. A `spend-limit` billed in another currency, such as EUR, keeps its own symbol and amount.
- **`hideWhenEmpty` for Quota Widgets**: Controls whether `rate-limit-5h`, `rate-limit-weekly`, `quota-timer`, `spend-limit`, `model-quota`, `banked-resets`, and `ai-credits` show a dimmed `--` placeholder when there is no quota data.

### Changed

- **Cost Threshold Colors**: `session-cost` and `cost-rate` now turn to the warning color at `$5` and the danger color at `$20` (per hour for `cost-rate`) by default. Set `warnAt` / `dangerAt` in the displayed currency to change this. Setting only one turns the other off, and an explicit `fg` still overrides the threshold colors.
- **Quota Placeholders**: `rate-limit-5h`, `rate-limit-weekly`, and `quota-timer` now show a dimmed `--` placeholder instead of disappearing when there is no quota data, which keeps the layout steady. Placeholders are dropped first on narrow terminals. Set `hideWhenEmpty: true` to hide them.

## [0.7.0] - 2026-12-21

### Changed

- **Codex Compaction Counter & Clock-Basis Cost Rate**: `compaction-count` now renders on Codex, fed by the MCP tracker and rollout `context_compacted` events. `cost-rate` on the `clock` basis is enriched on Codex (the `api` basis stays hidden there, since Codex does not report API duration).
- **Grok 5-Hour Rate Limit**: `rate-limit-5h` now renders on Grok from the short `grok usage` plan cycles.
- **Claude Token Speed**: `token-speed` is enriched on Claude Code (transcript-based) instead of native.

### Fixed

- **Uninstall Removes Orphaned Claude Skills Hooks**: `xsl uninstall claude` now removes `xstatusline-managed` `PreToolUse`/`UserPromptSubmit` hooks even when `statusLine` points to another tool (the foreign `statusLine` is kept unless `--force`), so hooks no longer keep running `xstatusline --hook` after uninstall.
- **Stricter xstatusline Command Detection**: Install/uninstall/doctor only treat a command as xstatusline's when it has an `xstatusline`/`xsl` command token, the package `dist/cli.js` path, or a `cli.js` script with xstatusline's `--harness`/`--hook` arguments. Foreign commands such as `my-tool --harness claude` or `~/xstatusline-fork/run.sh` are no longer removed without `--force`.
- **Bounded Cache Directory**: `$XDG_CACHE_HOME/xstatusline` is swept at most once a day. Cache entries that are expired and untouched for 7 days, stale `skills/` session files, and leftover temp files are deleted. `update-state.json`, `.lock` files, and live entries are never touched.
- **`custom-command` Cache Isolation**: The `custom-command` TTL cache honors the pipeline cache directory (`--config`/env-isolated renders and tests no longer write into the user's real cache).
- **Large `~/.claude.json` Support**: `account` email and legacy `autoCompactEnabled` are read from `.claude.json` files up to 64 MiB (previously silently skipped above 2 MiB). Fields from large files are cached by path, inode, size, and mtime.
- **No Hang on FIFO/Oversized Config**: `settings.json` and imported files are opened non-blocking and size-bounded, so a FIFO or a multi-MiB file can no longer hang or stall the render.
- **Prototype-Key Lookups**: `--harness`/`--color-level` values like `constructor`, colors like `fg: "constructor"` (which emitted a garbled SGR sequence) or `widgets.constructor` (which crashed the render), and payload `effort` values no longer resolve to `Object.prototype` members.
- **Race-Safe Stale Lock Reclaim**: Reclaiming a stale cross-process lock renames it aside and restores it if a racing process had already replaced it, so two processes can no longer both acquire the same lock.
- **Bounded TTY Width Probe**: The synchronous ancestor `ps`/`stty` terminal-width walk is capped at a 400 ms total budget (previously up to ~2.5 s worst case).

### Performance

- **~20% Faster Hot-Path Render**: The `claude-status` enricher and the auto-updater (and with them `http`/`https`/`net`/`tls`) are now loaded only when their widget or `update.mode: "auto"` is active. Node's on-disk compile cache is enabled when available (Node ≥ 22.1). Measured `render` latency dropped from ~169 ms to ~135 ms.

## [0.6.1] - 2026-12-21

### Fixed

- **Codex Rate-Limit Model Matching Edge Cases**: A model id namespaced inside a limit id (`codex_gpt-5.4-mini`) matches the active model again, and dotted versions are no longer treated as matches (`gpt-5` no longer matches `GPT-5.4`), so 5h/weekly quotas come from the right rate-limit entry.

## [0.6.0] - 2026-12-21

### Changed

- **`rate-limit-5h` Hidden on Weekly-Only Subscriptions**: Reverted the v0.4.0 dimmed `0%` reset baseline. When a harness reports no 5h bucket (for example weekly-only plans on Claude, Codex, or AGY), `rate-limit-5h` is now omitted instead of rendering a synthetic `5h 0%`. A live `0%` 5h bucket still renders, and `hideWhenZero` still hides it.

### Fixed

- **Weekly-Only Quotas Without Cross-Entry Bleed (Claude, Codex & AGY)**: Omitted or `null` quota windows, and Claude/Codex windows marked `disabled: true` or `enabled: false`, no longer surface as `fiveHour`/`weekly`. Codex now takes both headline windows from a single best-matching populated `rate_limits` entry (active model > default `codex` > first populated entry), so an unrelated model's 5h window never backfills a weekly-only default bucket, and an entry without any windows never clears a populated one. Model matching no longer matches longer sibling limit names (`gpt-5.3-codex` no longer matches `GPT-5.3-Codex-Spark`). AGY rolling 5h/weekly windows are restricted to the active model family (plus unscoped buckets), and unclassified buckets no longer stand in for 5h when a weekly bucket exists. AGY credit pools from other model families remain available as a fallback.
- **Startup Cache Evicts Stale Sibling Quotas**: When a live payload reports only one rolling window, the startup cache drops the cached sibling window for that scope instead of re-hydrating it onto the live snapshot. Turn-0 hydration with no live quotas is unchanged.

## [0.5.2] - 2026-12-18

### Fixed

- **Full-Session Transcript Turn & Compaction Tracking (Claude Code, AGY & Codex)**: Upgraded the incremental full-session transcript scan cache to v5 so `turn-count` and `compaction-count` track turns and compactions accurately beyond the 128 KiB tail window, raised the default scan cap to 256 MiB with delta-bounded incremental resume, and added a strict RFC 8259 fast-path byte scanner for large transcript lines.
- **AGY `CHECKPOINT` & Claude `advisorModel` Accuracy**: Recognized AGY `CHECKPOINT` records as explicit compactions while keeping summarizer usage in cumulative session totals without overwriting post-compaction context or double-counting; extracted Claude `advisorModel` multi-iteration step context from `usage.iterations` and excluded `microcompact_boundary` events from full compaction counts.
- **Grok & Codex Compaction Detection**: Added disk-backed compaction detection for Grok (`grok-compactions`, `grok-session-tally`, and legacy `compaction_checkpoints`) plus heuristic drop fallback, and rollout `context_compacted` scanning plus MCP session tracking for Codex, aligning the `GLITCH_MAX_TOKENS = 2_000` drop cap across all enrichers so 1M-context compactions are not missed.
- **`turn-count` Widget Edge Cases**: Added `compactionDetails` fallback when `compactionCount` is unset, kept `0t · Nc` visible under `hideWhenZero` when compactions are present, and rendered compact `Nt·Mc` under `rawValue`/`minimalistMode` so compactions are never silently dropped.

## [0.5.1] - 2026-12-18

### Fixed

- **Grok Turn Count Without Transcript**: Added `enrichGrokTurnCount` so the `turn-count` widget counts Grok CLI sessions accurately even when Grok's stdin payload omits `transcript_path`. Combines `$GROK_HOME/sessions/<cwd>/prompt_history.jsonl` (filtering by `session_id` and skipping bash/slash commands) with stateful per-session `turn.started_at_ms` / `prompt_id` cache tracking that avoids double-counting on `refresh_interval` replays.
- **Git & JJ Post-Lock Cache TOCTOU Race**: Re-evaluate the disk cache immediately after acquiring the cross-process `proc-lock` across `git` (`oneshot`, `blocking`, `daemon`, and background refresh) and `jj` probe paths so a peer process's newly written cache or backoff entry is reused instead of spawning a redundant subprocess.

## [0.5.0] - 2026-12-18

### Added

- **Adaptive Single-Flight Git Refresh & Bounded Process-Group Subprocess Primitives**:
  - Added shared bounded process-group execution (`src/utils/bounded-spawn.ts`) and cross-process single-flight locks (`src/utils/proc-lock.ts`) using `flag: "wx"` + ownership tokens, active lease & `childPids` tracking (with Linux `/proc/<pid>/cmdline` verification), and orphan PID retention so hung or D-state `git`/`jj` processes cannot trigger stampedes or hang the Node event loop.
  - Added a 300ms foreground soft budget for one-shot `render` invocations: fast repos still return live data in-process with zero extra startup overhead, while slow repos SIGKILL the timed-out process group, record `slowRepo: true` with exponential backoff, flush `.git/HEAD`/stale fallback output, and exit cleanly. Subsequent cache misses on `slowRepo: true` return immediately and spawn a single lock-protected detached hidden worker (`__git-refresh`, 3000ms budget).
- **On-Demand Git Capability Probing & `untrackedFiles` Control**:
  - Replaced coarse VCS detection with per-widget `GitProbeRequirements` (`head`, `status`, `diffStat`, `remotes`, `untracked`) and persisted `probedCapabilities` in disk cache so narrower harnesses never poison broader ones.
  - Zero-subprocess fast path for `git-branch` (non-clickable), `git-sha`, `git-worktree`, `git-root-dir`, and `vcs-revision`, plus direct `.git/config` remote parsing (with fallback to `git remote get-url` for includes/aliases).
  - Added `untrackedFiles?: "auto" | "normal" | "no"` option on `git-changes` (schema + `WidgetConfigModal`). Under `"auto"`, repos marked `slowRepo: true` skip full untracked scans directly to `--untracked-files=no --ignore-submodules=dirty` and self-heal via a single-flight `--untracked-files=normal` probe after consecutive fast successes and a 10-minute cooldown.
- **`XSTATUSLINE_GIT_MODE` Escape Hatch & Accurate Degraded UI**:
  - Added `XSTATUSLINE_GIT_MODE=auto|head-only|off` (`head-only` forces zero-subprocess `.git/HEAD` + `commondir` reads; `off` skips Git probing completely).
  - Tagged unprobed/cold-timed-out status with `vcs.statusUnavailable: true` so `git-changes` renders `null` instead of falsely displaying a clean `✓` even when `showClean: true`.
- **Flagship Bilingual Website & Live Playground**: Added the interactive bilingual landing page, live multi-harness playground, preset showcase, and GitHub Pages deployment workflow (`site/`).

### Fixed

- **Git & JJ Timeout Storms & 2s Degraded-Cache Thrashing**: Replaced `promisify(execFile)` (`SIGTERM`-only) in both `git.ts` and `jj.ts` with detached process-group `SIGKILL` + pipe destruction + `.unref()`, removed the 2s degraded TTL cap, and persisted exponential backoff (`15s → 30s → 60s → 120s → 300s`) across both finite TTLs (`max(ttl, backoff)`) and `gitTtlSeconds: 0` (mtime-only), with early backoff break on `.git/HEAD`/`.git/index`/`.jj` mtime changes and clean reset after full success. Codex MCP now shares the same cross-process lock and backoff cache with one-shot harnesses.
- **TUI Input Lock Synchronization**: Synchronized input lock transitions in the interactive TUI and fixed GitHub Pages workflow permissions.

## [0.4.0] - 2026-12-09

### Added

- **Dimmed `rate-limit-5h` Reset Baseline on Weekly-Only Quotas**: When a 5h-compatible harness reports only an active weekly bucket (for example a new Claude session opened after the previous 5h window expired), `rate-limit-5h` now renders a muted, dimmed `0%` baseline (label derived from the weekly label, pace/forecast/ETA suppressed) instead of disappearing. A new `hideWhenZero` option (also in `WidgetConfigModal`) hides the widget at 0% or on this fallback.

### Fixed

- **Claude `tokens-input` showing only a few hundred tokens for long sessions**: The Claude Code 2.1.x full-session input sum counted only Anthropic's non-cached `input_tokens` (about 1–10 per cached API call), so `in 100 · out 77k · tot 4.74M` didn't add up. `tokens-input` now reports cache-inclusive session input (non-cached + cache read + cache write), matching Claude Code's own cache-inclusive `total_input_tokens`, so `in + out = tot`. The main-session `tokens-total` value itself is unchanged.
- **Claude session token totals missing subagent usage**: Claude Code 2.x writes each subagent (Explore, general-purpose, web-fetch, …) to `<session-id>/subagents/agent-*.jsonl` instead of the main transcript, so their tokens were never counted. `tokens-input` / `tokens-output` / `tokens-total` now add every subagent transcript's deduped usage via the same incrementally cached full-session scan (per-file `maxSessionScanBytes` cap, up to 512 files). Main-session cache volumes (`tokens-cached`, `cache-io`, `cache-rate`) and `token-speed` remain main-transcript only. The session-scan cache schema moves to v4, so existing caches are rebuilt once.
- **AGY token totals showing the live context as session input**: AGY 1.5.x reports `context_window.total_input_tokens` as the current context size (it equals `used_percentage × context_window_size` on every refresh) and `total_output_tokens` as main-conversation output only. The adapter now tags such payloads as context-scoped, so `tokens-input` / `tokens-output` / `tokens-total` use cache-inclusive full-session transcript sums plus every child conversation listed under `brain/<id>/.system_generated/subagents/` (recursively, killed children included), and `context-length` uses AGY's own context size so it agrees with the native percentage.
- **Codex token totals missing child threads**: Guardian approval reviews and multi-agent workers run as separate rollouts linked by `session_meta.parent_thread_id`, and `thread.usage.total` covers only the parent. When token widgets are shown, descendant threads' own usage (forked children's inherited history excluded via `subagent_history_start_ordinal`) is added to `tokens-input` / `tokens-output` / `tokens-total`, with rollout parent links and per-child usage cached incrementally. Cache volumes stay the parent's own.
- Grok needs no change: its session ledger (`session_input_tokens`) is already cache-inclusive and records subagent turns.

## [0.3.2] - 2026-12-07

### Added

- **Complete TUI Widget Configuration Coverage**: Exposed all remaining widget-specific options across 15 widgets (`cache-rate`, `cache-timer`, `rate-limit-5h`, `rate-limit-weekly`, `spend-limit`, `model-quota`, `quota-timer`, `ai-credits`, `session-name`, `session-id`, `agent-state` CSV `hideStates`, `vim-mode`, `pr-status`, `free-memory`, `custom-command` `cacheTtlSec`/`passStdin`, and `tokens-total` `showIcon`) plus universal `WidgetConfig` options (`numberFormat.style`/`decimals`, `maxLength`, `priority`, `excludeFromAutoAlign`) in `WidgetConfigModal`, with summary badges in `ItemsEditor` and a programmatic 75-widget completeness test.
- **Auto-Named Session Title Enrichment (Claude Code & AGY)**: Enriched `session-name` from Claude Code transcript `custom-title`/`ai-title`/`agent-name`/`summary` entries and `~/.claude/sessions/*.json` registry files, as well as AGY `annotations/<id>.pbtxt` files (with path-safety and UTF-8 octal escape decoding).
- **Aligned Live Refresh Cadence & Host Parameters UX**: Auto-configured 5s live refresh intervals in `install claude` and `install grok` (upgrading Grok's legacy 300s default when time or Grok usage widgets are active), aligned Claude & Grok Refresh Interval presets (`1s`/`2s`/`5s`/`10s`/`30s`/`60s`), added read-only Host Parameters views for AGY (`event-driven`) and Codex (`~1s (MCP live)` / `native built-in`), and linked `HarnessOverridesMenu` directly to Host Parameters via `P`.
- **Multi-Line Codex UI Tree Layout**: Supported multi-line `col` layouts, per-line width fitting, and preview alignment in Codex MCP UI Tree rendering.

### Changed

- **Widget Defaults & Color Alignment**:
  - `tokens-total` now displays a default `tot` prefix (`tot 60.8k`, aligned with `tokens-input` `in` and `tokens-output` `out`) with an opt-in `showIcon` option (`false` by default).
  - `session-name` and `session-id` now share the `widgets.session` default foreground when populated (both in rendering and `ColorMenu`), and render muted/dim placeholders (`session-name` / `session-id`) when empty unless `hideWhenEmpty: true` is set.
  - `version` now defaults to the active harness badge accent color (matching `harness` non-badge styles across Claude, AGY, Grok, Codex, and `ColorMenu`).

### Fixed

- **Live Clock, Quota & Enricher Refresh Reliability**: Fixed `readCache` TTL arguments for AGY and Grok session clocks, shortened Grok usage cache TTL (`300s → 60s`) with immediate post-`cycle_end` invalidation and atomic `.usage-fetch.lock` deduplication, bounded stale `(HOT)` active turns, added 60s error backoff to `claude-status`, guarded AGY epoch-0 `reset_time` values, and prevented idle sessions from downgrading fresher same-window `startup-cache` quota percentages.
- **Git, JJ & PR/CI Caching Hardening**: Added `FETCH_HEAD` and upstream ref mtime fingerprints to Git caching, added `.jj/repo/op_heads/heads` & checkout mtime fingerprints to JJ caching, preserved stale positive PR/JJ caches across transient failures with short retry backoffs, invalidated PR caches on HEAD SHA changes, shortened pending CI TTL to 15s, and aligned `TerminalOptionsMenu` Git TTL default display (`2s (default)`).
- **Codex MCP Slow-Render Recovery & Custom-Command Cache TTL**: Committed late post-timeout renders (700–999ms) to `lastGoodTree`/`lastGoodReadText`, recorded speed/session trackers before overlapping-poll early returns, preferred live `stty`/`tmux` terminal width over inherited `COLUMNS`, and wired global `cache.customCommandTtlSeconds` as default TTL for `custom-command`.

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
