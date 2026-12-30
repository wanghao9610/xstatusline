import type { JSX } from 'react';
import { pickLocale, type Locale } from '../data/i18n';
import '../styles/sections-detail.css';

const VERSION = typeof __XSL_VERSION__ !== 'undefined' ? __XSL_VERSION__ : '0.10.0';

export function Footer({ locale }: { locale: Locale }): JSX.Element {
  return (
    <footer className="ft-footer">
      <div className="container">
        <div className="ft-grid">
          {/* Brand Column */}
          <div className="ft-brand">
            <a href="#top" className="ft-logo" aria-label="xstatusline home">
              <svg
                className="ft-mark"
                width="24"
                height="24"
                viewBox="0 0 64 64"
                fill="none"
                aria-hidden="true"
              >
                <defs>
                  <linearGradient id="ft-x-grad" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="var(--accent-aurora-1)" />
                    <stop offset="50%" stopColor="var(--accent-aurora-2)" />
                    <stop offset="100%" stopColor="var(--accent-aurora-3)" />
                  </linearGradient>
                </defs>
                <g fill="url(#ft-x-grad)">
                  <rect x="4" y="4" width="11" height="11" rx="2.2" />
                  <rect x="49" y="4" width="11" height="11" rx="2.2" />
                  <rect x="15.25" y="15.25" width="11" height="11" rx="2.2" />
                  <rect x="37.75" y="15.25" width="11" height="11" rx="2.2" />
                  <rect x="26.5" y="26.5" width="11" height="11" rx="2.2" />
                  <rect x="15.25" y="37.75" width="11" height="11" rx="2.2" />
                  <rect x="37.75" y="37.75" width="11" height="11" rx="2.2" />
                  <rect x="4" y="49" width="11" height="11" rx="2.2" />
                  <rect x="49" y="49" width="11" height="11" rx="2.2" />
                </g>
              </svg>
              <span className="ft-brand-name">xstatusline</span>
              <span className="ft-version-pill mono">v{VERSION}</span>
            </a>

            <p className="ft-tagline">
              {pickLocale(
                locale,
                'One statusline studio for every terminal coding agent — Claude Code, Antigravity (agy), Grok CLI, Codex CLI & Pi CLI.',
                '一套配置，统一所有终端 Coding Agent 的状态栏 —— 原生适配 Claude Code、Antigravity (agy)、Grok CLI、Codex CLI 与 Pi CLI。',
              )}
            </p>

            <div className="ft-badges mono">
              <span className="ft-meta-pill">MIT License</span>
              <span className="ft-meta-pill">Node.js &gt;= 20</span>
              <span className="ft-meta-pill">Zero OAuth Reads</span>
            </div>
          </div>

          {/* Project Links */}
          <div className="ft-col">
            <h3 className="ft-col-title">
              {pickLocale(locale, 'Project', '项目生态')}
            </h3>
            <ul className="ft-links">
              <li>
                <a
                  href="https://github.com/wanghao9610/xstatusline"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  GitHub Repository
                </a>
              </li>
              <li>
                <a
                  href="https://github.com/wanghao9610/xstatusline/discussions/1"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {pickLocale(locale, 'Community Presets Showcase', '社区配置与分享码展示')}
                </a>
              </li>
              <li>
                <a
                  href="https://www.npmjs.com/package/xstatusline"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  npm Package
                </a>
              </li>
              <li>
                <a
                  href="https://github.com/wanghao9610/xstatusline/issues"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {pickLocale(locale, 'Issues & Feature Requests', '问题反馈与需求建议')}
                </a>
              </li>
            </ul>
          </div>

          {/* Docs & Governance */}
          <div className="ft-col">
            <h3 className="ft-col-title">
              {pickLocale(locale, 'Documentation', '文档与安全')}
            </h3>
            <ul className="ft-links">
              <li>
                <a
                  href="https://github.com/wanghao9610/xstatusline/blob/main/CHANGELOG.md"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {pickLocale(locale, 'Changelog', '更新日志 (Changelog)')}
                </a>
              </li>
              <li>
                <a
                  href="https://github.com/wanghao9610/xstatusline/blob/main/SECURITY.md"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {pickLocale(locale, 'Security Policy', '安全策略 (SECURITY.md)')}
                </a>
              </li>
              <li>
                <a
                  href="https://github.com/wanghao9610/xstatusline/blob/main/CONTRIBUTING.md"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {pickLocale(locale, 'Contributing Guide', '贡献指南')}
                </a>
              </li>
              <li>
                <a
                  href="https://github.com/wanghao9610/xstatusline/blob/main/LICENSE"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {pickLocale(locale, 'MIT License', 'MIT 开源协议')}
                </a>
              </li>
            </ul>
          </div>
        </div>

        <div className="ft-bottom">
          <div className="ft-bottom-left mono">
            <span>xstatusline (xsl)</span>
            <span aria-hidden="true">·</span>
            <span>
              {pickLocale(
                locale,
                '76 Widgets · 11 Themes · 15 OKLab Gradients · <50ms Hot Path',
                '76 组件 · 11 主题 · 15 OKLab 渐变 · <50ms 热路径',
              )}
            </span>
          </div>
          <a href="#top" className="ft-back-top mono">
            {pickLocale(locale, '↑ Back to top', '↑ 返回顶部')}
          </a>
        </div>
      </div>
    </footer>
  );
}
