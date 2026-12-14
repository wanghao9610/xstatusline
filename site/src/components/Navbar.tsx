import type { JSX } from 'react';
import { pickLocale, type Locale } from '../data/i18n';

export type UiTheme = 'dark' | 'light';

interface NavbarProps {
  locale: Locale;
  onChangeLocale: (next: Locale) => void;
  uiTheme: UiTheme;
  onToggleUiTheme: () => void;
}

const NAV_ITEMS = [
  { href: '#playground', en: 'Playground', zh: '体验台' },
  { href: '#harnesses', en: 'Harnesses', zh: '适配工具' },
  { href: '#engineering', en: 'Engine', zh: '工程架构' },
  { href: '#studio', en: 'Studio', zh: 'TUI' },
  { href: '#widgets', en: '75 Widgets', zh: '75 组件' },
  { href: '#quickstart', en: 'Quick Start', zh: '快速安装' },
] as const;

function BrandPixelXMark({ uiTheme }: { uiTheme: UiTheme }): JSX.Element {
  const isLight = uiTheme === 'light';
  return (
    <svg
      className="nav-brand-mark"
      viewBox="0 0 64 64"
      width="24"
      height="24"
      role="img"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="xsl-nav-x-grad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={isLight ? '#0287c2' : '#8eedff'} />
          <stop offset="50%" stopColor={isLight ? '#3b58e9' : '#38bdf8'} />
          <stop offset="100%" stopColor={isLight ? '#9837e3' : '#a78bfa'} />
        </linearGradient>
      </defs>
      <g fill="url(#xsl-nav-x-grad)">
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
  );
}

export function Navbar({
  locale,
  onChangeLocale,
  uiTheme,
  onToggleUiTheme,
}: NavbarProps): JSX.Element {
  const version = typeof __XSL_VERSION__ !== 'undefined' ? __XSL_VERSION__ : '1.4.2';

  return (
    <header className="site-navbar">
      <div className="container nav-inner">
        <a href="#top" className="nav-brand" aria-label="xstatusline home">
          <span className="nav-brand-icon-wrap">
            <BrandPixelXMark uiTheme={uiTheme} />
          </span>
          <span className="nav-brand-name">xstatusline</span>
          <span className="nav-version-pill mono">v{version}</span>
        </a>

        <nav className="nav-links" aria-label={pickLocale(locale, 'Primary navigation', '主导航')}>
          {NAV_ITEMS.map((item) => (
            <a key={item.href} href={item.href} className="nav-link">
              {pickLocale(locale, item.en, item.zh)}
            </a>
          ))}
        </nav>

        <div className="nav-actions">
          <div
            className="nav-locale-switch"
            role="group"
            aria-label={pickLocale(locale, 'Language switcher', '语言切换')}
          >
            <button
              type="button"
              className={`nav-locale-btn${locale === 'en' ? ' is-active' : ''}`}
              onClick={() => onChangeLocale('en')}
              aria-pressed={locale === 'en'}
            >
              EN
            </button>
            <button
              type="button"
              className={`nav-locale-btn${locale === 'zh-CN' ? ' is-active' : ''}`}
              onClick={() => onChangeLocale('zh-CN')}
              aria-pressed={locale === 'zh-CN'}
            >
              中文
            </button>
          </div>

          <button
            type="button"
            className="nav-icon-btn"
            onClick={onToggleUiTheme}
            aria-label={
              uiTheme === 'dark'
                ? pickLocale(locale, 'Switch to light mode', '切换到浅色模式')
                : pickLocale(locale, 'Switch to dark mode', '切换到深色模式')
            }
            title={
              uiTheme === 'dark'
                ? pickLocale(locale, 'Light mode', '浅色模式')
                : pickLocale(locale, 'Dark mode', '深色模式')
            }
          >
            {uiTheme === 'dark' ? (
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="4.5" />
                <path d="M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6" />
              </svg>
            ) : (
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M20.5 14.2A8.5 8.5 0 1 1 9.8 3.5a6.8 6.8 0 0 0 10.7 10.7Z" />
              </svg>
            )}
          </button>

          <a
            href="https://github.com/wanghao9610/xstatusline"
            target="_blank"
            rel="noopener noreferrer"
            className="nav-icon-btn nav-github-btn"
            aria-label="GitHub repository"
            title="GitHub"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 2C6.48 2 2 6.58 2 12.22c0 4.52 2.87 8.35 6.84 9.7.5.1.68-.22.68-.49 0-.24-.01-1.04-.01-1.88-2.78.62-3.37-1.21-3.37-1.21-.45-1.18-1.11-1.49-1.11-1.49-.91-.64.07-.62.07-.62 1 .07 1.53 1.05 1.53 1.05.89 1.56 2.34 1.11 2.91.85.09-.66.35-1.11.63-1.37-2.22-.26-4.56-1.14-4.56-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.27 2.75 1.05A9.36 9.36 0 0 1 12 6.84c.85 0 1.71.12 2.51.35 1.91-1.32 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9 0 1.37-.01 2.48-.01 2.82 0 .27.18.6.69.49A10.22 10.22 0 0 0 22 12.22C22 6.58 17.52 2 12 2Z" />
            </svg>
            <span className="nav-github-label">GitHub</span>
          </a>
        </div>
      </div>
    </header>
  );
}
