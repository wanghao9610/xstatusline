# Contributing to xstatusline

Thank you for your interest in contributing to [`xstatusline`](https://github.com/wanghao9610/xstatusline)!

## Prerequisites

- **Node.js `>= 20`**
- **`pnpm`** (pinned via `packageManager` in `package.json`; enable via `corepack enable`)

## Local Development Setup

```bash
git clone https://github.com/wanghao9610/xstatusline.git
cd xstatusline
pnpm install
pnpm build
node dist/cli.js --help
```

## Checks Before Opening a Pull Request

Run the full validation suite locally before pushing:

```bash
pnpm typecheck     # TypeScript strict type checking (tsc --noEmit)
pnpm lint          # ESLint
pnpm format:check  # Prettier formatting check (run `pnpm format` to fix)
pnpm build         # Bundle dist/ via tsup
pnpm test          # Runs pretest build + full Vitest suite
```

## Architecture Guidelines

- **Keep the hot path lightweight**: `src/cli.ts` and the non-interactive render pipeline (`render`, `capture`, `preview`, `mcp`) must stay free of static `react`, `ink`, and `smol-toml` imports. The interactive TUI under `src/tui/` is loaded dynamically only for TTY sessions. (`tests/cli-e2e.test.ts` enforces zero static `react`/`ink` imports in `dist/cli.js`.)
- **Keep `src/tui/` free of literal `U+FE0F`**: Variation selectors break terminal width alignment across platforms (`tests/tui/layout-alignment.test.tsx` enforces this).
- **Avoid shell interpolation**: Spawn external tools (`git`, `gh`, `glab`, `tmux`, etc.) with `execFile` and argument arrays, never string-interpolated shell commands.
- **Preserve user configs safely**: Any config writer should use `createBackupFile` + `writeFileAtomic` (`src/installers/json-editor.ts`) or `updateTomlFile` (`src/installers/toml-editor.ts`).

## Adding a Harness Adapter or Widget

- **New Harness Adapter**: Follow the 4-step guide in [`README.md`](./README.md#contributing-a-new-harnessadapter) — implement `HarnessAdapter` in `src/adapters/<harness>.ts`, register it in `src/core/types.ts`, `src/adapters/registry.ts`, `src/core/detect.ts`, `src/adapters/fixtures.ts`, and `src/config/schema.ts`, add installer support in `src/installers/manager.ts`, and add adapter + installer tests.
- **New Widget**: Implement a `WidgetDefinition` under `src/widgets/`, register it in `src/widgets/registry.ts`, declare accurate per-harness `compat` metadata, and add unit tests in `tests/widgets.test.ts`.

## Pull Request Guidelines

- Keep pull requests focused on a single feature, fix, or improvement.
- Include unit or TUI tests covering new behavior and edge cases.
- Update both [`README.md`](./README.md) and [`README.zh-CN.md`](./README.zh-CN.md) when changing CLI commands, flags, widgets, TUI keybindings, or configuration options.
- Report security issues privately instead of opening a public PR or issue — see [`SECURITY.md`](./SECURITY.md).
