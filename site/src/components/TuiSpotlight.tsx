import { useState, type CSSProperties, type JSX } from 'react';
import demoGif from '../../../assets/demo.gif';
import { pickLocale, type Locale } from '../data/i18n';
import '../styles/sections-detail.css';

type KeyGroupId = 'preview' | 'color' | 'widgets' | 'install';

interface KeycapBinding {
  keys: string[];
  actionEn: string;
  actionZh: string;
  hintEn?: string;
  hintZh?: string;
}

interface KeycapGroup {
  id: KeyGroupId;
  labelEn: string;
  labelZh: string;
  accent: string;
  bindings: readonly KeycapBinding[];
}

const KEYCAP_GROUPS: readonly KeycapGroup[] = [
  {
    id: 'preview',
    labelEn: 'Preview',
    labelZh: '实时预览',
    accent: 'var(--accent-aurora-1)',
    bindings: [
      {
        keys: ['Tab', '1-5'],
        actionEn: 'Switch sticky live preview harness',
        actionZh: '切换顶部粘性预览宿主（Claude / AGY / Grok / Codex / Pi）',
        hintEn: 'Claude · AGY · Grok · Codex · Pi',
        hintZh: '五宿主即时切换',
      },
      {
        keys: ['v'],
        actionEn: 'Toggle 5-Harness Compare Mode',
        actionZh: '展开 / 收起五宿主同屏对比模式',
        hintEn: 'Inspect all 5 bars at once',
        hintZh: '单屏对比五宿主渲染',
      },
      {
        keys: ['w'],
        actionEn: 'Cycle simulated terminal width',
        actionZh: '循环模拟终端列宽检验窄屏截断',
        hintEn: 'Auto → 120 → 80 → 60 cols',
        hintZh: 'Auto → 120 → 80 → 60 列',
      },
      {
        keys: ['j', 'k'],
        actionEn: 'Vim-native list & menu navigation',
        actionZh: '原生 Vim 上下移动与菜单导航',
        hintEn: 'Also ↑ / ↓ · Enter / Esc',
        hintZh: '同时支持 ↑ / ↓ · Enter / Esc',
      },
    ],
  },
  {
    id: 'color',
    labelEn: 'Color & OKLab',
    labelZh: '配色与 OKLab',
    accent: 'var(--accent-aurora-3)',
    bindings: [
      {
        keys: ['g'],
        actionEn: 'Open OKLab Gradient Picker',
        actionZh: '打开 OKLab 渐变色选择器',
        hintEn: '15 named presets or custom hex stops (per-widget & globalFg)',
        hintZh: '15 套命名预设或自定义 Hex 色标（单组件 / 整行 globalFg）',
      },
      {
        keys: ['a'],
        actionEn: 'Open interactive ANSI 256 grid',
        actionZh: '打开交互式 ANSI 256 色网格',
        hintEn: 'Move with ↑↓←→ or hjkl, Enter to apply',
        hintZh: '方向键或 hjkl 移动选色，Enter 确认',
      },
      {
        keys: ['h'],
        actionEn: 'Enter exact #RRGGBB truecolor hex',
        actionZh: '输入精确 #RRGGBB 真彩色十六进制值',
        hintEn: 'Smart Input Lock pauses single-key hotkeys',
        hintZh: '自动启用输入防误触锁',
      },
      {
        keys: ['d'],
        actionEn: 'Cycle dimming typography mode',
        actionZh: '轮换文字淡化模式（含括号局部淡化）',
        hintEn: 'off → whole → parens',
        hintZh: 'off → whole → parens',
      },
    ],
  },
  {
    id: 'widgets',
    labelEn: 'Widgets',
    labelZh: '组件编排',
    accent: 'var(--accent-amber-2)',
    bindings: [
      {
        keys: ['a'],
        actionEn: 'Open searchable 76-widget Picker',
        actionZh: '打开可搜索 76 组件选择器',
        hintEn: 'Live filter + Tab across 5 categories',
        hintZh: '键入实时过滤 + Tab 切分类',
      },
      {
        keys: ['e'],
        actionEn: 'Open live-synced WidgetConfigModal',
        actionZh: '打开实时同步的组件属性配置弹窗',
        hintEn: 'Changes update the sticky preview immediately',
        hintZh: '修改即刻刷新顶部预览，Esc 保留关闭',
      },
      {
        keys: ['m'],
        actionEn: 'Cycle tight widget merge mode',
        actionZh: '轮换组件紧贴合并模式',
        hintEn: 'off → merge → merge-no-pad',
        hintZh: 'off → merge → merge-no-pad',
      },
      {
        keys: ['.'],
        actionEn: 'Cycle per-widget numberFormat',
        actionZh: '快速切换单组件数字格式',
        hintEn: 'precise → compact → whole',
        hintZh: 'precise → compact → whole',
      },
      {
        keys: ['x'],
        actionEn: 'Toggle excludeFromAutoAlign',
        actionZh: '切换 Powerline 自动对齐豁免',
        hintEn: 'Opt trailing pills out of column alignment',
        hintZh: '豁免当前及后续胶囊的列对齐',
      },
    ],
  },
  {
    id: 'install',
    labelEn: 'Install & Transfer',
    labelZh: '安装与迁移',
    accent: 'var(--accent-success)',
    bindings: [
      {
        keys: ['A'],
        actionEn: 'One-key install all detected harnesses',
        actionZh: '一键安装全部已检测到且未配置的宿主',
        hintEn: 'Reviews exact JSON/TOML diff modal before writing',
        hintZh: '落盘前弹窗审查完整 JSON/TOML Diff',
      },
      {
        keys: ['P'],
        actionEn: 'Edit host statusLine parameters',
        actionZh: '编辑宿主状态栏运行参数',
        hintEn: 'refreshInterval, hideVimModeIndicator, stack_with_default',
        hintZh: 'refreshInterval、hideVimModeIndicator、stack_with_default',
      },
      {
        keys: ['I'],
        actionEn: 'Import ccstatusline v1–v4 config',
        actionZh: '导入 ccstatusline v1–v4 既有配置',
        hintEn: 'Replace All or Merge + custom-command security review',
        hintZh: '支持全量替换或合并导入 + Shell 安全审查',
      },
      {
        keys: ['Ctrl+S'],
        actionEn: 'Save safely to settings.json',
        actionZh: '安全保存配置至 settings.json',
        hintEn: 'Confirms corrupt-file recovery & creates .bak backup',
        hintZh: '损坏文件覆盖前二次确认并自动生成 .bak',
      },
    ],
  },
];

export function TuiSpotlight({ locale }: { locale: Locale }): JSX.Element {
  const [activeGroup, setActiveGroup] = useState<KeyGroupId>('preview');

  const currentGroup = KEYCAP_GROUPS.find((g) => g.id === activeGroup) ?? KEYCAP_GROUPS[0];

  return (
    <section id="studio" className="section ts-section">
      <div className="container">
        <div className="ts-header">
          <div className="section-eyebrow">
            {pickLocale(locale, '04 · INTERACTIVE TUI STUDIO', '04 · 交互式终端工作室')}
          </div>
          <h2 className="section-title">
            {pickLocale(
              locale,
              'Keyboard-first studio right in your terminal.',
              '无需离开终端的键盘优先可视化工作室。',
            )}
          </h2>
          <p className="section-desc">
            {pickLocale(
              locale,
              'Run xsl in any interactive terminal to launch the lazy-loaded Ink 5 configurator — complete with sticky 5-harness live preview, searchable 76-widget picker, OKLab gradient editor, and Solar Amber per-harness override scopes.',
              '在交互式终端运行 xsl 即可启动懒加载 Ink 5 配置界面：内置顶部五宿主粘性预览、76 组件可搜索选择器、OKLab 渐变取色器与琥珀金按宿主覆盖作用域。',
            )}
          </p>
        </div>

        <div className="ts-layout">
          {/* Left: Calibrated Obsidian Terminal Monitor */}
          <div className="ts-monitor">
            <div className="ts-bezel">
              <div className="ts-lights" aria-hidden="true">
                <span className="ts-light" />
                <span className="ts-light" />
                <span className="ts-light" />
              </div>
              <div className="ts-bezel-title mono">xsl · Ink 5 Interactive Studio</div>
              <div className="ts-bezel-pill mono">
                <span className="ts-live-dot" aria-hidden="true" />
                {pickLocale(locale, 'TTY Lazy-Load', 'TTY 懒加载')}
              </div>
            </div>

            <div className="ts-viewport">
              <img
                src={demoGif}
                alt={pickLocale(
                  locale,
                  'xstatusline interactive TUI walkthrough showing multi-harness preview, 5-harness Compare Mode, searchable widget picker, Powerline themes, OKLab gradients, and Solar Amber per-harness overrides',
                  'xstatusline 交互式 TUI 配置演示：多宿主实时预览、五宿主同屏对比、可搜索组件选择器、Powerline 主题、OKLab 渐变色与琥珀金按宿主覆盖',
                )}
                className="ts-demo-img"
                loading="lazy"
              />
            </div>

            <div className="ts-caption">
              <div className="ts-caption-pills mono">
                <span>{pickLocale(locale, 'Sticky 5-Harness Preview', '顶部五宿主粘性预览')}</span>
                <span>{pickLocale(locale, 'Solar Amber Overrides', '琥珀金按宿主覆盖')}</span>
                <span>{pickLocale(locale, 'Smart Input Lock', '输入态防误触锁')}</span>
              </div>
              <p className="ts-caption-text">
                {pickLocale(
                  locale,
                  'Launch anytime with `xsl`, `xstatusline`, `xsl tui`, or `xsl config` — zero overhead on piped hot-path renders.',
                  '随时通过 `xsl`、`xstatusline`、`xsl tui` 或 `xsl config` 启动——对管道热路径渲染零额外负担。',
                )}
              </p>
            </div>
          </div>

          {/* Right: Tactile Interactive Keycap Cheatsheet */}
          <div className="card ts-keydeck">
            <div className="ts-deck-header">
              <div>
                <span className="ts-deck-eyebrow mono">
                  {pickLocale(locale, 'KEYBINDING CHEATSHEET', '快捷键工作流速查')}
                </span>
                <h3 className="ts-deck-title">
                  {pickLocale(locale, 'Every action at your fingertips', '高频操作一触即达')}
                </h3>
              </div>
            </div>

            <div
              className="ts-tabs"
              role="tablist"
              aria-label={pickLocale(locale, 'TUI workflow categories', 'TUI 工作流分类')}
            >
              {KEYCAP_GROUPS.map((group) => {
                const isSelected = group.id === activeGroup;
                return (
                  <button
                    key={group.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`ts-tab ${isSelected ? 'is-active' : ''}`}
                    style={{ '--ts-tab-accent': group.accent } as CSSProperties}
                    onClick={() => setActiveGroup(group.id)}
                  >
                    <span className="ts-tab-dot" aria-hidden="true" />
                    <span>{pickLocale(locale, group.labelEn, group.labelZh)}</span>
                  </button>
                );
              })}
            </div>

            <div className="ts-bindings" role="tabpanel">
              {currentGroup.bindings.map((binding) => (
                <div key={binding.keys.join('+')} className="ts-binding-row">
                  <div className="ts-keycaps">
                    {binding.keys.map((keyLabel, idx) => (
                      <span key={keyLabel} className="ts-keycap-group">
                        {idx > 0 && <span className="ts-key-sep">/</span>}
                        <kbd className="ts-keycap mono">{keyLabel}</kbd>
                      </span>
                    ))}
                  </div>
                  <div className="ts-binding-copy">
                    <div className="ts-binding-action">
                      {pickLocale(locale, binding.actionEn, binding.actionZh)}
                    </div>
                    {(binding.hintEn || binding.hintZh) && (
                      <div className="ts-binding-hint">
                        {pickLocale(
                          locale,
                          binding.hintEn ?? '',
                          binding.hintZh ?? binding.hintEn ?? '',
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="ts-deck-footer">
              <span className="ts-lock-icon" aria-hidden="true">
                ⌘
              </span>
              <span>
                {pickLocale(
                  locale,
                  'Smart Input Lock automatically pauses single-key hotkeys while typing inside search boxes, hex inputs, or modals.',
                  '在搜索框、十六进制输入框或路径弹窗键入时，输入态防误触锁会自动暂停单键热键。',
                )}
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
