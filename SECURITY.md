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

`xstatusline` runs locally inside your terminal coding agent CLI hooks and follows these safety boundaries:

- **`custom-command` widgets are global-config only**: Shell commands configured in `custom-command` widgets are read exclusively from your user-level configuration (`$XSTATUSLINE_CONFIG`, `$XDG_CONFIG_HOME/xstatusline/settings.json`, or `~/.config/xstatusline/settings.json`). `xstatusline` never loads or executes project-local repository configuration files.
- **No accidental shell execution during previews/diagnostics**: `custom-command` widgets are suppressed during TUI live preview, `xsl doctor`, and `xsl preview` unless `--allow-custom-commands` is explicitly passed to `xsl preview`.
- **Safe host config editing**: `install` and `uninstall` preview exact diffs via `--dry-run`, write atomically (`flag: 'wx'` temp file + rename, `0o600` default mode on new files, preserving dotfile symlinks and existing file permissions), create timestamped `.bak` backups with `COPYFILE_EXCL`, validate TOML with `smol-toml` before writing, and refuse to remove non-`xstatusline` hooks unless `--force` is passed.
- **Controlled external commands & network calls**:
  - Local Git and transcript enrichers use argument arrays (`execFile`, no shell interpolation) and can be disabled with `--no-enrich`.
  - On Grok CLI, quota enrichment tries `grok usage --json` first and falls back to reading `~/.grok/auth.json` (or `$GROK_HOME/auth.json`) to query `https://cli-chat-proxy.grok.com/v1/billing?format=credits` when quota widgets (including the default `rate-limit-5h`) are active. Set `XSTATUSLINE_NO_NETWORK=1` or pass `--no-enrich` to disable network/CLI quota refreshes.
  - The opt-in `pr-status` widget reads `~/.ssh/config` to canonicalize SSH aliases and invokes `gh`/`glab` only for exact `github.com` and `gitlab.com` remotes by default. Self-hosted/enterprise hosts require explicit opt-in via `XSTATUSLINE_REVIEW_HOSTS`.
  - The Codex MCP server may run local `ps`, `lsof` (or read `/proc/<pid>/cwd`), `stty`, and `tmux` probes to resolve workspace/terminal width; pass `--no-enrich` to skip them.
- **Private local caches & captures**: Runtime caches live under `$XDG_CACHE_HOME/xstatusline` or `~/.cache/xstatusline` (`0o700`), and `xsl capture` writes `0o600` owner-only snapshots (use `--redact` to scrub emails, home paths, and credential tokens).
