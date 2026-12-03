# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch:

| Version | Supported |
| :--- | :--- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately via GitHub Security Advisories:

- https://github.com/wanghao9610/xstatusline/security/advisories/new

Please include:

- A clear description of the vulnerability and its potential impact
- Steps to reproduce (or a minimal proof-of-concept payload/config)
- The `xstatusline` version, Node.js version, and OS/terminal environment

We will acknowledge receipt and work with you on a fix and coordinated disclosure.

## Security & Trust Model

`xstatusline` runs locally inside your terminal coding agent CLI hooks and follows these strict safety, privacy, and least-privilege boundaries:

### 1. User-Level `custom-command` & Safe Config Import

- **`custom-command` widgets are global-config only**: Shell commands configured in `custom-command` widgets are read exclusively from your user-level configuration (`$XSTATUSLINE_CONFIG`, `$XDG_CONFIG_HOME/xstatusline/settings.json`, or `~/.config/xstatusline/settings.json`). `xstatusline` never loads or executes project-local repository configuration files.
- **No accidental shell execution during previews/diagnostics**: `custom-command` widgets are suppressed during TUI live preview, `xsl doctor`, and `xsl preview` unless `--allow-custom-commands` is explicitly passed to `xsl preview`.
- **Import security review**: `xsl import` and the TUI importer scan both global `lines` and all per-harness `overrides.*.lines` for `custom-command` widgets. The CLI refuses to write imported commands unless `--allow-commands` or `--strip-commands` is explicitly passed, and the TUI opens an interactive security review modal before loading them into your draft. Untrusted JSON/share-code payloads are size-bounded, decompression-bounded, and stripped of prototype-polluting keys (`__proto__`, `constructor`, `prototype`).

### 2. Corrupt `settings.json` Preservation

- **Never silently overwritten on disk**: If your `settings.json` cannot be read, contains malformed JSON, or fails Zod schema validation, `loadConfigSafe()` falls back to built-in defaults **in memory only** and leaves the corrupt file completely untouched on disk.
- **Explicit diagnostics & confirmation**: Non-interactive renders prepend a `[! config error]` warning badge, `xsl doctor --json` reports `config.hasError: true` with the exact error details, and the interactive TUI displays a recovery warning requiring explicit user confirmation before `Ctrl+S` overwrites the corrupt file (creating a timestamped `.bak` backup first).

### 3. Safe Host Config Editing & Managed Claude `--hook` (`skills`)

- **Atomic host updates & backups**: `install`, `uninstall`, and host parameter updates preview exact diffs via `--dry-run`, write atomically (`flag: 'wx'` temp file + rename, `0o600` default mode on new files while preserving dotfile symlinks and existing file permissions), create timestamped `.bak` backups with `COPYFILE_EXCL`, validate TOML with `smol-toml` before writing, and refuse to remove non-`xstatusline` statusline commands unless `--force` is passed.
- **Controlled Claude `--hook` integration (`skills`)**:
  - Hook registration is opt-in (via `xsl install claude --sync-hooks` or TUI Install Center) and writes entries **only** when the `skills` widget is configured and Claude Code's `statusLine.command` is managed by `xstatusline`/`xsl`.
  - Managed entries are explicitly tagged with `_tag: "xstatusline-managed"` (`PreToolUse` with matcher `"Skill"` and `UserPromptSubmit`). Both hook sync and `uninstall` only modify or strip managed entries and **never clobber or delete third-party user hooks**.
  - The hook receiver (`xsl --hook`, `xsl hook`, and silent piped stdin hook dispatch) reads bounded stdin JSON (`<= 1 MiB`), strictly validates `session_id` (rejecting empty/whitespace strings, `/`, `\`, `..` parent-directory traversal, and ASCII control characters `0x00–0x1f`/`0x7f`), hashes the validated session ID with SHA-256 to `$XDG_CACHE_HOME/xstatusline/skills/<hash>.json` (`0o700` dir / `0o600` atomic write, refusing symlinks), emits **zero stdout bytes**, and always exits `0`.

### 4. Opt-In Network Enrichers & Shared Proxy Layer

All extended network enrichers are **lazy-loaded** (zero network requests and zero credential reads when their widgets are not configured) and are strictly gated by `XSTATUSLINE_NO_NETWORK=1` (also `true`/`yes`) and `--no-enrich`. All HTTP fetches share `src/enrichers/http-proxy.ts`, enforcing strict timeouts, a 1 MiB response-body cap, redirect blocking, and standard proxy resolution (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, SOCKS5/SOCKS5H, plus macOS `scutil --proxy`).

- **Claude OAuth Usage API (`extra-usage`, API-level `model-quota`, idle refresh)**:
  - Activated on Claude Code **only** when `extra-usage`, `model-quota`, `quota-timer` (`window: "fable"`), or an idle (`> 3 min` transcript inactivity) refresh of `rate-limit-5h`/`rate-limit-weekly` is active.
  - Credential lookup: on macOS, queries Keychain (`security find-generic-password`, 5s timeout, honoring `CLAUDE_SECURESTORAGE_CONFIG_DIR` ahead of `CLAUDE_CONFIG_DIR`) and falls back to `<claudeConfigDir>/.credentials.json`; on Linux/Windows, reads `<claudeConfigDir>/.credentials.json` directly (refusing symlinks and oversized files).
  - Queries `https://api.anthropic.com/api/oauth/usage` (5s timeout) via the shared proxy transport and honors HTTP `Retry-After` headers and error backoff locks.
  - Persists telemetry in per-profile hashed files under `$XDG_CACHE_HOME/xstatusline/claude-usage/` (`usage-<profileHash>.json`, `backoff-<profileHash>.json`, `daily.json`, `session-usage-history-<profileHash>.json`) with `0o700` directories, `0o600` atomic writes, and symlink rejection.
  - **Zero raw OAuth tokens are ever written to cache**: only a truncated SHA-256 fingerprint of the refresh token (falling back to access token) is stored so access-token rotations reuse the cache while account switches invalidate it immediately.
- **Public Claude Service Status (`claude-status`)**:
  - Activated **only** when the `claude-status` widget is active on Claude Code.
  - Fetches public JSON from `https://status.claude.com/api/v2/summary.json` and `https://status.claude.com/api/v2/incidents.json` via the shared proxy transport with **no credentials or user identifiers**.
  - Cached for 5 minutes in `$XDG_CACHE_HOME/xstatusline/claude-status.json` (`0o600` atomic write) with 1-hour stale fallback; gracefully degrades to `?` offline or under `XSTATUSLINE_NO_NETWORK=1`.
- **Grok CLI Quota Enrichment**:
  - Activated on Grok CLI when quota/spend/account widgets (`rate-limit-5h`, `rate-limit-weekly`, `spend-limit`, `quota-timer`, `account`) are active.
  - Runs `grok usage --json` first and falls back to reading `~/.grok/auth.json` (or `$GROK_HOME/auth.json`) to query `https://cli-chat-proxy.grok.com/v1/billing?format=credits` via the shared proxy transport (cached in `~/.grok/.usage-cache.json`, 300s TTL). Set `XSTATUSLINE_NO_NETWORK=1` or pass `--no-enrich` to disable completely.
- **Opt-In `pr-status` & `git-ci-status` Review Lookups**:
  - Neither widget is in the default layout. When configured, `xstatusline` reads `~/.ssh/config` to canonicalize SSH host aliases and invokes `gh` (fetching `statusCheckRollup` in the same call) or `glab` (`head_pipeline` / `detailed_merge_status`) via `execFile` argument arrays — `git-ci-status` piggybacks on the cached review lookup with **zero extra subprocesses**.
  - Restricted strictly to exact `github.com` and `gitlab.com` remotes by default; enterprise/self-hosted hostnames require explicit allowlisting via `XSTATUSLINE_REVIEW_HOSTS`. Respects `XSTATUSLINE_NO_NETWORK=1` and `--no-enrich`.

### 5. Read-Only Local Enrichers, Probes & Private Storage

- **Read-only Git & Jujutsu (`jj`)**: Local Git and Jujutsu enrichers invoke `git` / `jj` using argument arrays (`execFile`, zero shell interpolation) with strict timeouts and caching. Jujutsu commands are always executed with `--ignore-working-copy --no-pager --color never` so statusline renders never snapshot or mutate a JJ working copy.
- **Bounded read-only local Claude settings & transcripts**: When Claude settings-backed widgets (`sandbox`, `voice-status`, `remote-control`, `account`, `context-usable`) are active on Claude Code, `xstatusline` performs bounded (`<= 2 MiB`) read-only JSON reads of layered settings (`project/.claude/settings.local.json`, `project/.claude/settings.json`, `$CLAUDE_CONFIG_DIR/settings.local.json`, `$CLAUDE_CONFIG_DIR/settings.json`) and local `.claude.json` (`oauthAccount.emailAddress`) with zero network calls and no shell execution. Transcript enrichment reads harness-reported local JSONL files only.
- **Codex MCP local probes**: The Codex MCP server may run local `ps`, `lsof` (or read `/proc/<pid>/cwd`), `stty`, and `tmux` probes to resolve workspace and terminal width; pass `--no-enrich` to skip them.
- **Private local caches & captures**: Runtime caches live under `$XDG_CACHE_HOME/xstatusline` or `~/.cache/xstatusline` (`0o700` directories, `0o600` atomic files with symlink checks), and `xsl capture` writes `0o600` owner-only snapshots (use `--redact` to scrub emails, home paths, and credential tokens).

### 6. Manual & Automatic Updates (`xsl update`)

- **Default notify-only policy**: `update.mode` defaults to `"notify"` (periodic metadata check every 24h in TUI / MCP startup; zero binary mutation without user action). Automatic background self-upgrade (`update.mode: "auto"`) is strictly opt-in and only applies to supported global package manager installs (`npm`, `pnpm`, `yarn`, `bun`), never silently mutating developer Git checkouts or ephemeral `npx` caches.
- **Zero shell interpolation & strict version validation**: Target versions are validated against a strict SemVer 2.0 allowlist before constructing package specs, custom registry URLs must use `https://` (or loopback `http://`), and all package manager / Git commands execute via `execFile` argument arrays with `shell: false`. Git checkout updates refuse to run if `git status --porcelain` detects uncommitted changes.
- **Locking, caching, & network gating**: Update metadata (`update-state.json`) and concurrency locks (`update-lock.json`, `O_CREAT | O_EXCL` with stale PID detection) live in the user-private cache directory (`0o700` dir / `0o600` files). Automatic checks strictly honor `XSTATUSLINE_NO_NETWORK=1`, `XSTATUSLINE_NO_UPDATE_CHECK=1`, and `CI=1`, and never run synchronously on the `xsl render` hot path.
