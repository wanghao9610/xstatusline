import type { CSSProperties, JSX } from 'react';
import { pickLocale, type Locale } from '../data/i18n';
import '../styles/sections-detail.css';

interface HarnessSpec {
  id: 'claude' | 'agy' | 'grok' | 'codex' | 'pi';
  glyph: string;
  name: string;
  alias: string;
  versionBadge?: string;
  accentVar: string;
  configPath: string;
  configPathNoteEn?: string;
  configPathNoteZh?: string;
  configKey: string;
  protocolBadgeEn: string;
  protocolBadgeZh: string;
  protocolHighlight?: boolean;
  highlightsEn: string[];
  highlightsZh: string[];
}

const HARNESS_SPECS: readonly HarnessSpec[] = [
  {
    id: 'claude',
    glyph: '✻',
    name: 'Claude Code',
    alias: 'claude',
    accentVar: 'var(--harness-claude)',
    configPath: '~/.claude/settings.json',
    configPathNoteEn: 'Honors $CLAUDE_CONFIG_DIR',
    configPathNoteZh: '遵循 $CLAUDE_CONFIG_DIR',
    configKey: 'statusLine + managed hooks',
    protocolBadgeEn: 'stdin JSON → ANSI + silent --hook',
    protocolBadgeZh: 'stdin JSON → ANSI + 静默 --hook',
    highlightsEn: [
      'Manages refreshInterval (1–60s) & hideVimModeIndicator',
      'Native prompt_cache TTL/miss causes & rate_limits (5h / 7d / spend)',
      'Opt-in _tag: "xstatusline-managed" skills hooks (--sync-hooks)',
      'Public status.claude.com health & zero OAuth token reads',
      '5-col Ink footer margin guard & live tmux/TTY width probe',
    ],
    highlightsZh: [
      '支持管理 refreshInterval（1–60 秒）与 hideVimModeIndicator',
      '原生解析 prompt_cache 温冷/失效原因与 rate_limits（5h/7d/支出）',
      '可选同步 _tag: "xstatusline-managed" skills Hook（--sync-hooks）',
      '公开 status.claude.com 状态监控，零 OAuth 凭证读取',
      '自动预留 5 列 Ink 底部边距并实时探测 tmux/TTY 宽度',
    ],
  },
  {
    id: 'agy',
    glyph: '✦',
    name: 'Antigravity CLI',
    alias: 'agy',
    accentVar: 'var(--harness-agy)',
    configPath: '~/.gemini/antigravity-cli/settings.json',
    configKey: 'statusLine { enabled: true, stack_with_default? }',
    protocolBadgeEn: 'stdin JSON → ANSI',
    protocolBadgeZh: 'stdin JSON → ANSI',
    highlightsEn: [
      'Manages stack_with_default (--[no-]stack-with-default)',
      'Native subagents, artifacts, background-tasks & pending-input',
      'Per-model model-quota, banked-resets & ai-credits telemetry',
      'cycle-mode (Auto / Plan / Accept Edits) & tool-confirmation alerts',
      'Native Mercurial (hg) VCS + symmetric 2-col inset guard',
    ],
    highlightsZh: [
      '支持管理 stack_with_default（--[no-]stack-with-default）',
      '原生支持 subagents、artifacts、background-tasks 与 pending-input',
      '支持多模型桶 model-quota、banked-resets 与 ai-credits 遥测',
      '原生支持 cycle-mode（Auto/Plan/Accept Edits）与工具审批告警',
      '支持 Mercurial (hg) 版本控制与对称 2 列水平边距校正',
    ],
  },
  {
    id: 'grok',
    glyph: '⊘',
    name: 'Grok CLI',
    alias: 'grok',
    accentVar: 'var(--harness-grok)',
    configPath: '~/.grok/config.toml',
    configPathNoteEn: 'Honors $GROK_HOME',
    configPathNoteZh: '遵循 $GROK_HOME',
    configKey: '[ui.status_line]',
    protocolBadgeEn: 'stdin JSON → ANSI',
    protocolBadgeZh: 'stdin JSON → ANSI',
    highlightsEn: [
      'Comment-preserving smol-toml edits with pre-write validation',
      'Official grok usage --json enrichment — zero auth.json reads',
      'Native turn-timer, git-root-dir, token-speed & cache-rate',
      'Strict 5-line & 1024-char ANSI-inclusive output cap guard',
      'Manages refresh_interval & session-delta speed fallback',
    ],
    highlightsZh: [
      '保留注释的 smol-toml 定点更新，落盘前严格语法校验',
      '仅通过官方 grok usage --json 补齐额度，绝不读取 auth.json',
      '原生支持 turn-timer、git-root-dir、token-speed 与 cache-rate',
      '严格遵守 5 行及单行 1024 字符（含 ANSI）安全上限',
      '支持管理 refresh_interval 与会话增量吞吐率估算',
    ],
  },
  {
    id: 'codex',
    glyph: '❖',
    name: 'Codex CLI',
    alias: 'codex',
    versionBadge: '>=0.173.0',
    accentVar: 'var(--harness-codex)',
    configPath: '~/.codex/config.toml',
    configKey: '[mcp_servers.xstatusline] + [tui] status_line_provider',
    protocolBadgeEn: 'Stdio MCP JSON-RPC 2.0 → UI Tree (<= 256 nodes)',
    protocolBadgeZh: 'Stdio MCP JSON-RPC 2.0 → 结构化 UI Tree (<= 256 节点)',
    protocolHighlight: true,
    highlightsEn: [
      'Built-in zero-dep MCP server: xstatusline mcp --harness codex',
      'Live settings.json hot-reload on next poll without restarting Codex',
      'Stateful per-thread session-clock, turn-timer, turn-count, compactions & EMA speed',
      'Per-pill OKLab gradient sampling strictly within 256-node tree cap',
      '--codex-mode legacy auto-maps layout to built-in tui.status_line',
    ],
    highlightsZh: [
      '内置零依赖 MCP 服务：xstatusline mcp --harness codex',
      '修改 settings.json 后自动热重载，无需重启 Codex 会话',
      '按 Thread 状态化追踪 session-clock、turn-timer、turn-count、压缩次数与 EMA 速率',
      '按胶囊采样 OKLab 渐变色，严格遵守 256 节点 UI Tree 上限',
      '--codex-mode legacy 自动映射当前布局至旧版内置 tui.status_line',
    ],
  },
  {
    id: 'pi',
    glyph: 'π',
    name: 'Pi CLI',
    alias: 'pi',
    accentVar: 'var(--harness-pi)',
    configPath: '~/.pi/agent/extensions/xstatusline.ts',
    configPathNoteEn: 'Honors $PI_CODING_AGENT_DIR',
    configPathNoteZh: '遵循 $PI_CODING_AGENT_DIR',
    configKey: 'ctx.ui.setFooter() managed extension',
    protocolBadgeEn: 'Pi Extension → stdin JSON → ANSI',
    protocolBadgeZh: 'Pi 扩展 → stdin JSON → ANSI',
    highlightsEn: [
      'Zero-dep managed extension auto-discovered by Pi (hot-reloadable via /reload)',
      'Async non-blocking footer bridge — never blocks TUI typing or streaming',
      'Native session totals, cache hit/TTL/misses, compactions, turn timer & token speed',
      'Preserves other Pi extensions’ ctx.ui.setStatus() texts & adds /xstatusline toggle',
      'Manages optional --refresh-interval (1–60s or off) with safe uninstall guard',
    ],
    highlightsZh: [
      '零依赖托管扩展，Pi 自动发现且支持 /reload 热重载',
      '异步非阻塞渲染桥接，绝不卡顿 TUI 输入或流式输出',
      '原生采集会话统计、缓存命中/TTL/失效、压缩次数、回合计时与输出速率',
      '保留其他 Pi 扩展的 ctx.ui.setStatus() 状态行，并内置 /xstatusline 开关命令',
      '支持管理 --refresh-interval（1–60 秒或关闭），卸载默认保护非托管扩展',
    ],
  },
];

export function HarnessProtocols({ locale }: { locale: Locale }): JSX.Element {
  return (
    <section id="harnesses" className="section hp-section">
      <div className="container">
        <div className="hp-header">
          <div className="section-eyebrow">
            {pickLocale(locale, '02 · NATIVE HARNESS PROTOCOLS', '02 · 多宿主原生协议适配')}
          </div>
          <h2 className="section-title">
            {pickLocale(locale, 'One config. Five native harnesses.', '一份配置，五大原生宿主。')}
          </h2>
          <p className="section-desc">
            {pickLocale(
              locale,
              'Author your layout once in a single JSON file. xstatusline adapts automatically to each host CLI’s stdin schema, TOML/JSON config format, width quirks, and native rendering transport.',
              '只需维护一份配置文件，xstatusline 即可自动适配各大终端 Coding Agent 的输入协议、JSON/TOML 配置格式、宽度约束与原生渲染通道。',
            )}
          </p>
        </div>

        {/* Visual Single-Config Fan-Out Hub */}
        <div className="hp-hub-wrap" aria-hidden="false">
          <div className="hp-hub-card">
            <div className="hp-hub-top">
              <span className="hp-hub-dot" aria-hidden="true" />
              <span className="hp-hub-label">
                {pickLocale(locale, 'SINGLE SOURCE OF TRUTH', '唯一配置源')}
              </span>
              <span className="hp-hub-meta mono">
                {pickLocale(locale, 'Zod v4 · Overrides · Hot-Reload', 'Zod v4 · 按宿主覆盖 · 热重载')}
              </span>
            </div>
            <div className="hp-hub-path mono">~/.config/xstatusline/settings.json</div>
          </div>

          <svg
            className="hp-fanout-svg"
            viewBox="0 0 1120 64"
            fill="none"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {/* Central trunk */}
            <path d="M560 0 V24" className="hp-bus-line hp-bus-trunk" />
            {/* Horizontal distribution bus */}
            <path d="M112 24 H1008" className="hp-bus-line" />
            {/* 5 branch drops to the 5 cards */}
            <path d="M112 24 V64" className="hp-bus-line hp-bus-claude" />
            <path d="M336 24 V64" className="hp-bus-line hp-bus-agy" />
            <path d="M560 24 V64" className="hp-bus-line hp-bus-grok" />
            <path d="M784 24 V64" className="hp-bus-line hp-bus-codex" />
            <path d="M1008 24 V64" className="hp-bus-line hp-bus-pi" />
            {/* Junction nodes */}
            <circle cx="112" cy="24" r="3" fill="var(--harness-claude)" />
            <circle cx="336" cy="24" r="3" fill="var(--harness-agy)" />
            <circle cx="560" cy="24" r="3.5" fill="var(--harness-grok)" />
            <circle cx="784" cy="24" r="3" fill="var(--harness-codex)" />
            <circle cx="1008" cy="24" r="3" fill="var(--harness-pi)" />
          </svg>
        </div>

        {/* 5 Native Harness Cards */}
        <div className="hp-grid">
          {HARNESS_SPECS.map((h) => {
            const highlights = pickLocale(locale, h.highlightsEn, h.highlightsZh);
            const pathNote = h.configPathNoteEn
              ? pickLocale(locale, h.configPathNoteEn, h.configPathNoteZh ?? h.configPathNoteEn)
              : null;

            return (
              <article
                key={h.id}
                className={`card hp-card hp-card--${h.id}`}
                style={{ '--hp-accent': h.accentVar } as CSSProperties}
              >
                <div className="hp-card-accent" aria-hidden="true" />

                <header className="hp-card-head">
                  <div className="hp-card-identity">
                    <span className="hp-glyph" aria-hidden="true">
                      {h.glyph}
                    </span>
                    <div>
                      <h3 className="hp-name">{h.name}</h3>
                      <div className="hp-alias-row">
                        <code className="hp-alias mono">{h.alias}</code>
                        {h.versionBadge && (
                          <span className="hp-version-badge mono">{h.versionBadge}</span>
                        )}
                      </div>
                    </div>
                  </div>
                </header>

                <div
                  className={`hp-protocol-pill mono ${
                    h.protocolHighlight ? 'hp-protocol-pill--mcp' : ''
                  }`}
                >
                  <span className="hp-protocol-dot" aria-hidden="true" />
                  <span>{pickLocale(locale, h.protocolBadgeEn, h.protocolBadgeZh)}</span>
                </div>

                <div className="hp-config-box">
                  <div className="hp-config-row">
                    <span className="hp-config-k">
                      {pickLocale(locale, 'Host File', '宿主配置')}
                    </span>
                    <code className="hp-config-v mono">{h.configPath}</code>
                  </div>
                  {pathNote && <div className="hp-config-note">{pathNote}</div>}
                  <div className="hp-config-row hp-config-row--key">
                    <span className="hp-config-k">
                      {pickLocale(locale, 'Section', '写入键')}
                    </span>
                    <code className="hp-config-v hp-config-v--muted mono">{h.configKey}</code>
                  </div>
                </div>

                <ul className="hp-highlights">
                  {highlights.map((item) => (
                    <li key={item} className="hp-highlight-item">
                      <span className="hp-bullet" aria-hidden="true" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </article>
            );
          })}
        </div>

        {/* Generic CLI Fallback & Multi-VCS Footer Bar */}
        <div className="hp-footer-bar">
          <div className="hp-generic-block">
            <span className="hp-generic-badge mono">▸ Generic CLI</span>
            <p className="hp-generic-copy">
              {pickLocale(
                locale,
                'Custom JSON-emitting agent CLI? Pipe stdin directly into ',
                '使用自定义 JSON 输出的 Agent CLI？直接通过管道接入 ',
              )}
              <code className="hp-inline-code mono">xstatusline --harness generic</code>
              {pickLocale(
                locale,
                ' with full overrides.generic customization.',
                '，同样支持完整的 overrides.generic 独立覆盖。',
              )}
            </p>
          </div>

          <div className="hp-vcs-strip" aria-label={pickLocale(locale, 'Supported VCS', '支持的版本控制系统')}>
            <span className="hp-vcs-label">{pickLocale(locale, 'FIRST-CLASS VCS', '多 VCS 原生支持')}</span>
            <div className="hp-vcs-pills">
              <span className="hp-vcs-pill mono">
                <span className="hp-vcs-dot hp-vcs-dot--git" aria-hidden="true" />
                Git <small>{pickLocale(locale, 'mtime-cached', 'mtime 缓存')}</small>
              </span>
              <span className="hp-vcs-pill mono">
                <span className="hp-vcs-dot hp-vcs-dot--jj" aria-hidden="true" />
                jj <small>--ignore-working-copy</small>
              </span>
              <span className="hp-vcs-pill mono">
                <span className="hp-vcs-dot hp-vcs-dot--hg" aria-hidden="true" />
                hg <small>{pickLocale(locale, 'Mercurial', 'Mercurial')}</small>
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
