import { useCallback, useEffect, useMemo, useState, type CSSProperties, type JSX } from 'react';
import bannerDark from '../../../assets/banner-dark.svg';
import bannerLight from '../../../assets/banner-light.svg';
import { pickLocale, type Locale } from '../data/i18n';
import { CURATED_PRESETS, GITHUB_SHOWCASE_URL } from '../data/presets';
import {
  evaluateAllHarnessesPreview,
  evaluateHarnessPreview,
  POWERLINE_GLYPHS,
  POWERLINE_STYLES,
  PRIMARY_HARNESS_IDS,
  STATUSLINE_GRADIENT_PRESET_NAMES,
  STATUSLINE_GRADIENT_PRESETS,
  THEME_IDS,
  THEMES,
  type EvaluatedPreview,
  type IconStyle,
  type PowerlineStyle,
  type PrimaryHarnessId,
  type StatuslineConfig,
  type StatuslineGradientPresetName,
  type ThemeId,
  type WidthPreset,
} from '../engine/preview-engine';
import { encodeShareCodeBrowser, formatSettingsJson } from '../engine/share-code';
import type { UiTheme } from './Navbar';
import { StatuslineView } from './StatuslineView';

interface HeroPlaygroundProps {
  locale: Locale;
  uiTheme: UiTheme;
  activeThemeId: ThemeId;
  onSelectTheme: (themeId: ThemeId) => void;
  activeIconStyle: IconStyle;
  onSelectIconStyle: (style: IconStyle) => void;
}

type ScopeMode = 'global' | 'override';
type GradientTarget = 'whole-line' | 'per-widget';

const WIDTH_CYCLE: readonly WidthPreset[] = ['auto', 120, 80, 60];
const ICON_STYLE_CHOICES: readonly IconStyle[] = ['emoji+nerd', 'emoji', 'text', 'none'];
const PER_WIDGET_GRADIENT_TYPES = new Set(['model', 'git-branch', 'cwd', 'rate-limit-5h']);

const HARNESS_META: Record<
  PrimaryHarnessId,
  {
    symbol: string;
    label: string;
    shortLabel: string;
    keyNum: string;
    accentVar: string;
    promptContextEn: string[];
    promptContextZh: string[];
  }
> = {
  claude: {
    symbol: '✻',
    label: 'Claude Code',
    shortLabel: 'Claude',
    keyNum: '1',
    accentVar: 'var(--harness-claude)',
    promptContextEn: [
      '● Edit(src/render/gradient.ts) · calibrated 15 OKLab presets across 5 harnesses',
      '  ✓ 248 unit tests passed in 1.14s · hot-path budget 18.4ms (<50ms)',
    ],
    promptContextZh: [
      '● Edit(src/render/gradient.ts) · 已在 5 个 CLI 间校准 15 套 OKLab 渐变预设',
      '  ✓ 248 项单元测试通过 (1.14s) · 热路径渲染耗时 18.4ms (<50ms)',
    ],
  },
  agy: {
    symbol: '✦',
    label: 'Antigravity',
    shortLabel: 'AGY',
    keyNum: '2',
    accentVar: 'var(--harness-agy)',
    promptContextEn: [
      '✦ Swarm(qa-bot, ui-bot) · 3 artifacts synced · stack_with_default enabled',
      '  ✓ Verified Mercurial & Git workspace hooks without altering default footer',
    ],
    promptContextZh: [
      '✦ Swarm(qa-bot, ui-bot) · 已同步 3 项产物 · 已启用 stack_with_default',
      '  ✓ 已验证 Mercurial 与 Git 仓库状态，完整保留默认底部栏',
    ],
  },
  grok: {
    symbol: '⊘',
    label: 'Grok CLI',
    shortLabel: 'Grok',
    keyNum: '3',
    accentVar: 'var(--harness-grok)',
    promptContextEn: [
      '⊘ Config(~/.grok/config.toml) · smol-toml comment-preserving patch applied',
      '  ✓ grok usage --json hydrated (zero auth.json reads) · 312 / 1024 ANSI chars',
    ],
    promptContextZh: [
      '⊘ Config(~/.grok/config.toml) · 已通过 smol-toml 无损保留注释写入配置',
      '  ✓ 已接入官方 grok usage --json (零 auth.json 读取) · 312 / 1024 ANSI 字符',
    ],
  },
  codex: {
    symbol: '❖',
    label: 'Codex CLI',
    shortLabel: 'Codex',
    keyNum: '4',
    accentVar: 'var(--harness-codex)',
    promptContextEn: [
      '❖ MCP(xstatusline mcp --harness codex) · JSON-RPC 2.0 UiTree (34 / 256 nodes)',
      '  ✓ Live settings.json hot-reload active · single-line override applied',
    ],
    promptContextZh: [
      '❖ MCP(xstatusline mcp --harness codex) · JSON-RPC 2.0 UI Tree (34 / 256 节点)',
      '  ✓ 已开启 settings.json 热重载 · 自动应用单行无 Powerline 覆盖配置',
    ],
  },
  pi: {
    symbol: 'π',
    label: 'Pi CLI',
    shortLabel: 'Pi',
    keyNum: '5',
    accentVar: 'var(--harness-pi)',
    promptContextEn: [
      'π Extension(~/.pi/agent/extensions/xstatusline.ts) · ctx.ui.setFooter() live bridge',
      '  ✓ Async non-blocking render · preserves extension statuses · /xstatusline toggle',
    ],
    promptContextZh: [
      'π 扩展(~/.pi/agent/extensions/xstatusline.ts) · ctx.ui.setFooter() 实时桥接',
      '  ✓ 异步非阻塞渲染 · 保留其他扩展状态栏 · 支持 /xstatusline 快捷切换',
    ],
  },
};

const INSTALL_CMD = 'npm install -g xstatusline && xsl';

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy execCommand fallback
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function buildColumnRuler(cols: number): string {
  const chars: string[] = Array.from({ length: cols }, (_, idx) => {
    const pos = idx + 1;
    if (pos % 10 === 0) return '┼';
    if (pos % 5 === 0) return '┬';
    return '─';
  });
  for (let mark = 20; mark <= cols; mark += 20) {
    const label = String(mark);
    const start = mark - label.length;
    if (start >= 0) {
      for (let i = 0; i < label.length; i += 1) {
        chars[start + i] = label[i];
      }
    }
  }
  return chars.join('');
}

function cloneConfig(cfg: StatuslineConfig): StatuslineConfig {
  return JSON.parse(JSON.stringify(cfg)) as StatuslineConfig;
}

function extractGradientName(spec: string | undefined): StatuslineGradientPresetName | null {
  if (!spec || !spec.toLowerCase().startsWith('gradient:')) {
    return null;
  }
  const key = spec.slice('gradient:'.length).trim().toLowerCase();
  if (Object.hasOwn(STATUSLINE_GRADIENT_PRESETS, key)) {
    return key as StatuslineGradientPresetName;
  }
  return null;
}

function GitHubMarkIcon({ size = 12 }: { size?: number }): JSX.Element {
  return (
    <svg
      className="pg-gh-icon"
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function PowerlineMiniIcon({ style }: { style: PowerlineStyle | 'plain' }): JSX.Element {
  return (
    <svg
      className="pg-pl-mini-icon"
      viewBox="0 0 28 14"
      width="24"
      height="12"
      aria-hidden="true"
    >
      {style === 'arrow' && (
        <>
          <polygon points="4,1 14,1 19,7 14,13 4,13 0,7" fill="currentColor" opacity="0.88" />
          <polygon points="16,1 23,1 28,7 23,13 16,13 21,7" fill="currentColor" opacity="0.4" />
        </>
      )}
      {style === 'round' && (
        <>
          <rect x="1" y="1" width="14" height="12" rx="6" fill="currentColor" opacity="0.88" />
          <path
            d="M16,1 H22 A6,6 0 0 1 22,13 H16 A7,7 0 0 0 16,1 Z"
            fill="currentColor"
            opacity="0.4"
          />
        </>
      )}
      {style === 'slant' && (
        <>
          <polygon points="4,1 15,1 19,13 0,13" fill="currentColor" opacity="0.88" />
          <polygon points="17,1 24,1 28,13 21,13" fill="currentColor" opacity="0.4" />
        </>
      )}
      {style === 'thin' && (
        <>
          <rect x="1" y="1" width="26" height="12" rx="2" fill="currentColor" opacity="0.18" />
          <polyline
            points="11,2 16,7 11,12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
      {style === 'none' && (
        <>
          <rect x="1" y="1" width="12" height="12" rx="1" fill="currentColor" opacity="0.88" />
          <rect x="14" y="1" width="13" height="12" rx="1" fill="currentColor" opacity="0.42" />
        </>
      )}
      {style === 'plain' && (
        <>
          <rect x="1" y="5" width="9" height="4" rx="1.5" fill="currentColor" opacity="0.85" />
          <line
            x1="14"
            y1="2"
            x2="14"
            y2="12"
            stroke="currentColor"
            strokeWidth="1.4"
            opacity="0.45"
          />
          <rect x="18" y="5" width="9" height="4" rx="1.5" fill="currentColor" opacity="0.55" />
        </>
      )}
    </svg>
  );
}

export function HeroPlayground({
  locale,
  uiTheme,
  activeThemeId,
  onSelectTheme,
  activeIconStyle,
  onSelectIconStyle,
}: HeroPlaygroundProps): JSX.Element {
  const [presetId, setPresetId] = useState<string>(CURATED_PRESETS[0]?.id ?? 'tri-zone-compact');
  const [config, setConfig] = useState<StatuslineConfig>(() =>
    cloneConfig(CURATED_PRESETS[0].config),
  );
  const [activeHarness, setActiveHarness] = useState<PrimaryHarnessId>('claude');
  const [compareMode, setCompareMode] = useState<boolean>(false);
  const [widthPreset, setWidthPreset] = useState<WidthPreset>('auto');
  const [scopeMode, setScopeMode] = useState<ScopeMode>('global');
  const [gradientTarget, setGradientTarget] = useState<GradientTarget>('whole-line');
  const [singlePreview, setSinglePreview] = useState<EvaluatedPreview | null>(null);
  const [allPreviews, setAllPreviews] = useState<EvaluatedPreview[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [installCopied, setInstallCopied] = useState<boolean>(false);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2400);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Keep external theme selection (e.g. from EngineeringBento swatches) synchronized
  useEffect(() => {
    setConfig((prev) => {
      const currentTheme =
        scopeMode === 'override'
          ? (prev.overrides?.[activeHarness]?.theme ?? prev.theme)
          : prev.theme;
      if (currentTheme === activeThemeId) {
        return prev;
      }
      const next = cloneConfig(prev);
      if (scopeMode === 'override') {
        next.overrides = {
          ...next.overrides,
          [activeHarness]: {
            ...next.overrides?.[activeHarness],
            theme: activeThemeId,
          },
        };
      } else {
        next.theme = activeThemeId;
      }
      return next;
    });
  }, [activeThemeId, activeHarness, scopeMode]);

  // Keep external iconStyle synchronized if updated from outside
  useEffect(() => {
    setConfig((prev) => {
      const currentIcon =
        scopeMode === 'override'
          ? (prev.overrides?.[activeHarness]?.iconStyle ?? prev.iconStyle)
          : prev.iconStyle;
      if (currentIcon === activeIconStyle) {
        return prev;
      }
      const next = cloneConfig(prev);
      if (scopeMode === 'override') {
        next.overrides = {
          ...next.overrides,
          [activeHarness]: {
            ...next.overrides?.[activeHarness],
            iconStyle: activeIconStyle,
          },
        };
      } else {
        next.iconStyle = activeIconStyle;
      }
      return next;
    });
  }, [activeIconStyle, activeHarness, scopeMode]);

  // Evaluate live statuslines using the real xstatusline engine
  useEffect(() => {
    let cancelled = false;

    const run = async () => {
      if (compareMode) {
        const list = await evaluateAllHarnessesPreview(config, widthPreset);
        if (!cancelled) {
          setAllPreviews(list);
          const match = list.find((p) => p.harness === activeHarness) ?? list[0] ?? null;
          setSinglePreview(match);
        }
      } else {
        const evaluated = await evaluateHarnessPreview(config, activeHarness, widthPreset);
        if (!cancelled) {
          setSinglePreview(evaluated);
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [config, activeHarness, compareMode, widthPreset]);

  // Global keyboard shortcuts (`1-5` harness, `v` compare, `w` width) paused in text inputs
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (event.key >= '1' && event.key <= '5') {
        const idx = Number.parseInt(event.key, 10) - 1;
        const harness = PRIMARY_HARNESS_IDS[idx];
        if (harness) {
          event.preventDefault();
          setActiveHarness(harness);
        }
      } else if (event.key === 'v' || event.key === 'V') {
        event.preventDefault();
        setCompareMode((prev) => !prev);
      } else if (event.key === 'w' || event.key === 'W') {
        event.preventDefault();
        setWidthPreset((prev) => {
          const i = WIDTH_CYCLE.indexOf(prev);
          return WIDTH_CYCLE[(i + 1) % WIDTH_CYCLE.length];
        });
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Derive active controls for the current scope (Global vs Active Harness Override)
  const activePreset = useMemo(
    () => CURATED_PRESETS.find((p) => p.id === presetId) ?? CURATED_PRESETS[0],
    [presetId],
  );
  const activeOverride = config.overrides?.[activeHarness];
  const displayedThemeId: ThemeId =
    scopeMode === 'override' ? (activeOverride?.theme ?? config.theme) : config.theme;
  const displayedIconStyle: IconStyle =
    scopeMode === 'override' ? (activeOverride?.iconStyle ?? config.iconStyle) : config.iconStyle;
  const displayedPowerlineEnabled =
    scopeMode === 'override'
      ? (activeOverride?.powerline?.enabled ?? config.powerline.enabled)
      : config.powerline.enabled;
  const displayedPowerlineStyle: PowerlineStyle =
    scopeMode === 'override'
      ? (activeOverride?.powerline?.style ?? config.powerline.style)
      : config.powerline.style;

  const displayedGradientName = useMemo<StatuslineGradientPresetName | null>(() => {
    const scopeGlobalFg = scopeMode === 'override' ? activeOverride?.globalFg : config.globalFg;
    const fromGlobal = extractGradientName(scopeGlobalFg);
    if (fromGlobal) {
      return fromGlobal;
    }
    const sourceLines =
      scopeMode === 'override' && activeOverride?.lines ? activeOverride.lines : config.lines;
    for (const line of sourceLines) {
      for (const widget of line) {
        const g = extractGradientName(widget.fg);
        if (g) {
          return g;
        }
      }
    }
    return null;
  }, [activeOverride, config.globalFg, config.lines, scopeMode]);

  const liveShareCode = useMemo(() => {
    try {
      return encodeShareCodeBrowser(config);
    } catch {
      return '';
    }
  }, [config]);

  const handleSelectPreset = (id: string) => {
    const preset = CURATED_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    const cloned = cloneConfig(preset.config);
    setPresetId(preset.id);
    setScopeMode('global');
    setConfig(cloned);
    onSelectTheme(cloned.theme);
    onSelectIconStyle(cloned.iconStyle);
    if (extractGradientName(cloned.globalFg)) {
      setGradientTarget('whole-line');
    }
  };

  const handleToggleScope = (nextScope: ScopeMode) => {
    setScopeMode(nextScope);
    if (nextScope === 'override') {
      setConfig((prev) => {
        const next = cloneConfig(prev);
        const existing = next.overrides?.[activeHarness];
        // Apply a crisp Solar Amber per-harness override demo when entering override scope
        // if no visual override is defined yet for this harness.
        if (!existing || (!existing.globalFg && !existing.theme)) {
          next.overrides = {
            ...next.overrides,
            [activeHarness]: {
              ...existing,
              globalFg: 'gradient:solar',
              powerline:
                activeHarness === 'codex'
                  ? { enabled: false }
                  : { enabled: true, style: existing?.powerline?.style ?? 'round' },
              ...(activeHarness === 'codex' ? { maxLines: 1 } : {}),
            },
          };
        }
        return next;
      });
      setGradientTarget('whole-line');
    }
  };

  const handleClearActiveOverride = () => {
    setConfig((prev) => {
      const next = cloneConfig(prev);
      if (next.overrides) {
        if (activeHarness === 'codex') {
          next.overrides.codex = { powerline: { enabled: false }, maxLines: 1 };
        } else {
          delete next.overrides[activeHarness];
        }
      }
      return next;
    });
    setScopeMode('global');
    showToast(
      pickLocale(
        locale,
        `Cleared ${HARNESS_META[activeHarness].shortLabel} override`,
        `已清除 ${HARNESS_META[activeHarness].shortLabel} 专属覆盖`,
      ),
    );
  };

  const handleThemePick = (themeId: ThemeId) => {
    onSelectTheme(themeId);
    setConfig((prev) => {
      const next = cloneConfig(prev);
      if (scopeMode === 'override') {
        next.overrides = {
          ...next.overrides,
          [activeHarness]: {
            ...next.overrides?.[activeHarness],
            theme: themeId,
          },
        };
      } else {
        next.theme = themeId;
      }
      return next;
    });
  };

  const applyGradientChange = (
    name: StatuslineGradientPresetName | null,
    target: GradientTarget,
  ) => {
    const spec = name ? `gradient:${name}` : undefined;
    setConfig((prev) => {
      const next = cloneConfig(prev);
      const applyToLines = (lines: StatuslineConfig['lines']) =>
        lines.map((line) =>
          line.map((w) => {
            const copy = { ...w };
            if (target === 'per-widget' && spec && PER_WIDGET_GRADIENT_TYPES.has(copy.type)) {
              copy.fg = spec;
            } else if (extractGradientName(copy.fg)) {
              delete copy.fg;
            }
            return copy;
          }),
        );

      if (scopeMode === 'override') {
        const curOv = { ...(next.overrides?.[activeHarness] ?? {}) };
        if (target === 'whole-line') {
          if (spec) {
            curOv.globalFg = spec;
          } else {
            delete curOv.globalFg;
          }
          if (curOv.lines) {
            curOv.lines = applyToLines(curOv.lines);
          }
        } else {
          delete curOv.globalFg;
          const baseLines = curOv.lines ?? next.lines;
          curOv.lines = applyToLines(baseLines);
        }
        next.overrides = { ...next.overrides, [activeHarness]: curOv };
      } else {
        if (target === 'whole-line') {
          if (spec) {
            next.globalFg = spec;
          } else {
            delete next.globalFg;
          }
          next.lines = applyToLines(next.lines);
        } else {
          delete next.globalFg;
          next.lines = applyToLines(next.lines);
        }
      }
      return next;
    });
  };

  const handleGradientPick = (name: StatuslineGradientPresetName | null) => {
    applyGradientChange(name, gradientTarget);
  };

  const handleGradientTargetSwitch = (nextTarget: GradientTarget) => {
    setGradientTarget(nextTarget);
    if (displayedGradientName) {
      applyGradientChange(displayedGradientName, nextTarget);
    }
  };

  const handlePowerlinePick = (choice: PowerlineStyle | 'plain') => {
    setConfig((prev) => {
      const next = cloneConfig(prev);
      if (scopeMode === 'override') {
        const curOv = { ...(next.overrides?.[activeHarness] ?? {}) };
        if (choice === 'plain') {
          curOv.powerline = { ...curOv.powerline, enabled: false };
          curOv.minimalistMode = false;
        } else {
          const glyphs = POWERLINE_GLYPHS[choice];
          curOv.powerline = {
            ...curOv.powerline,
            enabled: true,
            style: choice,
            startCap: glyphs.startCap,
            endCap: glyphs.endCap,
          };
          curOv.minimalistMode = false;
        }
        next.overrides = { ...next.overrides, [activeHarness]: curOv };
      } else if (choice === 'plain') {
        next.powerline = { ...next.powerline, enabled: false };
        next.minimalistMode = false;
      } else {
        const glyphs = POWERLINE_GLYPHS[choice];
        next.powerline = {
          ...next.powerline,
          enabled: true,
          style: choice,
          startCap: glyphs.startCap,
          endCap: glyphs.endCap,
        };
        next.minimalistMode = false;
      }
      return next;
    });
  };

  const handleIconStylePick = (style: IconStyle) => {
    onSelectIconStyle(style);
    setConfig((prev) => {
      const next = cloneConfig(prev);
      if (scopeMode === 'override') {
        next.overrides = {
          ...next.overrides,
          [activeHarness]: {
            ...next.overrides?.[activeHarness],
            iconStyle: style,
          },
        };
      } else {
        next.iconStyle = style;
      }
      return next;
    });
  };

  const handleCopyInstall = async () => {
    const ok = await copyTextSafe(INSTALL_CMD);
    if (ok) {
      setInstallCopied(true);
      window.setTimeout(() => setInstallCopied(false), 1800);
    }
  };

  const handleCopyShareCode = async () => {
    if (!liveShareCode) return;
    const ok = await copyTextSafe(liveShareCode);
    if (ok) {
      showToast(
        pickLocale(
          locale,
          'Copied xsl1: share code — run `xsl import` to apply',
          '已复制 xsl1: 分享码 — 运行 `xsl import` 即可导入',
        ),
      );
    }
  };

  const handleCopyJson = async () => {
    const json = formatSettingsJson(config);
    const ok = await copyTextSafe(json);
    if (ok) {
      showToast(
        pickLocale(
          locale,
          'Copied settings.json (~/.config/xstatusline/settings.json)',
          '已复制 settings.json (~/.config/xstatusline/settings.json)',
        ),
      );
    }
  };

  const handleReset = () => {
    const preset = CURATED_PRESETS.find((p) => p.id === presetId) ?? CURATED_PRESETS[0];
    const cloned = cloneConfig(preset.config);
    setConfig(cloned);
    setScopeMode('global');
    setWidthPreset('auto');
    onSelectTheme(cloned.theme);
    onSelectIconStyle(cloned.iconStyle);
    showToast(pickLocale(locale, 'Reset to preset defaults', '已重置为当前预设默认值'));
  };

  const currentThemePalette = singlePreview?.theme ?? THEMES[activeThemeId] ?? THEMES['catppuccin-mocha'];
  const activeHarnessMeta = HARNESS_META[activeHarness];
  const activeOverrideKeys = activeOverride ? Object.keys(activeOverride) : [];

  return (
    <section id="top" className="hero-section">
      <div className="container">
        {/* ================= HERO HEADER ================= */}
        <div className="hero-intro">
          <div className="hero-wordmark-wrap">
            <img
              src={uiTheme === 'light' ? bannerLight : bannerDark}
              alt="xstatusline"
              className="hero-wordmark"
              width={620}
              height={84}
            />
          </div>

          <h1 className="hero-headline">
            {pickLocale(
              locale,
              'One precision statusline engine for every AI coding CLI.',
              '一套精密状态栏引擎，统一驱动所有 AI 编程 CLI。',
            )}
          </h1>

          <p className="hero-subhead">
            {pickLocale(
              locale,
              'Configure once in ~/.config/xstatusline/settings.json — stream native ANSI or MCP UI Trees across Claude Code, Antigravity, Grok CLI, Codex CLI, and Pi CLI with OKLab gradients and <50ms hot-path latency.',
              '一次配置 ~/.config/xstatusline/settings.json，即可在 Claude Code、Antigravity、Grok CLI、Codex CLI 与 Pi CLI 间无缝输出原生 ANSI 或 MCP UI Tree，支持 OKLab 感知渐变与 <50ms 热路径渲染。',
            )}
          </p>

          {/* 4 Telemetry Stat Pills */}
          <div className="hero-telemetry-row" role="list">
            <div className="hero-stat-pill mono" role="listitem">
              <span className="hero-stat-dot hero-stat-dot-aurora" />
              <strong>5+</strong>
              <span>{pickLocale(locale, 'Harnesses', '主流 CLI')}</span>
            </div>
            <div className="hero-stat-pill mono" role="listitem">
              <span className="hero-stat-dot hero-stat-dot-indigo" />
              <strong>76</strong>
              <span>{pickLocale(locale, 'Widgets', '内置组件')}</span>
            </div>
            <div className="hero-stat-pill mono" role="listitem">
              <span className="hero-stat-dot hero-stat-dot-orchid" />
              <strong>11</strong>
              <span>{pickLocale(locale, 'Themes · OKLab', '主题 · OKLab')}</span>
            </div>
            <div className="hero-stat-pill mono" role="listitem">
              <span className="hero-stat-dot hero-stat-dot-success" />
              <strong>&lt;50ms</strong>
              <span>{pickLocale(locale, 'Hot Path', '热路径延迟')}</span>
            </div>
          </div>

          {/* Install Copy Pill + CTA */}
          <div className="hero-cta-row">
            <div className="hero-install-pill">
              <span className="hero-install-prompt mono" aria-hidden="true">
                $
              </span>
              <code className="hero-install-code mono">{INSTALL_CMD}</code>
              <button
                type="button"
                className="hero-install-copy"
                onClick={handleCopyInstall}
                aria-label={pickLocale(locale, 'Copy install command', '复制安装命令')}
              >
                {installCopied
                  ? pickLocale(locale, 'Copied', '已复制')
                  : pickLocale(locale, 'Copy', '复制')}
              </button>
            </div>

            <a href="#widgets" className="btn btn-ghost hero-explore-link">
              {pickLocale(locale, 'Browse 76 Widgets', '浏览 76 个组件')}
              <span aria-hidden="true">↓</span>
            </a>
          </div>
        </div>

        {/* ================= LIVE INSTRUMENT PLAYGROUND ================= */}
        <div
          id="playground"
          className="playground-shell"
          data-scope={scopeMode}
          aria-label={pickLocale(locale, 'Interactive Live Playground', '实时交互体验台')}
        >
          {/* Ambient optical refraction frame that crossfades Aurora <-> Solar Amber */}
          <div className="playground-aura" aria-hidden="true" />

          <div className="playground-chassis">
            {/* ---- Top Instrument Control Header ---- */}
            <div className="pg-topbar">
              <div
                className="pg-harness-tabs"
                role="tablist"
                aria-label={pickLocale(locale, 'Target AI coding harness', '目标 AI 编程 CLI')}
              >
                {PRIMARY_HARNESS_IDS.map((hid) => {
                  const meta = HARNESS_META[hid];
                  const isActive = activeHarness === hid;
                  const hasOverride = Boolean(
                    config.overrides?.[hid] && Object.keys(config.overrides[hid]!).length > 0,
                  );
                  return (
                    <button
                      key={hid}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className={`pg-harness-tab${isActive ? ' is-active' : ''}`}
                      style={{ '--tab-accent': meta.accentVar } as CSSProperties}
                      onClick={() => setActiveHarness(hid)}
                    >
                      <span className="pg-harness-sym" aria-hidden="true">
                        {meta.symbol}
                      </span>
                      <span className="pg-harness-name">{meta.label}</span>
                      <span className="pg-harness-short">{meta.shortLabel}</span>
                      {hasOverride ? (
                        <span
                          className="pg-override-pip"
                          title={pickLocale(
                            locale,
                            'Harness override active',
                            '已启用该 CLI 专属覆盖',
                          )}
                        />
                      ) : null}
                      <kbd className="kbd pg-tab-kbd">{meta.keyNum}</kbd>
                    </button>
                  );
                })}
              </div>

              <div className="pg-topbar-tools">
                {/* Compare All 5 (`v`) */}
                <button
                  type="button"
                  className={`pg-tool-btn${compareMode ? ' is-active' : ''}`}
                  onClick={() => setCompareMode((p) => !p)}
                  aria-pressed={compareMode}
                >
                  <span>{pickLocale(locale, 'Compare All 5', '五端对比')}</span>
                  <kbd className="kbd">v</kbd>
                </button>

                {/* Width Simulator (`w`) */}
                <div
                  className="pg-width-group"
                  role="group"
                  aria-label={pickLocale(locale, 'Simulated terminal width', '模拟终端列宽')}
                >
                  <span className="pg-width-label">
                    <kbd className="kbd">w</kbd>
                  </span>
                  {WIDTH_CYCLE.map((w) => (
                    <button
                      key={String(w)}
                      type="button"
                      className={`pg-width-btn mono${widthPreset === w ? ' is-active' : ''}`}
                      onClick={() => setWidthPreset(w)}
                      aria-pressed={widthPreset === w}
                    >
                      {w === 'auto' ? pickLocale(locale, 'Auto', '自动') : w}
                    </button>
                  ))}
                </div>

                {/* Dual Scope Lighting Toggle: Global (Aurora) <-> Override (Solar Amber) */}
                <div
                  className="pg-scope-switch"
                  role="group"
                  aria-label={pickLocale(locale, 'Configuration scope', '配置作用域')}
                >
                  <button
                    type="button"
                    className={`pg-scope-btn pg-scope-global${scopeMode === 'global' ? ' is-active' : ''}`}
                    onClick={() => handleToggleScope('global')}
                    aria-pressed={scopeMode === 'global'}
                  >
                    <span className="pg-scope-dot pg-scope-dot-aurora" />
                    <span>{pickLocale(locale, 'Global', '全局')}</span>
                  </button>
                  <button
                    type="button"
                    className={`pg-scope-btn pg-scope-override${scopeMode === 'override' ? ' is-active' : ''}`}
                    onClick={() => handleToggleScope('override')}
                    aria-pressed={scopeMode === 'override'}
                  >
                    <span className="pg-scope-dot pg-scope-dot-amber" />
                    <span>{pickLocale(locale, 'Override', '专属覆盖')}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Scope Context Strip (appears clearly when Override scope is engaged) */}
            {scopeMode === 'override' ? (
              <div className="pg-scope-banner">
                <div className="pg-scope-banner-left">
                  <span className="pg-scope-badge mono">SOLAR AMBER · OVERRIDE SCOPE</span>
                  <span className="pg-scope-banner-text">
                    {pickLocale(
                      locale,
                      `Editing overrides.${activeHarness} (${activeOverrideKeys.join(', ') || 'none'}) — other harnesses inherit Global.`,
                      `正在编辑 overrides.${activeHarness} (${activeOverrideKeys.join(', ') || '无'}) — 其他 CLI 保持继承全局配置。`,
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  className="pg-scope-clear-btn"
                  onClick={handleClearActiveOverride}
                >
                  {pickLocale(locale, 'Reset override', '清除覆盖')}
                </button>
              </div>
            ) : null}

            {/* ---- High-Contrast Dark Terminal Specimen Viewport ---- */}
            <div
              className="pg-terminal-viewport"
              style={{
                backgroundColor: currentThemePalette.bg,
                borderColor: 'rgba(148, 163, 184, 0.16)',
              }}
            >
              {/* Terminal Chrome Bar */}
              <div className="pg-term-chrome">
                <div className="pg-term-chrome-left">
                  <span className="pg-term-dots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="pg-term-title mono">
                    {compareMode
                      ? pickLocale(
                          locale,
                          'xsl preview --all · unified settings.json fan-out',
                          'xsl preview --all · 单一配置五端实时渲染',
                        )
                      : `${activeHarnessMeta.symbol} ${activeHarnessMeta.label} · ~/projects/xstatusline`}
                  </span>
                </div>

                <div className="pg-term-chrome-right mono">
                  {!compareMode && singlePreview ? (
                    <>
                      <span className="pg-term-chip">{singlePreview.configPath}</span>
                      <span
                        className={`pg-term-chip pg-term-proto${singlePreview.protocol === 'mcp-ui-tree' ? ' is-mcp' : ''}`}
                      >
                        {singlePreview.protocol === 'mcp-ui-tree'
                          ? 'MCP UI Tree'
                          : 'stdin JSON → ANSI'}
                      </span>
                    </>
                  ) : null}
                  <span className="pg-term-chip pg-term-cols">
                    {widthPreset === 'auto'
                      ? `${singlePreview?.effectiveWidth ?? 120} cols`
                      : `${widthPreset} cols`}
                  </span>
                </div>
              </div>

              {/* Optional Optical Column Ruler when fixed width (120/80/60) is selected */}
              {widthPreset !== 'auto' ? (
                <div className="pg-col-ruler-wrap">
                  <div
                    className="pg-col-ruler mono"
                    style={{ width: `${widthPreset}ch` }}
                    aria-hidden="true"
                  >
                    {buildColumnRuler(widthPreset)}
                  </div>
                </div>
              ) : null}

              {/* Single-Harness Terminal Body */}
              {!compareMode ? (
                <div className="pg-term-body">
                  <div className="pg-term-context mono" aria-hidden="true">
                    {pickLocale(
                      locale,
                      activeHarnessMeta.promptContextEn,
                      activeHarnessMeta.promptContextZh,
                    ).map((line, i) => (
                      <div key={i} className={`pg-term-ctx-line${i === 1 ? ' is-pass' : ''}`}>
                        {line}
                      </div>
                    ))}
                    <div className="pg-term-prompt-line">
                      <span className="pg-term-caret">❯</span>
                      <span className="pg-term-placeholder">
                        {pickLocale(
                          locale,
                          'Ready · try switching themes, OKLab gradients, Powerline caps, or press v / w',
                          '就绪 · 尝试切换主题、OKLab 渐变、Powerline 形状，或按 v / w 快捷键',
                        )}
                      </span>
                      <span className="pg-term-cursor" />
                    </div>
                  </div>

                  <div className="pg-term-divider" />

                  <div className="pg-term-status-dock">
                    {singlePreview ? (
                      <StatuslineView
                        lines={singlePreview.lines}
                        theme={singlePreview.theme}
                        config={singlePreview.config}
                        maxCols={widthPreset === 'auto' ? undefined : widthPreset}
                      />
                    ) : (
                      <div className="pg-term-loading mono">Evaluating preview...</div>
                    )}
                  </div>
                </div>
              ) : (
                /* Compare All 5 Harnesses Stacked Body */
                <div className="pg-compare-stack">
                  {allPreviews.map((preview) => {
                    const meta = HARNESS_META[preview.harness];
                    const isFocused = preview.harness === activeHarness;
                    const ov = config.overrides?.[preview.harness];
                    const hasOv = Boolean(ov && Object.keys(ov).length > 0);
                    return (
                      <div
                        key={preview.harness}
                        className={`pg-compare-row${isFocused ? ' is-selected' : ''}${hasOv ? ' has-override' : ''}`}
                        style={{ backgroundColor: preview.theme.bg }}
                        onClick={() => setActiveHarness(preview.harness)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setActiveHarness(preview.harness);
                          }
                        }}
                      >
                        <div className="pg-compare-row-head mono">
                          <div className="pg-compare-row-id">
                            <span
                              className="pg-compare-dot"
                              style={{ backgroundColor: meta.accentVar }}
                            />
                            <strong>
                              {meta.symbol} {meta.label}
                            </strong>
                            <span className="pg-compare-path">{preview.configPath}</span>
                          </div>
                          <div className="pg-compare-row-tags">
                            {hasOv ? (
                              <span className="pg-compare-ov-badge">
                                {pickLocale(locale, 'Override', '覆盖')}
                              </span>
                            ) : null}
                            <span
                              className={`pg-compare-proto${preview.protocol === 'mcp-ui-tree' ? ' is-mcp' : ''}`}
                            >
                              {preview.protocol === 'mcp-ui-tree' ? 'MCP UI Tree' : 'ANSI'}
                            </span>
                          </div>
                        </div>

                        <div className="pg-compare-row-stage">
                          <StatuslineView
                            lines={preview.lines}
                            theme={preview.theme}
                            config={preview.config}
                            maxCols={widthPreset === 'auto' ? undefined : widthPreset}
                            compact
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* ---- Precision Control Deck ---- */}
            <div className="pg-controls">
              {/* Row 1: 8 Curated & Official GitHub Presets */}
              <div className="pg-control-row">
                <div className="pg-control-label pg-control-label-stack">
                  <div className="pg-control-label-main">
                    <span className="pg-control-eyebrow mono">01</span>
                    <span>{pickLocale(locale, 'Presets', '精选预设')}</span>
                  </div>
                  <span className="pg-control-subnote mono">
                    {pickLocale(locale, '4 Official GH #1', '含 4 套官方精选')}
                  </span>
                </div>
                <div className="pg-preset-deck">
                  <div className="pg-preset-grid">
                    {CURATED_PRESETS.map((preset) => {
                      const isActive = presetId === preset.id;
                      const isGitHub = preset.source === 'github';
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          className={`pg-preset-chip${isActive ? ' is-active' : ''}${isGitHub ? ' is-github' : ''}`}
                          onClick={() => handleSelectPreset(preset.id)}
                          aria-pressed={isActive}
                          title={pickLocale(locale, preset.descriptionEn, preset.descriptionZh)}
                        >
                          <span className="pg-preset-head">
                            <span className="pg-preset-name">
                              {pickLocale(locale, preset.nameEn, preset.nameZh)}
                            </span>
                            {isGitHub ? (
                              <span
                                className="pg-preset-gh-badge mono"
                                title={pickLocale(
                                  locale,
                                  'Official GitHub Discussion #1 preset',
                                  'GitHub 官方讨论 #1 精选配置',
                                )}
                              >
                                <GitHubMarkIcon size={10} />
                                <span>{pickLocale(locale, '#1', '官方')}</span>
                              </span>
                            ) : null}
                          </span>
                          <span className="pg-preset-tag mono">
                            {pickLocale(locale, preset.tagEn, preset.tagZh)}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {activePreset ? (
                    <div className="pg-preset-meta-strip">
                      <p className="pg-preset-meta-desc">
                        {pickLocale(locale, activePreset.descriptionEn, activePreset.descriptionZh)}
                      </p>
                      <a
                        href={activePreset.sourceUrl ?? GITHUB_SHOWCASE_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`pg-preset-source-link mono${activePreset.source === 'github' ? ' is-github' : ''}`}
                      >
                        <GitHubMarkIcon size={12} />
                        <span>
                          {activePreset.source === 'github'
                            ? pickLocale(
                                locale,
                                'Official Showcase · Discussion #1',
                                '官方精选 · GitHub 讨论 #1',
                              )
                            : pickLocale(
                                locale,
                                'GitHub Showcase #1',
                                '浏览 GitHub 社区精选 #1',
                              )}
                        </span>
                        <span className="pg-ext-arrow" aria-hidden="true">
                          ↗
                        </span>
                      </a>
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Row 2: 11 WCAG-AA Themes */}
              <div className="pg-control-row">
                <div className="pg-control-label">
                  <span className="pg-control-eyebrow mono">02</span>
                  <span>{pickLocale(locale, '11 Themes', '11 套主题')}</span>
                </div>
                <div className="pg-swatch-wrap">
                  {THEME_IDS.map((tid) => {
                    const t = THEMES[tid];
                    const isActive = displayedThemeId === tid;
                    return (
                      <button
                        key={tid}
                        type="button"
                        className={`pg-theme-chip${isActive ? ' is-active' : ''}`}
                        onClick={() => handleThemePick(tid)}
                        title={t.description}
                        aria-pressed={isActive}
                      >
                        <span className="pg-theme-dots" aria-hidden="true">
                          <i style={{ backgroundColor: t.bg, borderColor: t.surfaceAlt }} />
                          <i style={{ backgroundColor: t.accent }} />
                          <i style={{ backgroundColor: t.success }} />
                        </span>
                        <span className="pg-theme-name">{t.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Row 3: 15 OKLab Gradients + Whole-Line / Per-Widget Scope */}
              <div className="pg-control-row">
                <div className="pg-control-label pg-control-label-stack">
                  <div className="pg-control-label-main">
                    <span className="pg-control-eyebrow mono">03</span>
                    <span>{pickLocale(locale, 'OKLab Gradient', 'OKLab 渐变')}</span>
                  </div>
                  <div
                    className="pg-grad-mode-toggle"
                    role="group"
                    aria-label={pickLocale(locale, 'Gradient application mode', '渐变作用范围')}
                  >
                    <button
                      type="button"
                      className={`pg-mini-seg${gradientTarget === 'whole-line' ? ' is-active' : ''}`}
                      onClick={() => handleGradientTargetSwitch('whole-line')}
                      aria-pressed={gradientTarget === 'whole-line'}
                    >
                      {pickLocale(locale, 'Whole-Line', '整行渐变')}
                    </button>
                    <button
                      type="button"
                      className={`pg-mini-seg${gradientTarget === 'per-widget' ? ' is-active' : ''}`}
                      onClick={() => handleGradientTargetSwitch('per-widget')}
                      aria-pressed={gradientTarget === 'per-widget'}
                    >
                      {pickLocale(locale, 'Per-Widget', '单组件')}
                    </button>
                  </div>
                </div>

                <div className="pg-gradient-wrap">
                  <button
                    type="button"
                    className={`pg-grad-chip pg-grad-off${displayedGradientName === null ? ' is-active' : ''}`}
                    onClick={() => handleGradientPick(null)}
                    aria-pressed={displayedGradientName === null}
                  >
                    <span className="pg-grad-swatch pg-grad-swatch-off" aria-hidden="true" />
                    <span className="mono">{pickLocale(locale, 'Off', '关闭')}</span>
                  </button>

                  {STATUSLINE_GRADIENT_PRESET_NAMES.map((gName) => {
                    const stops = STATUSLINE_GRADIENT_PRESETS[gName];
                    const isActive = displayedGradientName === gName;
                    return (
                      <button
                        key={gName}
                        type="button"
                        className={`pg-grad-chip${isActive ? ' is-active' : ''}`}
                        onClick={() => handleGradientPick(gName)}
                        aria-pressed={isActive}
                      >
                        <span
                          className="pg-grad-swatch"
                          style={{
                            background: `linear-gradient(90deg, ${stops.join(', ')})`,
                          }}
                          aria-hidden="true"
                        />
                        <span className="mono">{gName}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Row 4: Powerline Caps + Icon Styles */}
              <div className="pg-control-row pg-control-row-split">
                <div className="pg-control-half">
                  <div className="pg-control-label">
                    <span className="pg-control-eyebrow mono">04</span>
                    <span>{pickLocale(locale, 'Powerline', 'Powerline 形状')}</span>
                  </div>
                  <div className="pg-pill-row">
                    {POWERLINE_STYLES.map((style) => {
                      const isActive = displayedPowerlineEnabled && displayedPowerlineStyle === style;
                      return (
                        <button
                          key={style}
                          type="button"
                          className={`pg-seg-btn${isActive ? ' is-active' : ''}`}
                          onClick={() => handlePowerlinePick(style)}
                          aria-pressed={isActive}
                        >
                          <PowerlineMiniIcon style={style} />
                          <span className="mono">{style}</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className={`pg-seg-btn${!displayedPowerlineEnabled ? ' is-active' : ''}`}
                      onClick={() => handlePowerlinePick('plain')}
                      aria-pressed={!displayedPowerlineEnabled}
                    >
                      <PowerlineMiniIcon style="plain" />
                      <span className="mono">{pickLocale(locale, 'plain', '极简')}</span>
                    </button>
                  </div>
                </div>

                <div className="pg-control-half">
                  <div className="pg-control-label">
                    <span className="pg-control-eyebrow mono">05</span>
                    <span>{pickLocale(locale, 'Icons', '图标风格')}</span>
                  </div>
                  <div className="pg-pill-row">
                    {ICON_STYLE_CHOICES.map((style) => {
                      const isActive = displayedIconStyle === style;
                      return (
                        <button
                          key={style}
                          type="button"
                          className={`pg-seg-btn mono${isActive ? ' is-active' : ''}`}
                          onClick={() => handleIconStylePick(style)}
                          aria-pressed={isActive}
                        >
                          {style}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            {/* ---- Export & Share Code Rail ---- */}
            <div className="pg-export-bar">
              <div className="pg-share-preview">
                <span className="pg-share-badge mono">xsl1</span>
                <code className="pg-share-code mono" title={liveShareCode}>
                  {liveShareCode
                    ? `${liveShareCode.slice(0, 44)}…`
                    : 'xsl1:…'}
                </code>
                <span className="pg-share-hint mono">
                  {liveShareCode.length}B · <code>xsl import</code>
                </span>
              </div>

              <div className="pg-export-actions">
                <button
                  type="button"
                  className="btn btn-primary pg-export-primary"
                  onClick={handleCopyShareCode}
                >
                  {pickLocale(locale, 'Copy xsl1: Share Code', '复制 xsl1: 分享码')}
                </button>
                <button type="button" className="btn" onClick={handleCopyJson}>
                  {pickLocale(locale, 'Copy settings.json', '复制 settings.json')}
                </button>
                <button type="button" className="btn btn-ghost" onClick={handleReset}>
                  {pickLocale(locale, 'Reset', '重置')}
                </button>
              </div>
            </div>

            {/* Live feedback toast inside chassis */}
            {toast ? (
              <div className="pg-toast mono" role="status" aria-live="polite">
                <span className="pg-toast-check" aria-hidden="true">
                  ✓
                </span>
                <span>{toast}</span>
              </div>
            ) : null}
          </div>

          {/* Subtle keyboard shortcut legend beneath the chassis */}
          <div className="pg-shortcut-legend">
            <span>
              <kbd className="kbd">1</kbd>–<kbd className="kbd">5</kbd>{' '}
              {pickLocale(locale, 'Switch harness', '切换 CLI')}
            </span>
            <span>
              <kbd className="kbd">v</kbd> {pickLocale(locale, 'Compare all 5', '五端对比')}
            </span>
            <span>
              <kbd className="kbd">w</kbd> {pickLocale(locale, 'Cycle width', '切换列宽')}
            </span>
            <span>
              <kbd className="kbd">/</kbd> {pickLocale(locale, 'Search 76 widgets', '搜索 76 个组件')}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
