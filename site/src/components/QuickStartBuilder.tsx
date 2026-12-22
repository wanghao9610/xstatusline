import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { pickLocale, type Locale } from '../data/i18n';
import '../styles/sections-detail.css';

type InvokeMode = 'global' | 'npx' | 'local';
type InstallTarget = 'all' | 'claude' | 'agy' | 'grok' | 'codex' | 'pi';

interface HostQuickChip {
  target: Exclude<InstallTarget, 'all'>;
  flagKey:
    | 'claudeRefresh'
    | 'claudeHideVim'
    | 'claudeSyncHooks'
    | 'agyStack'
    | 'grokRefresh'
    | 'codexLegacy'
    | 'piRefresh';
  label: string;
}

const HOST_QUICK_CHIPS: readonly HostQuickChip[] = [
  { target: 'claude', flagKey: 'claudeRefresh', label: 'claude: --refresh-interval 10' },
  { target: 'claude', flagKey: 'claudeHideVim', label: 'claude: --hide-vim-indicator' },
  { target: 'claude', flagKey: 'claudeSyncHooks', label: 'claude: --sync-hooks' },
  { target: 'agy', flagKey: 'agyStack', label: 'agy: --stack-with-default' },
  { target: 'grok', flagKey: 'grokRefresh', label: 'grok: --refresh-interval 120' },
  { target: 'codex', flagKey: 'codexLegacy', label: 'codex: --codex-mode legacy' },
  { target: 'pi', flagKey: 'piRefresh', label: 'pi: --refresh-interval 5' },
];

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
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

export function QuickStartBuilder({ locale }: { locale: Locale }): JSX.Element {
  const [mode, setMode] = useState<InvokeMode>('global');
  const [target, setTarget] = useState<InstallTarget>('all');
  const [dryRun, setDryRun] = useState(true);
  const [claudeRefresh, setClaudeRefresh] = useState(false);
  const [claudeHideVim, setClaudeHideVim] = useState(false);
  const [claudeSyncHooks, setClaudeSyncHooks] = useState(false);
  const [agyStack, setAgyStack] = useState(false);
  const [grokRefresh, setGrokRefresh] = useState(false);
  const [codexLegacy, setCodexLegacy] = useState(false);
  const [piRefresh, setPiRefresh] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const triggerCopy = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(id);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => setCopiedId(null), 1800);
    }
  };

  const builtCommand = useMemo(() => {
    const parts: string[] = [];
    if (mode === 'global') {
      parts.push('xsl', 'install', target);
    } else if (mode === 'npx') {
      parts.push('npx', 'xstatusline', 'install', target, '--mode', 'npx');
    } else {
      parts.push(
        'node',
        'dist/cli.js',
        'install',
        target,
        '--mode',
        'local',
        '--local-bin',
        './dist/cli.js',
      );
    }

    if (target === 'claude') {
      if (claudeRefresh) parts.push('--refresh-interval', '10');
      if (claudeHideVim) parts.push('--hide-vim-indicator');
      if (claudeSyncHooks) parts.push('--sync-hooks');
    } else if (target === 'agy') {
      if (agyStack) parts.push('--stack-with-default');
    } else if (target === 'grok') {
      if (grokRefresh) parts.push('--refresh-interval', '120');
    } else if (target === 'codex') {
      if (codexLegacy) parts.push('--codex-mode', 'legacy');
    } else if (target === 'pi') {
      if (piRefresh) parts.push('--refresh-interval', '5');
    }

    if (dryRun) {
      parts.push('--dry-run');
    }
    return parts.join(' ');
  }, [
    mode,
    target,
    dryRun,
    claudeRefresh,
    claudeHideVim,
    claudeSyncHooks,
    agyStack,
    grokRefresh,
    codexLegacy,
    piRefresh,
  ]);

  const applyQuickHostChip = (chip: HostQuickChip) => {
    setTarget(chip.target);
    if (chip.flagKey === 'claudeRefresh') setClaudeRefresh(true);
    if (chip.flagKey === 'claudeHideVim') setClaudeHideVim(true);
    if (chip.flagKey === 'claudeSyncHooks') setClaudeSyncHooks(true);
    if (chip.flagKey === 'agyStack') setAgyStack(true);
    if (chip.flagKey === 'grokRefresh') setGrokRefresh(true);
    if (chip.flagKey === 'codexLegacy') setCodexLegacy(true);
    if (chip.flagKey === 'piRefresh') setPiRefresh(true);
  };

  const verifyCommands: ReadonlyArray<{ id: string; cmd: string; descEn: string; descZh: string }> =
    [
      {
        id: 'verify-preview',
        cmd: 'xsl preview --all --width 110',
        descEn: 'Side-by-side 5-harness fixture preview',
        descZh: '并排预览五大宿主仿真渲染',
      },
      {
        id: 'verify-doctor',
        cmd: 'xsl doctor',
        descEn: 'Check Node, CLIs, hooks, glyphs & latency',
        descZh: '全面诊断 Node、宿主、字形与耗时',
      },
      {
        id: 'verify-uninstall',
        cmd: 'xsl uninstall all --dry-run',
        descEn: 'Preview safe uninstall (protects 3rd-party hooks)',
        descZh: '预览安全卸载（默认保护第三方 Hook）',
      },
    ];

  const migrationCommands: ReadonlyArray<{
    id: string;
    labelEn: string;
    labelZh: string;
    cmd: string;
  }> = [
    {
      id: 'mig-cc',
      labelEn: 'Import ccstatusline v1–v4',
      labelZh: '迁移 ccstatusline v1–v4 配置',
      cmd: 'xsl import ~/.config/ccstatusline/settings.json',
    },
    {
      id: 'mig-merge',
      labelEn: 'Merge onto existing config (keep overrides)',
      labelZh: '合并导入至现有配置（保留宿主覆盖）',
      cmd: 'xsl import --merge',
    },
    {
      id: 'mig-share',
      labelEn: 'Export sanitized xsl1: share code',
      labelZh: '导出脱敏 xsl1: 紧凑分享码',
      cmd: 'xsl export --format code --strip-commands',
    },
  ];

  const targetOptions: ReadonlyArray<{
    id: InstallTarget;
    label: string;
    glyph?: string;
    accent?: string;
  }> = [
    { id: 'all', label: pickLocale(locale, 'all detected', 'all（全部已检测）') },
    { id: 'claude', label: 'claude', glyph: '✻', accent: 'var(--harness-claude)' },
    { id: 'agy', label: 'agy', glyph: '✦', accent: 'var(--harness-agy)' },
    { id: 'grok', label: 'grok', glyph: '⊘', accent: 'var(--harness-grok)' },
    { id: 'codex', label: 'codex', glyph: '❖', accent: 'var(--harness-codex)' },
    { id: 'pi', label: 'pi', glyph: 'π', accent: 'var(--harness-pi)' },
  ];

  return (
    <section id="quickstart" className="section qs-section">
      <div className="container">
        <div className="qs-header">
          <div className="section-eyebrow">
            {pickLocale(locale, '06 · QUICK START & MIGRATION', '06 · 快速安装与无缝迁移')}
          </div>
          <h2 className="section-title">
            {pickLocale(
              locale,
              'Configure every CLI safely in seconds.',
              '数秒完成全宿主安全无损接入。',
            )}
          </h2>
          <p className="section-desc">
            {pickLocale(
              locale,
              'Assemble your exact install command with unified diff previews (--dry-run) and automatic timestamped .bak backups, or migrate your existing ccstatusline setup in one line.',
              '按需拼装安装命令，默认支持 --dry-run 演练 Diff 预览与自动时间戳 .bak 备份；亦可一行无缝迁移 ccstatusline 配置。',
            )}
          </p>
        </div>

        <div className="qs-grid">
          {/* Left: Interactive CLI Install Command Builder */}
          <div className="card qs-builder">
            <div className="qs-card-head">
              <div>
                <span className="qs-kicker mono">
                  {pickLocale(locale, 'CLI INSTALL COMMAND BUILDER', '交互式安装命令构建器')}
                </span>
                <h3 className="qs-card-title">
                  {pickLocale(locale, 'Non-destructive host installer', '安全无损宿主安装器')}
                </h3>
              </div>
              {mode === 'global' && (
                <button
                  type="button"
                  className={`qs-prereq-chip mono ${copiedId === 'prereq' ? 'is-copied' : ''}`}
                  onClick={() => triggerCopy('prereq', 'npm install -g xstatusline')}
                  title={pickLocale(locale, 'Click to copy npm global install', '点击复制全局安装命令')}
                >
                  {copiedId === 'prereq'
                    ? pickLocale(locale, '✓ Copied npm install', '✓ 已复制 npm 安装命令')
                    : 'npm i -g xstatusline'}
                </button>
              )}
            </div>

            {/* Step 1: Invocation Mode */}
            <div className="qs-control-group">
              <div className="qs-group-label">
                {pickLocale(locale, '1. Invocation Mode', '1. 调用方式')}
              </div>
              <div className="qs-seg-row" role="radiogroup" aria-label={pickLocale(locale, 'Invocation mode', '调用方式')}>
                {(
                  [
                    {
                      id: 'global' as const,
                      title: 'global',
                      subEn: 'Recommended · fastest cold start',
                      subZh: '推荐 · 最快冷启动',
                    },
                    {
                      id: 'npx' as const,
                      title: 'npx',
                      subEn: 'Zero global install',
                      subZh: '免全局安装即用',
                    },
                    {
                      id: 'local' as const,
                      title: 'local',
                      subEn: 'Local source ./dist/cli.js',
                      subZh: '本地源码构建产物',
                    },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={mode === item.id}
                    className={`qs-mode-btn ${mode === item.id ? 'is-active' : ''}`}
                    onClick={() => setMode(item.id)}
                  >
                    <span className="qs-mode-name mono">{item.title}</span>
                    <span className="qs-mode-sub">
                      {pickLocale(locale, item.subEn, item.subZh)}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Step 2: Target Harness */}
            <div className="qs-control-group">
              <div className="qs-group-label">
                {pickLocale(locale, '2. Target Harness', '2. 目标宿主 CLI')}
              </div>
              <div className="qs-pill-row" role="radiogroup" aria-label={pickLocale(locale, 'Target harness', '目标宿主')}>
                {targetOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={target === opt.id}
                    className={`qs-target-pill mono ${target === opt.id ? 'is-active' : ''}`}
                    onClick={() => setTarget(opt.id)}
                  >
                    {opt.glyph && (
                      <span style={{ color: opt.accent }} aria-hidden="true">
                        {opt.glyph}
                      </span>
                    )}
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* Step 3: Contextual Switches */}
            <div className="qs-control-group">
              <div className="qs-group-label">
                {pickLocale(locale, '3. Safety & Host Flags', '3. 安全选项与宿主参数')}
              </div>

              <div className="qs-switches">
                <button
                  type="button"
                  role="switch"
                  aria-checked={dryRun}
                  className={`qs-switch-chip ${dryRun ? 'is-on' : ''}`}
                  onClick={() => setDryRun((v) => !v)}
                >
                  <span className="qs-switch-dot" aria-hidden="true" />
                  <code className="mono">--dry-run</code>
                  <span className="qs-switch-desc">
                    {pickLocale(locale, 'Preview diff only', '仅演练 Diff')}
                  </span>
                </button>

                {target === 'claude' && (
                  <>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={claudeRefresh}
                      className={`qs-switch-chip ${claudeRefresh ? 'is-on' : ''}`}
                      onClick={() => setClaudeRefresh((v) => !v)}
                    >
                      <span className="qs-switch-dot" aria-hidden="true" />
                      <code className="mono">--refresh-interval 10</code>
                      <span className="qs-switch-desc">
                        {pickLocale(locale, '10s periodic poll', '10 秒定时刷新')}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={claudeHideVim}
                      className={`qs-switch-chip ${claudeHideVim ? 'is-on' : ''}`}
                      onClick={() => setClaudeHideVim((v) => !v)}
                    >
                      <span className="qs-switch-dot" aria-hidden="true" />
                      <code className="mono">--hide-vim-indicator</code>
                      <span className="qs-switch-desc">
                        {pickLocale(locale, 'Hide default Vim tag', '隐藏自带 Vim 指示')}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={claudeSyncHooks}
                      className={`qs-switch-chip ${claudeSyncHooks ? 'is-on' : ''}`}
                      onClick={() => setClaudeSyncHooks((v) => !v)}
                    >
                      <span className="qs-switch-dot" aria-hidden="true" />
                      <code className="mono">--sync-hooks</code>
                      <span className="qs-switch-desc">
                        {pickLocale(locale, 'Managed skills hooks', '同步受控 skills Hook')}
                      </span>
                    </button>
                  </>
                )}

                {target === 'agy' && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={agyStack}
                    className={`qs-switch-chip ${agyStack ? 'is-on' : ''}`}
                    onClick={() => setAgyStack((v) => !v)}
                  >
                    <span className="qs-switch-dot" aria-hidden="true" />
                    <code className="mono">--stack-with-default</code>
                    <span className="qs-switch-desc">
                      {pickLocale(locale, 'Stack with AGY default bar', '与默认状态栏堆叠展示')}
                    </span>
                  </button>
                )}

                {target === 'grok' && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={grokRefresh}
                    className={`qs-switch-chip ${grokRefresh ? 'is-on' : ''}`}
                    onClick={() => setGrokRefresh((v) => !v)}
                  >
                    <span className="qs-switch-dot" aria-hidden="true" />
                    <code className="mono">--refresh-interval 120</code>
                    <span className="qs-switch-desc">
                      {pickLocale(locale, 'Custom TOML interval', '自定义 TOML 刷新间隔')}
                    </span>
                  </button>
                )}

                {target === 'codex' && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={codexLegacy}
                    className={`qs-switch-chip ${codexLegacy ? 'is-on' : ''}`}
                    onClick={() => setCodexLegacy((v) => !v)}
                  >
                    <span className="qs-switch-dot" aria-hidden="true" />
                    <code className="mono">--codex-mode legacy</code>
                    <span className="qs-switch-desc">
                      {pickLocale(locale, 'Legacy built-in items', '映射至旧版内置项')}
                    </span>
                  </button>
                )}

                {target === 'pi' && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={piRefresh}
                    className={`qs-switch-chip ${piRefresh ? 'is-on' : ''}`}
                    onClick={() => setPiRefresh((v) => !v)}
                  >
                    <span className="qs-switch-dot" aria-hidden="true" />
                    <code className="mono">--refresh-interval 5</code>
                    <span className="qs-switch-desc">
                      {pickLocale(locale, 'Periodic footer refresh', '定时刷新扩展状态栏')}
                    </span>
                  </button>
                )}
              </div>

              {target === 'all' && (
                <div className="qs-quick-host-row">
                  <span className="qs-quick-host-lbl">
                    {pickLocale(locale, 'Host-specific flags:', '宿主专属参数快捷切换：')}
                  </span>
                  <div className="qs-quick-host-chips">
                    {HOST_QUICK_CHIPS.map((chip) => (
                      <button
                        key={chip.label}
                        type="button"
                        className="qs-quick-chip mono"
                        onClick={() => applyQuickHostChip(chip)}
                      >
                        {chip.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Live Formatted Command Output */}
            <div className="qs-terminal-box">
              <div className="qs-terminal-head">
                <span className="qs-terminal-prompt-lbl mono">
                  {pickLocale(locale, 'GENERATED COMMAND', '生成的安装命令')}
                </span>
                <button
                  type="button"
                  className={`btn btn-primary qs-copy-main ${copiedId === 'main' ? 'is-copied' : ''}`}
                  onClick={() => triggerCopy('main', builtCommand)}
                >
                  {copiedId === 'main'
                    ? pickLocale(locale, '✓ Copied', '✓ 已复制')
                    : pickLocale(locale, 'Copy Command', '复制命令')}
                </button>
              </div>
              <div className="qs-command-line mono">
                <span className="qs-dollar" aria-hidden="true">
                  $
                </span>
                <code>{builtCommand}</code>
              </div>
            </div>

            {/* Quick Verify Commands */}
            <div className="qs-verify-strip">
              <div className="qs-verify-title mono">
                {pickLocale(locale, 'VERIFY & DIAGNOSE', '验证、诊断与安全卸载')}
              </div>
              <div className="qs-verify-grid">
                {verifyCommands.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    className={`qs-verify-card ${copiedId === v.id ? 'is-copied' : ''}`}
                    onClick={() => triggerCopy(v.id, v.cmd)}
                  >
                    <div className="qs-verify-top">
                      <code className="qs-verify-cmd mono">{v.cmd}</code>
                      <span className="qs-mini-copy mono">
                        {copiedId === v.id
                          ? pickLocale(locale, '✓ Copied', '✓ 已复制')
                          : pickLocale(locale, 'Copy', '复制')}
                      </span>
                    </div>
                    <span className="qs-verify-desc">
                      {pickLocale(locale, v.descEn, v.descZh)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Right Companion Card: ccstatusline Migration & xsl1: Share Codes */}
          <aside className="card qs-migration">
            <div className="qs-card-head">
              <div>
                <span className="qs-kicker mono">
                  {pickLocale(locale, 'MIGRATION & PORTABILITY', '平滑迁移与紧凑分享')}
                </span>
                <h3 className="qs-card-title">
                  {pickLocale(
                    locale,
                    'ccstatusline v1–v4 & xsl1: Share Codes',
                    'ccstatusline v1–v4 迁移与 xsl1: 分享码',
                  )}
                </h3>
              </div>
              <span className="qs-code-badge mono">xsl1:</span>
            </div>

            <p className="qs-mig-body">
              {pickLocale(
                locale,
                'Coming from ccstatusline? xstatusline auto-detects v1–v4 JSON configs, folds supported non-OAuth widgets & display options cleanly, and opens a custom-command security review before writing.',
                '正在使用 ccstatusline？xstatusline 自动识别 v1–v4 配置文件并智能映射所有非 OAuth 组件与显示参数；导入时内置 custom-command 安全审查拦截。',
              )}
            </p>

            <div className="qs-mig-list">
              {migrationCommands.map((item) => (
                <div key={item.id} className="qs-mig-item">
                  <div className="qs-mig-item-head">
                    <span className="qs-mig-item-label">
                      {pickLocale(locale, item.labelEn, item.labelZh)}
                    </span>
                    <button
                      type="button"
                      className={`qs-inline-copy mono ${copiedId === item.id ? 'is-copied' : ''}`}
                      onClick={() => triggerCopy(item.id, item.cmd)}
                    >
                      {copiedId === item.id
                        ? pickLocale(locale, '✓ Copied', '✓ 已复制')
                        : pickLocale(locale, 'Copy', '复制')}
                    </button>
                  </div>
                  <div className="qs-mig-cmd mono">
                    <span className="qs-dollar" aria-hidden="true">
                      $
                    </span>
                    <code>{item.cmd}</code>
                  </div>
                </div>
              ))}
            </div>

            <div className="qs-mig-highlights">
              <div className="qs-mig-bullet">
                <span className="qs-mig-dot" aria-hidden="true" />
                <span>
                  {pickLocale(
                    locale,
                    'Supports files, system clipboard (--clipboard), stdin pipes, and TUI Replace All vs Merge modes.',
                    '支持本地文件、系统剪贴板（--clipboard）、管道 stdin 及 TUI 全量替换 / 合并导入。',
                  )}
                </span>
              </div>
              <div className="qs-mig-bullet">
                <span className="qs-mig-dot qs-mig-dot--amber" aria-hidden="true" />
                <span>
                  {pickLocale(
                    locale,
                    'Always creates a timestamped .bak backup and strips custom-command widgets on share with --strip-commands.',
                    '落盘自动创建时间戳 .bak 备份，分享前通过 --strip-commands 一键剥离 Shell 组件。',
                  )}
                </span>
              </div>
            </div>

            <a
              href="https://github.com/wanghao9610/xstatusline/discussions/1"
              target="_blank"
              rel="noopener noreferrer"
              className="qs-showcase-link"
            >
              <div>
                <div className="qs-showcase-title">
                  {pickLocale(locale, 'Browse Community Presets Showcase', '浏览社区配置与分享码展示区')}
                </div>
                <div className="qs-showcase-sub mono">
                  github.com/wanghao9610/xstatusline/discussions/1
                </div>
              </div>
              <span className="qs-showcase-arrow" aria-hidden="true">
                ↗
              </span>
            </a>
          </aside>
        </div>
      </div>

      {/* Subtle Floating Copy Toast */}
      {copiedId && (
        <div className="qs-toast mono" role="status" aria-live="polite">
          {pickLocale(locale, '✓ Copied command to clipboard', '✓ 已复制命令到剪贴板')}
        </div>
      )}
    </section>
  );
}
