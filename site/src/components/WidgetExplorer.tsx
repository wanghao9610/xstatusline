import { useEffect, useMemo, useRef, useState, type JSX, type RefObject } from 'react';
import { pickLocale, type Locale } from '../data/i18n';
import {
  WIDGETS_BILINGUAL,
  WIDGET_CATEGORY_ORDER,
  WIDGET_LIST_BILINGUAL,
  type WidgetBilingualMeta,
  type WidgetCategoryKey,
} from '../data/widgets-i18n';
import {
  PRIMARY_HARNESS_IDS,
  THEMES,
  listWidgetDefinitions,
  renderSingleWidgetSample,
  type IconStyle,
  type PrimaryHarnessId,
  type RenderedSegment,
  type ThemeId,
  type WidgetDefinition,
  type WidgetType,
} from '../engine/preview-engine';
import { SegmentPillPreview } from './StatuslineView';
import '../styles/sections-detail.css';

interface WidgetExplorerProps {
  locale: Locale;
  activeThemeId: ThemeId;
  activeIconStyle: IconStyle;
  searchInputRef: RefObject<HTMLInputElement | null>;
}

const CATEGORY_LABELS: Record<WidgetCategoryKey, { en: string; zh: string }> = {
  'harness-session': { en: 'Harness & Session', zh: '宿主与会话' },
  'model-context': { en: 'Model, Context & Cache', zh: '模型、上下文与缓存' },
  'cost-quota': { en: 'Cost & Quota', zh: '费用与额度' },
  'workspace-git': { en: 'Workspace & Git', zh: '工作区与 Git' },
  'layout-custom': { en: 'System, Layout & Custom', zh: '系统、布局与自定义' },
};

const HARNESS_META: Record<
  PrimaryHarnessId,
  { glyph: string; short: string; name: string; accent: string }
> = {
  claude: { glyph: '✻', short: 'CC', name: 'Claude Code', accent: 'var(--harness-claude)' },
  agy: { glyph: '✦', short: 'AGY', name: 'Antigravity', accent: 'var(--harness-agy)' },
  grok: { glyph: '⊘', short: 'GK', name: 'Grok CLI', accent: 'var(--harness-grok)' },
  codex: { glyph: '❖', short: 'CDX', name: 'Codex CLI', accent: 'var(--harness-codex)' },
  pi: { glyph: 'π', short: 'PI', name: 'Pi CLI', accent: 'var(--harness-pi)' },
};

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function WidgetExplorer({
  locale,
  activeThemeId,
  activeIconStyle,
  searchInputRef,
}: WidgetExplorerProps): JSX.Element {
  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<WidgetCategoryKey | 'all'>('all');
  const [activeHarness, setActiveHarness] = useState<PrimaryHarnessId | 'all'>('all');
  const [selectedType, setSelectedType] = useState<WidgetType | null>(null);
  const [samples, setSamples] = useState<Record<PrimaryHarnessId, RenderedSegment | null> | null>(
    null,
  );
  const [loadingSamples, setLoadingSamples] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const defByType = useMemo(() => {
    const map = new Map<WidgetType, WidgetDefinition>();
    for (const def of listWidgetDefinitions()) {
      map.set(def.type, def);
    }
    return map;
  }, []);

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { all: WIDGET_LIST_BILINGUAL.length };
    for (const cat of WIDGET_CATEGORY_ORDER) {
      counts[cat] = 0;
    }
    for (const item of WIDGET_LIST_BILINGUAL) {
      counts[item.category] = (counts[item.category] ?? 0) + 1;
    }
    return counts;
  }, []);

  const harnessCounts = useMemo(() => {
    const counts: Record<string, number> = { all: WIDGET_LIST_BILINGUAL.length };
    for (const h of PRIMARY_HARNESS_IDS) {
      counts[h] = WIDGET_LIST_BILINGUAL.filter((w) => {
        const compat = defByType.get(w.type)?.compat[h];
        return compat === 'native' || compat === 'enriched';
      }).length;
    }
    return counts;
  }, [defByType]);

  const filteredWidgets = useMemo(() => {
    const q = query.trim().toLowerCase();
    return WIDGET_LIST_BILINGUAL.filter((w) => {
      if (activeCategory !== 'all' && w.category !== activeCategory) {
        return false;
      }
      if (activeHarness !== 'all') {
        const compat = defByType.get(w.type)?.compat[activeHarness];
        if (!compat || compat === 'hidden') {
          return false;
        }
      }
      if (!q) {
        return true;
      }
      return (
        w.type.toLowerCase().includes(q) ||
        w.nameEn.toLowerCase().includes(q) ||
        w.nameZh.toLowerCase().includes(q) ||
        w.descEn.toLowerCase().includes(q) ||
        w.descZh.toLowerCase().includes(q) ||
        w.keyOptions.toLowerCase().includes(q)
      );
    });
  }, [query, activeCategory, activeHarness, defByType]);

  // Fetch live 5-harness rendered widget samples whenever inspected widget/theme/iconStyle changes
  useEffect(() => {
    if (!selectedType) {
      setSamples(null);
      setLoadingSamples(false);
      return;
    }
    let cancelled = false;
    setLoadingSamples(true);
    setCopiedSnippet(false);

    Promise.all(
      PRIMARY_HARNESS_IDS.map(async (harness) => {
        try {
          const seg = await renderSingleWidgetSample(
            selectedType,
            harness,
            activeThemeId,
            activeIconStyle,
          );
          return [harness, seg] as const;
        } catch {
          return [harness, null] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next = {} as Record<PrimaryHarnessId, RenderedSegment | null>;
      for (const [h, seg] of entries) {
        next[h] = seg;
      }
      setSamples(next);
      setLoadingSamples(false);
    });

    return () => {
      cancelled = true;
    };
  }, [selectedType, activeThemeId, activeIconStyle]);

  // Keyboard close & prev/next navigation inside inspector
  useEffect(() => {
    if (!selectedType) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedType(null);
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        if (filteredWidgets.length <= 1) return;
        const idx = filteredWidgets.findIndex((w) => w.type === selectedType);
        if (idx < 0) return;
        const delta = e.key === 'ArrowRight' ? 1 : -1;
        const nextIdx = (idx + delta + filteredWidgets.length) % filteredWidgets.length;
        setSelectedType(filteredWidgets[nextIdx].type);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedType, filteredWidgets]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const selectedMeta: WidgetBilingualMeta | null = selectedType
    ? WIDGETS_BILINGUAL[selectedType] ?? null
    : null;
  const selectedDef: WidgetDefinition | undefined = selectedType
    ? defByType.get(selectedType)
    : undefined;
  const activeTheme = THEMES[activeThemeId];

  const snippetJson = useMemo(() => {
    if (!selectedMeta) return '';
    const snippet =
      selectedMeta.sampleSnippet && Object.keys(selectedMeta.sampleSnippet).length > 0
        ? selectedMeta.sampleSnippet
        : { id: 'w1', type: selectedMeta.type };
    return JSON.stringify(snippet, null, 2);
  }, [selectedMeta]);

  const handleCopySnippet = async () => {
    if (!snippetJson) return;
    const ok = await copyText(snippetJson);
    if (ok) {
      setCopiedSnippet(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopiedSnippet(false), 1800);
    }
  };

  const stepSelected = (delta: number) => {
    if (!selectedType || filteredWidgets.length <= 1) return;
    const idx = filteredWidgets.findIndex((w) => w.type === selectedType);
    if (idx < 0) return;
    const nextIdx = (idx + delta + filteredWidgets.length) % filteredWidgets.length;
    setSelectedType(filteredWidgets[nextIdx].type);
  };

  const resetFilters = () => {
    setQuery('');
    setActiveCategory('all');
    setActiveHarness('all');
  };

  const compatLabel = (level: 'native' | 'enriched' | 'hidden') => {
    if (level === 'native') return pickLocale(locale, 'Native', '原生字段');
    if (level === 'enriched') return pickLocale(locale, 'Enriched · 0ms idle', '按需增强 · 未用 0ms');
    return pickLocale(locale, 'Auto-hidden', '自动隐藏');
  };

  return (
    <section id="widgets" className="section we-section">
      <div className="container">
        <div className="we-header">
          <div className="section-eyebrow">
            {pickLocale(locale, '05 · 76 BUILT-IN WIDGETS', '05 · 76 个内置组件矩阵')}
          </div>
          <h2 className="section-title">
            {pickLocale(
              locale,
              'Every signal across all five harnesses.',
              '覆盖全维度遥测，按宿主精准兼容。',
            )}
          </h2>
          <p className="section-desc">
            {pickLocale(
              locale,
              'Search all 76 widgets, filter by category or host CLI, and click any card to launch the Live Widget Inspector — rendering real segments on your active playground theme.',
              '即时搜索全部 76 个内置组件，按分类或宿主 CLI 筛选；点击任意组件卡片即可打开实时检查器，基于当前体验台主题呈现五宿主真实渲染效果。',
            )}
          </p>
        </div>

        {/* Filter & Search Control Bar */}
        <div className="we-controls card">
          <div className="we-controls-top">
            <div className="we-search-wrap">
              <svg
                className="we-search-icon"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input
                ref={searchInputRef as RefObject<HTMLInputElement>}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="we-search-input"
                placeholder={pickLocale(
                  locale,
                  'Search 76 widgets by id, name, description, or option…',
                  '搜索 76 个组件（支持 ID、中英文名称、说明或配置项）…',
                )}
                aria-label={pickLocale(locale, 'Search widgets', '搜索组件')}
              />
              {query ? (
                <button
                  type="button"
                  className="we-search-clear mono"
                  onClick={() => setQuery('')}
                  aria-label={pickLocale(locale, 'Clear search', '清空搜索')}
                >
                  ✕
                </button>
              ) : (
                <kbd className="kbd we-search-kbd" aria-hidden="true">
                  /
                </kbd>
              )}
            </div>

            <div className="we-legend" aria-label={pickLocale(locale, 'Support legend', '兼容状态图例')}>
              <span className="we-legend-item">
                <span className="we-dot we-dot--native" aria-hidden="true" />
                {pickLocale(locale, 'Native', '原生字段')}
              </span>
              <span className="we-legend-item">
                <span className="we-dot we-dot--enriched" aria-hidden="true" />
                {pickLocale(locale, 'Enriched · 0ms idle', '按需增强 · 0ms 闲置')}
              </span>
              <span className="we-legend-item">
                <span className="we-dot we-dot--hidden" aria-hidden="true" />
                {pickLocale(locale, 'Auto-hidden', '自动隐藏')}
              </span>
            </div>
          </div>

          {/* Category Tabs */}
          <div
            className="we-cat-tabs"
            role="tablist"
            aria-label={pickLocale(locale, 'Widget categories', '组件分类')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeCategory === 'all'}
              className={`we-cat-tab ${activeCategory === 'all' ? 'is-active' : ''}`}
              onClick={() => setActiveCategory('all')}
            >
              <span>{pickLocale(locale, 'All', '全部')}</span>
              <span className="we-count mono">{categoryCounts.all}</span>
            </button>
            {WIDGET_CATEGORY_ORDER.map((cat) => (
              <button
                key={cat}
                type="button"
                role="tab"
                aria-selected={activeCategory === cat}
                className={`we-cat-tab ${activeCategory === cat ? 'is-active' : ''}`}
                onClick={() => setActiveCategory(cat)}
              >
                <span>{pickLocale(locale, CATEGORY_LABELS[cat].en, CATEGORY_LABELS[cat].zh)}</span>
                <span className="we-count mono">{categoryCounts[cat] ?? 0}</span>
              </button>
            ))}
          </div>

          {/* Harness Support Filter Pills + Match Counter */}
          <div className="we-controls-bottom">
            <div
              className="we-harness-filters"
              role="group"
              aria-label={pickLocale(locale, 'Filter by harness support', '按宿主兼容性筛选')}
            >
              <button
                type="button"
                className={`we-harness-pill ${activeHarness === 'all' ? 'is-active' : ''}`}
                aria-pressed={activeHarness === 'all'}
                onClick={() => setActiveHarness('all')}
              >
                {pickLocale(locale, 'All Harnesses', '全部宿主')}
              </button>
              {PRIMARY_HARNESS_IDS.map((h) => {
                const meta = HARNESS_META[h];
                const isSelected = activeHarness === h;
                return (
                  <button
                    key={h}
                    type="button"
                    className={`we-harness-pill ${isSelected ? 'is-active' : ''}`}
                    aria-pressed={isSelected}
                    onClick={() => setActiveHarness(h)}
                  >
                    <span style={{ color: meta.accent }} aria-hidden="true">
                      {meta.glyph}
                    </span>
                    <span>{meta.name}</span>
                    <span className="we-pill-count mono">{harnessCounts[h]}</span>
                  </button>
                );
              })}
            </div>

            <div className="we-result-meta mono">
              {pickLocale(
                locale,
                `${filteredWidgets.length} / ${WIDGET_LIST_BILINGUAL.length} widgets · click any to inspect live`,
                `显示 ${filteredWidgets.length} / ${WIDGET_LIST_BILINGUAL.length} 个组件 · 点击查看实时渲染`,
              )}
            </div>
          </div>
        </div>

        {/* Widget Grid */}
        {filteredWidgets.length === 0 ? (
          <div className="we-empty card">
            <p className="we-empty-title">
              {pickLocale(
                locale,
                'No widgets matched your current search or filters.',
                '没有匹配当前搜索词或筛选条件的组件。',
              )}
            </p>
            <button type="button" className="btn btn-ghost" onClick={resetFilters}>
              {pickLocale(locale, 'Reset filters', '重置筛选条件')}
            </button>
          </div>
        ) : (
          <div className="we-grid">
            {filteredWidgets.map((w) => {
              const def = defByType.get(w.type);
              const isSelected = selectedType === w.type;
              return (
                <button
                  key={w.type}
                  type="button"
                  className={`we-card ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => setSelectedType(w.type)}
                >
                  <div className="we-card-top">
                    <code className="we-type-badge mono">{w.type}</code>
                    <div
                      className="we-compat-row"
                      aria-label={pickLocale(locale, 'Harness compatibility', '宿主兼容性')}
                    >
                      {PRIMARY_HARNESS_IDS.map((h) => {
                        const level = def?.compat[h] ?? 'hidden';
                        const hMeta = HARNESS_META[h];
                        return (
                          <span
                            key={h}
                            className="we-compat-chip mono"
                            title={`${hMeta.name}: ${compatLabel(level)}`}
                          >
                            <span className={`we-dot we-dot--${level}`} aria-hidden="true" />
                            <span>{hMeta.short}</span>
                          </span>
                        );
                      })}
                    </div>
                  </div>

                  <div className="we-card-name">
                    {pickLocale(locale, w.nameEn, w.nameZh)}
                  </div>

                  <p className="we-card-desc">
                    {pickLocale(locale, w.descEn, w.descZh)}
                  </p>

                  <div className="we-card-foot">
                    <span className="we-opts-preview mono" title={w.keyOptions}>
                      {w.keyOptions || pickLocale(locale, 'No required options', '开箱即用')}
                    </span>
                    <span className="we-inspect-cue mono" aria-hidden="true">
                      {pickLocale(locale, 'Inspect →', '预览 →')}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Live Widget Inspector Modal */}
      {selectedMeta && (
        <div
          className="we-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="we-inspector-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setSelectedType(null);
            }
          }}
        >
          <div className="we-modal">
            <header className="we-modal-head">
              <div className="we-modal-title-group">
                <div className="we-modal-badges">
                  <code className="we-type-badge we-type-badge--lg mono">{selectedMeta.type}</code>
                  <span className="we-modal-cat">
                    {pickLocale(
                      locale,
                      CATEGORY_LABELS[selectedMeta.category].en,
                      CATEGORY_LABELS[selectedMeta.category].zh,
                    )}
                  </span>
                </div>
                <h3 id="we-inspector-title" className="we-modal-title">
                  {pickLocale(locale, selectedMeta.nameEn, selectedMeta.nameZh)}
                </h3>
              </div>

              <div className="we-modal-nav">
                <button
                  type="button"
                  className="we-icon-btn mono"
                  onClick={() => stepSelected(-1)}
                  title={pickLocale(locale, 'Previous widget (←)', '上一个组件 (←)')}
                  aria-label={pickLocale(locale, 'Previous widget', '上一个组件')}
                >
                  ←
                </button>
                <button
                  type="button"
                  className="we-icon-btn mono"
                  onClick={() => stepSelected(1)}
                  title={pickLocale(locale, 'Next widget (→)', '下一个组件 (→)')}
                  aria-label={pickLocale(locale, 'Next widget', '下一个组件')}
                >
                  →
                </button>
                <button
                  type="button"
                  className="we-icon-btn we-icon-btn--close mono"
                  onClick={() => setSelectedType(null)}
                  title={pickLocale(locale, 'Close (Esc)', '关闭 (Esc)')}
                  aria-label={pickLocale(locale, 'Close inspector', '关闭检查器')}
                >
                  ✕
                </button>
              </div>
            </header>

            <div className="we-modal-body">
              <p className="we-modal-desc">
                {pickLocale(locale, selectedMeta.descEn, selectedMeta.descZh)}
              </p>

              {selectedMeta.keyOptions && (
                <div className="we-modal-opts">
                  <span className="we-modal-sublabel">
                    {pickLocale(locale, 'Key Options', '主要配置项')}
                  </span>
                  <code className="we-modal-opts-code mono">{selectedMeta.keyOptions}</code>
                </div>
              )}

              {/* Live 5-Harness Preview Surface */}
              <div className="we-live-panel">
                <div className="we-live-head">
                  <span className="we-modal-sublabel">
                    {pickLocale(locale, 'Live 5-Harness Render', '五宿主实时渲染标本')}
                  </span>
                  <span className="we-theme-context mono">
                    {activeTheme.name} · {activeIconStyle}
                  </span>
                </div>

                <div
                  className="we-terminal-specimen"
                  style={{ backgroundColor: activeTheme.bg, color: activeTheme.fg }}
                >
                  {PRIMARY_HARNESS_IDS.map((h) => {
                    const hMeta = HARNESS_META[h];
                    const level = selectedDef?.compat[h] ?? 'hidden';
                    const seg = samples ? samples[h] : null;

                    return (
                      <div key={h} className="we-specimen-row">
                        <div className="we-specimen-harness">
                          <span className="we-specimen-glyph" style={{ color: hMeta.accent }}>
                            {hMeta.glyph}
                          </span>
                          <span className="we-specimen-name">{hMeta.name}</span>
                          <span
                            className={`we-compat-pill we-compat-pill--${level} mono`}
                          >
                            <span className={`we-dot we-dot--${level}`} aria-hidden="true" />
                            {compatLabel(level)}
                          </span>
                        </div>

                        <div className="we-specimen-render">
                          {loadingSamples ? (
                            <span className="we-specimen-placeholder mono">
                              {pickLocale(locale, 'Rendering…', '渲染中…')}
                            </span>
                          ) : seg ? (
                            <SegmentPillPreview
                              segment={seg}
                              theme={activeTheme}
                              powerlineStyle="arrow"
                            />
                          ) : (
                            <span className="we-specimen-hidden mono">
                              {pickLocale(
                                locale,
                                'auto-hidden · 0 orphan separators',
                                '自动隐藏 · 零残余分隔符',
                              )}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Copyable settings.json Snippet */}
              <div className="we-snippet-panel">
                <div className="we-snippet-head">
                  <span className="we-modal-sublabel">
                    {pickLocale(locale, 'settings.json Snippet', 'settings.json 配置片段')}
                  </span>
                  <button
                    type="button"
                    className={`btn btn-ghost we-copy-btn ${copiedSnippet ? 'is-copied' : ''}`}
                    onClick={handleCopySnippet}
                  >
                    {copiedSnippet
                      ? pickLocale(locale, '✓ Copied JSON', '✓ 已复制 JSON')
                      : pickLocale(locale, 'Copy Snippet', '复制配置')}
                  </button>
                </div>
                <pre className="we-snippet-code mono">
                  <code>{snippetJson}</code>
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
