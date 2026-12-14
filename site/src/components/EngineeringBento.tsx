import { useMemo, useState, type JSX } from 'react';
import { pickLocale, type Locale } from '../data/i18n';
import {
  STATUSLINE_GRADIENT_PRESETS,
  STATUSLINE_GRADIENT_PRESET_NAMES,
  THEMES,
  THEME_IDS,
  sampleGradientOklabHex,
  type StatuslineGradientPresetName,
  type ThemeId,
} from '../engine/preview-engine';
import '../styles/sections-detail.css';

interface EngineeringBentoProps {
  locale: Locale;
  activeThemeId: ThemeId;
  onSelectTheme: (id: ThemeId) => void;
}

const SAMPLE_BAR_STEPS = 48;
const SPECIMEN_TEXT = '✻ CLAUDE  ·  Opus 4.6  ·  ━━━━━━━━░░ 62%  ·  main* +42 -11  ·  $0.48';

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length === 3) {
    return [
      Number.parseInt(clean[0] + clean[0], 16),
      Number.parseInt(clean[1] + clean[1], 16),
      Number.parseInt(clean[2] + clean[2], 16),
    ];
  }
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHexStr(r: number, g: number, b: number): string {
  const byte = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

/** Naive linear sRGB channel interpolation — intentionally contrasts with xstatusline's OKLab math. */
function sampleGradientSrgbHex(stops: readonly string[], t: number): string {
  if (stops.length === 0) return '#818cf8';
  if (stops.length === 1) return stops[0];
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const [r1, g1, b1] = parseHexRgb(stops[idx]);
  const [r2, g2, b2] = parseHexRgb(stops[idx + 1]);
  return rgbToHexStr(r1 + (r2 - r1) * frac, g1 + (g2 - g1) * frac, b1 + (b2 - b1) * frac);
}

/** Compute approximate perceptual lightness L* (0..100) for contrast/brightness diagnostics. */
function relativeLightnessPct(hex: string): number {
  const [r, g, b] = parseHexRgb(hex).map((c) => {
    const n = c / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return Math.round(Math.cbrt(Math.max(0, y)) * 100);
}

const SECURITY_CHECKS: ReadonlyArray<{
  tag: string;
  titleEn: string;
  titleZh: string;
  descEn: string;
  descZh: string;
}> = [
  {
    tag: '--dry-run',
    titleEn: 'Unified diff previews',
    titleZh: 'Unified Diff 演练预览',
    descEn: 'Inspect exact JSON/TOML changes before touching disk.',
    descZh: '写入前完整展示增删行差异，确认无误再落盘。',
  },
  {
    tag: '.bak',
    titleEn: 'Timestamped auto-backups',
    titleZh: '自动时间戳 .bak 备份',
    descEn: 'Every install, import, or recovery write preserves a backup.',
    descZh: '安装、导入与损坏恢复前均自动备份原配置。',
  },
  {
    tag: 'smol-toml',
    titleEn: 'Comment-preserving TOML',
    titleZh: '保留注释的 TOML 编辑',
    descEn: 'Updates Grok & Codex TOML without stripping comments or tables.',
    descZh: '定点更新 Grok 与 Codex 配置，完整保留原有注释与配置节。',
  },
  {
    tag: '0 OAuth',
    titleEn: 'Zero credential harvesting',
    titleZh: '零 OAuth 凭证读取',
    descEn: 'Never reads keychains, .credentials.json, or grok auth.json.',
    descZh: '绝不读取系统钥匙串、.credentials.json 或 grok auth.json。',
  },
  {
    tag: '[! config]',
    titleEn: 'Corrupt-config protection',
    titleZh: '损坏配置零覆写保护',
    descEn: 'Broken settings.json is never overwritten; emits [! config error].',
    descZh: '配置语法错误时绝不覆盖磁盘文件，安全降级并注入告警徽标。',
  },
  {
    tag: 'review',
    titleEn: 'custom-command import gate',
    titleZh: 'custom-command 安全审查',
    descEn: 'Scans global & override lines; blocks shells unless reviewed/stripped.',
    descZh: '导入时扫描全部 Shell 组件，未确认或脱敏前拒绝自动落盘。',
  },
];

export function EngineeringBento({
  locale,
  activeThemeId,
  onSelectTheme,
}: EngineeringBentoProps): JSX.Element {
  const [selectedPreset, setSelectedPreset] = useState<StatuslineGradientPresetName>('summer');

  const stops = STATUSLINE_GRADIENT_PRESETS[selectedPreset];

  const comparison = useMemo(() => {
    const oklabBar: string[] = [];
    const srgbBar: string[] = [];
    for (let i = 0; i < SAMPLE_BAR_STEPS; i += 1) {
      const t = i / (SAMPLE_BAR_STEPS - 1);
      oklabBar.push(sampleGradientOklabHex(stops, t));
      srgbBar.push(sampleGradientSrgbHex(stops, t));
    }

    const chars = Array.from(SPECIMEN_TEXT);
    const nonSpaceTotal = chars.reduce((acc, ch) => (ch === ' ' ? acc : acc + 1), 0);
    let idx = 0;
    const oklabChars = chars.map((ch) => {
      if (ch === ' ') return { ch, color: undefined };
      const t = nonSpaceTotal <= 1 ? 0 : idx / (nonSpaceTotal - 1);
      idx += 1;
      return { ch, color: sampleGradientOklabHex(stops, t) };
    });
    idx = 0;
    const srgbChars = chars.map((ch) => {
      if (ch === ' ') return { ch, color: undefined };
      const t = nonSpaceTotal <= 1 ? 0 : idx / (nonSpaceTotal - 1);
      idx += 1;
      return { ch, color: sampleGradientSrgbHex(stops, t) };
    });

    const midOklab = sampleGradientOklabHex(stops, 0.5);
    const midSrgb = sampleGradientSrgbHex(stops, 0.5);

    return {
      oklabBar,
      srgbBar,
      oklabChars,
      srgbChars,
      midOklab,
      midSrgb,
      midOklabL: relativeLightnessPct(midOklab),
      midSrgbL: relativeLightnessPct(midSrgb),
    };
  }, [stops]);

  return (
    <section id="engineering" className="section eb-section">
      <div className="container">
        <div className="eb-header">
          <div className="section-eyebrow">
            {pickLocale(locale, '03 · PRECISION ENGINEERING & COLOR SCIENCE', '03 · 精密工程与色彩科学')}
          </div>
          <h2 className="section-title">
            {pickLocale(
              locale,
              'Engineered like a calibrated optical instrument.',
              '像校准精密光学仪表一样构建状态栏。',
            )}
          </h2>
          <p className="section-desc">
            {pickLocale(
              locale,
              'Strict hot/cold path separation, perceptual OKLab color math, zero-trust non-destructive defaults, and turn-0 layout stability.',
              '严格的冷热路径分离、OKLab 感知均匀色彩空间、零信任无损安全机制与首轮零抖动渲染。',
            )}
          </p>
        </div>

        <div className="eb-grid">
          {/* Card 1: <50ms Hot/Cold Path Architecture (span 5) */}
          <article className="card eb-card eb-card--hotpath">
            <div className="eb-card-head">
              <div>
                <span className="eb-kicker mono">
                  {pickLocale(locale, 'ARCHITECTURE', '冷热分离架构')}
                </span>
                <h3 className="eb-card-title">
                  {pickLocale(locale, '<50ms Hot / Cold Path Split', '<50ms 冷热路径彻底解耦')}
                </h3>
              </div>
              <span className="eb-metric-pill mono">&lt;50ms</span>
            </div>

            <p className="eb-card-body">
              {pickLocale(
                locale,
                'Non-interactive rendering never statically imports React, Ink, or smol-toml. Extended enrichers stay completely dormant — zero I/O, zero subprocesses, and zero network calls when their widgets are unused.',
                '非交互渲染入口零静态 React、Ink 或 smol-toml 依赖。所有扩展增强器均按需懒加载——未启用对应组件时零 I/O、零子进程、零网络开销。',
              )}
            </p>

            <div className="eb-pipeline">
              {/* Hot Track */}
              <div className="eb-track eb-track--hot">
                <div className="eb-track-head">
                  <span className="eb-track-badge eb-track-badge--hot mono">
                    {pickLocale(locale, 'HOT PATH · PIPE / MCP', '热路径 · 管道 / MCP')}
                  </span>
                  <span className="eb-track-stat mono">0 React · 0 Ink</span>
                </div>
                <div className="eb-flow">
                  <span className="eb-node mono">stdin JSON</span>
                  <span className="eb-arrow" aria-hidden="true">→</span>
                  <span className="eb-node mono">Adapter</span>
                  <span className="eb-arrow" aria-hidden="true">→</span>
                  <span className="eb-node eb-node--lazy mono">
                    {pickLocale(locale, 'Lazy Enrichers (0ms idle)', '懒加载增强器 (未用 0ms)')}
                  </span>
                  <span className="eb-arrow" aria-hidden="true">→</span>
                  <span className="eb-node eb-node--out mono">ANSI / MCP &lt;50ms</span>
                </div>
              </div>

              {/* Cold Track */}
              <div className="eb-track eb-track--cold">
                <div className="eb-track-head">
                  <span className="eb-track-badge eb-track-badge--cold mono">
                    {pickLocale(locale, 'COLD PATH · DYNAMIC IMPORT', '冷路径 · 动态按需加载')}
                  </span>
                  <span className="eb-track-stat mono">TTY only</span>
                </div>
                <div className="eb-flow">
                  <span className="eb-node eb-node--muted mono">xsl (TTY)</span>
                  <span className="eb-arrow" aria-hidden="true">→</span>
                  <span className="eb-node eb-node--muted mono">Ink 5 + React 18 Studio</span>
                  <span className="eb-arrow" aria-hidden="true">·</span>
                  <span className="eb-node eb-node--muted mono">
                    {pickLocale(locale, 'Installers & Doctor', '安装器与诊断')}
                  </span>
                </div>
              </div>
            </div>

            <div className="eb-mini-metrics">
              <div className="eb-mini-stat">
                <span className="eb-mini-val mono">0ms</span>
                <span className="eb-mini-lbl">
                  {pickLocale(locale, 'Unused enricher cost', '未启用增强器开销')}
                </span>
              </div>
              <div className="eb-mini-stat">
                <span className="eb-mini-val mono">3-tier</span>
                <span className="eb-mini-lbl">
                  {pickLocale(locale, 'Git timeout fallback', 'Git 三级超时降级')}
                </span>
              </div>
              <div className="eb-mini-stat">
                <span className="eb-mini-val mono">&lt;=256</span>
                <span className="eb-mini-lbl">
                  {pickLocale(locale, 'Codex UI Tree budget', 'Codex 节点上限')}
                </span>
              </div>
            </div>
          </article>

          {/* Card 2: Interactive OKLab vs sRGB Comparator + 11 Themes (span 7) */}
          <article className="card eb-card eb-card--oklab">
            <div className="eb-card-head">
              <div>
                <span className="eb-kicker mono">
                  {pickLocale(locale, 'COLOR SCIENCE · LIVE ENGINE', '色彩科学 · 真实引擎采样')}
                </span>
                <h3 className="eb-card-title">
                  {pickLocale(
                    locale,
                    'OKLab Perceptual Gradients vs. Naive sRGB',
                    'OKLab 感知均匀渐变 vs. 朴素线性 sRGB',
                  )}
                </h3>
              </div>
              <span className="eb-preset-active-pill mono">gradient:{selectedPreset}</span>
            </div>

            <p className="eb-card-body">
              {pickLocale(
                locale,
                'Linear RGB interpolation collapses luminance and turns muddy gray mid-span. xstatusline computes every foreground sweep in perceptual OKLab space — pick any of the 15 presets below to compare live.',
                '线性 RGB 插值会在中段出现亮度塌陷与发灰断层。xstatusline 全链路在 OKLab 感知均匀色彩空间内计算渐变——点击下方 15 套预设实时对比差异。',
              )}
            </p>

            {/* 15 Preset Selector */}
            <div
              className="eb-preset-strip"
              role="radiogroup"
              aria-label={pickLocale(locale, 'OKLab gradient presets', 'OKLab 渐变预设')}
            >
              {STATUSLINE_GRADIENT_PRESET_NAMES.map((name) => {
                const presetStops = STATUSLINE_GRADIENT_PRESETS[name];
                const isSelected = selectedPreset === name;
                return (
                  <button
                    key={name}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`eb-preset-chip mono ${isSelected ? 'is-active' : ''}`}
                    onClick={() => setSelectedPreset(name)}
                  >
                    <span
                      className="eb-preset-swatch"
                      style={{
                        background: `linear-gradient(90deg, ${presetStops.join(', ')})`,
                      }}
                      aria-hidden="true"
                    />
                    <span>{name}</span>
                  </button>
                );
              })}
            </div>

            {/* Live Stacked Optical Comparison */}
            <div className="eb-compare-stage">
              {/* OKLab Row */}
              <div className="eb-compare-row">
                <div className="eb-compare-meta">
                  <span className="eb-compare-label eb-compare-label--oklab">
                    {pickLocale(locale, 'OKLab Perceptual Sweep', 'OKLab 感知均匀插值')}
                  </span>
                  <span className="eb-compare-readout mono">
                    mid <i className="eb-hex-dot" style={{ background: comparison.midOklab }} />
                    {comparison.midOklab} · L*{comparison.midOklabL}
                  </span>
                </div>
                <div className="eb-gradient-bar" role="img" aria-label={`OKLab ${selectedPreset} sweep`}>
                  {comparison.oklabBar.map((hex, i) => (
                    <span key={i} className="eb-gradient-cell" style={{ backgroundColor: hex }} />
                  ))}
                </div>
                <div className="eb-specimen-line mono" aria-hidden="true">
                  {comparison.oklabChars.map((item, i) => (
                    <span key={i} style={item.color ? { color: item.color } : undefined}>
                      {item.ch}
                    </span>
                  ))}
                </div>
              </div>

              {/* Naive Linear sRGB Row */}
              <div className="eb-compare-row eb-compare-row--srgb">
                <div className="eb-compare-meta">
                  <span className="eb-compare-label eb-compare-label--srgb">
                    {pickLocale(locale, 'Naive Linear sRGB (Muddy Mid-Span)', '朴素线性 sRGB（中段易发灰）')}
                  </span>
                  <span className="eb-compare-readout mono">
                    mid <i className="eb-hex-dot" style={{ background: comparison.midSrgb }} />
                    {comparison.midSrgb} · L*{comparison.midSrgbL}
                  </span>
                </div>
                <div className="eb-gradient-bar" role="img" aria-label={`Linear sRGB ${selectedPreset} sweep`}>
                  {comparison.srgbBar.map((hex, i) => (
                    <span key={i} className="eb-gradient-cell" style={{ backgroundColor: hex }} />
                  ))}
                </div>
                <div className="eb-specimen-line mono" aria-hidden="true">
                  {comparison.srgbChars.map((item, i) => (
                    <span key={i} style={item.color ? { color: item.color } : undefined}>
                      {item.ch}
                    </span>
                  ))}
                </div>
              </div>

              {/* Exact stops strip */}
              <div className="eb-stops-row">
                <span className="eb-stops-lbl">
                  {pickLocale(locale, 'Calibrated Stops:', '色标节点：')}
                </span>
                <div className="eb-stops-list">
                  {stops.map((hex, i) => (
                    <span key={`${hex}-${i}`} className="eb-stop-pill mono">
                      <i className="eb-hex-dot" style={{ background: hex }} />
                      {hex}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* 11 WCAG-AA Theme Quick-Jump Strip */}
            <div className="eb-themes-bar">
              <div className="eb-themes-head">
                <span className="eb-themes-label">
                  {pickLocale(locale, '11 WCAG-AA Themes (>= 4.5:1)', '11 套 WCAG-AA 对比度校准主题 (>= 4.5:1)')}
                </span>
                <span className="eb-themes-active mono">{THEMES[activeThemeId].name}</span>
              </div>
              <div className="eb-theme-dots" role="group" aria-label={pickLocale(locale, 'Select theme', '选择主题')}>
                {THEME_IDS.map((id) => {
                  const palette = THEMES[id];
                  const isActive = id === activeThemeId;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`eb-theme-dot-btn ${isActive ? 'is-active' : ''}`}
                      onClick={() => onSelectTheme(id)}
                      title={`${palette.name} — ${palette.description}`}
                      aria-label={palette.name}
                      aria-pressed={isActive}
                    >
                      <span
                        className="eb-theme-dot-surface"
                        style={{
                          background: `linear-gradient(135deg, ${palette.bg} 0%, ${palette.bg} 45%, ${palette.accent} 45%, ${palette.widgets.git} 100%)`,
                        }}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          </article>

          {/* Card 3: Zero-Trust Security & Non-Destructive Safety (span 6) */}
          <article className="card eb-card eb-card--security">
            <div className="eb-card-head">
              <div>
                <span className="eb-kicker mono">
                  {pickLocale(locale, 'SAFETY & PRIVACY', '零信任安全与无损防护')}
                </span>
                <h3 className="eb-card-title">
                  {pickLocale(
                    locale,
                    'Zero-Trust Defaults. Non-Destructive Writes.',
                    '默认零信任，所有写入安全无损。',
                  )}
                </h3>
              </div>
              <span className="eb-shield-badge mono">0o700 / 0o600</span>
            </div>

            <div className="eb-sec-matrix">
              {SECURITY_CHECKS.map((item) => (
                <div key={item.tag} className="eb-sec-row">
                  <span className="eb-sec-check" aria-hidden="true">
                    ✓
                  </span>
                  <div className="eb-sec-copy">
                    <div className="eb-sec-title-row">
                      <span className="eb-sec-title">
                        {pickLocale(locale, item.titleEn, item.titleZh)}
                      </span>
                      <code className="eb-sec-tag mono">{item.tag}</code>
                    </div>
                    <p className="eb-sec-desc">
                      {pickLocale(locale, item.descEn, item.descZh)}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </article>

          {/* Card 4: Graceful Degradation & Turn-0 Stability (span 6) */}
          <article className="card eb-card eb-card--degrade">
            <div className="eb-card-head">
              <div>
                <span className="eb-kicker mono">
                  {pickLocale(locale, 'RESILIENCE & STABILITY', '优雅降级与首轮零抖动')}
                </span>
                <h3 className="eb-card-title">
                  {pickLocale(
                    locale,
                    'Turn-0 Zero Baselines & Orphan-Free Layout',
                    '首轮暗色零基线与无残余分隔符降级',
                  )}
                </h3>
              </div>
              <span className="eb-cache-badge mono">
                {pickLocale(locale, '15m hydration', '15 分钟启动缓存')}
              </span>
            </div>

            <p className="eb-card-body">
              {pickLocale(
                locale,
                'Before your first turn finishes, compatible metric widgets hold column alignment with dimmed zero baselines (or hide via hideWhenZero: true). Unsupported widgets drop cleanly with zero orphan separators.',
                '在首轮对话完成前，兼容指标组件以暗色零基线稳住列宽防止抖动（可配 hideWhenZero: true 隐藏）；当前宿主不支持的组件自动隐藏并折叠悬空分隔符。',
              )}
            </p>

            {/* Turn-0 vs Live Turn Mini Comparison */}
            <div className="eb-turn-compare">
              <div className="eb-turn-box">
                <div className="eb-turn-head">
                  <span className="eb-turn-label mono">
                    {pickLocale(locale, 'TURN 0 · SESSION START', '首轮 · 会话初始化')}
                  </span>
                  <span className="eb-turn-note mono">dimmed zero baseline</span>
                </div>
                <div className="eb-term-strip mono">
                  <span className="eb-pill eb-pill--claude">✻ CLAUDE</span>
                  <span className="eb-pill eb-pill--active">Opus 4.6</span>
                  <span className="eb-pill eb-pill--dim">░░░░░░░░░░ 0%</span>
                  <span className="eb-pill eb-pill--dim">0.0k tok</span>
                  <span className="eb-pill eb-pill--dim">$0.00</span>
                  <span className="eb-pill eb-pill--hydrated" title="Hydrated from 15m local cache">
                    5h 24% (3h12m)
                  </span>
                </div>
              </div>

              <div className="eb-turn-box">
                <div className="eb-turn-head">
                  <span className="eb-turn-label eb-turn-label--live mono">
                    {pickLocale(locale, 'TURN 8 · LIVE TELEMETRY', '第 8 轮 · 实时遥测')}
                  </span>
                  <span className="eb-turn-note mono">0 orphan separators</span>
                </div>
                <div className="eb-term-strip mono">
                  <span className="eb-pill eb-pill--claude">✻ CLAUDE</span>
                  <span className="eb-pill eb-pill--active">Opus 4.6</span>
                  <span className="eb-pill eb-pill--ok">████░░░░░░ 42%</span>
                  <span className="eb-pill eb-pill--info">84.2k tok</span>
                  <span className="eb-pill eb-pill--cost">$0.48</span>
                  <span className="eb-pill eb-pill--quota">5h 29% (2h58m)</span>
                </div>
              </div>
            </div>

            <div className="eb-degrade-points">
              <div className="eb-degrade-point">
                <span className="eb-dp-dot" aria-hidden="true" />
                <span>
                  {pickLocale(
                    locale,
                    'normalizeRenderedLine() collapses leading, trailing, and duplicate separators automatically.',
                    'normalizeRenderedLine() 自动折叠首尾与连续悬空分隔符，绝不破坏 Powerline 箭头衔接。',
                  )}
                </span>
              </div>
              <div className="eb-degrade-point">
                <span className="eb-dp-dot eb-dp-dot--amber" aria-hidden="true" />
                <span>
                  {pickLocale(
                    locale,
                    '15-minute private local cache ($XDG_CACHE_HOME/xstatusline/startup/) hydrates quotas & context immediately on turn 0.',
                    '15 分钟本地私有缓存（0o700/0o600）在首轮即刻回填最近限额与上下文窗口。',
                  )}
                </span>
              </div>
            </div>
          </article>
        </div>
      </div>
    </section>
  );
}
