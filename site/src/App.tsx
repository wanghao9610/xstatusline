import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { EngineeringBento } from './components/EngineeringBento';
import { Footer } from './components/Footer';
import { HarnessProtocols } from './components/HarnessProtocols';
import { HeroPlayground } from './components/HeroPlayground';
import { Navbar, type UiTheme } from './components/Navbar';
import { QuickStartBuilder } from './components/QuickStartBuilder';
import { TuiSpotlight } from './components/TuiSpotlight';
import { WidgetExplorer } from './components/WidgetExplorer';
import { detectInitialLocale, persistLocale, pickLocale, type Locale } from './data/i18n';
import { CURATED_PRESETS } from './data/presets';
import type { IconStyle, ThemeId } from './engine/preview-engine';

function detectInitialUiTheme(): UiTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.dataset.theme;
    if (attr === 'light' || attr === 'dark') {
      return attr;
    }
  }
  try {
    const saved = window.localStorage.getItem('xsl-theme');
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // Ignore storage access restrictions
  }
  return 'dark';
}

export function App(): JSX.Element {
  const [uiTheme, setUiTheme] = useState<UiTheme>(detectInitialUiTheme);
  const [locale, setLocale] = useState<Locale>(detectInitialLocale);
  const [activeThemeId, setActiveThemeId] = useState<ThemeId>(
    CURATED_PRESETS[0]?.config.theme ?? 'default',
  );
  const [activeIconStyle, setActiveIconStyle] = useState<IconStyle>(
    CURATED_PRESETS[0]?.config.iconStyle ?? 'none',
  );

  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = uiTheme;
    try {
      window.localStorage.setItem('xsl-theme', uiTheme);
    } catch {
      // Ignore storage access restrictions
    }
  }, [uiTheme]);

  useEffect(() => {
    document.documentElement.lang = locale;
    persistLocale(locale);
  }, [locale]);

  // Global `/` shortcut focuses the 75-Widget Explorer search box and scrolls smoothly
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) {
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

      event.preventDefault();
      const widgetsSection = document.getElementById('widgets');
      if (widgetsSection) {
        widgetsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      window.setTimeout(() => {
        searchInputRef.current?.focus({ preventScroll: true });
        searchInputRef.current?.select();
      }, 120);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleToggleUiTheme = useCallback(() => {
    setUiTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const handleSelectTheme = useCallback((nextTheme: ThemeId) => {
    setActiveThemeId(nextTheme);
  }, []);

  const handleSelectIconStyle = useCallback((nextStyle: IconStyle) => {
    setActiveIconStyle(nextStyle);
  }, []);

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">
        {pickLocale(locale, 'Skip to main content', '跳到主要内容')}
      </a>

      <Navbar
        locale={locale}
        onChangeLocale={setLocale}
        uiTheme={uiTheme}
        onToggleUiTheme={handleToggleUiTheme}
      />

      <main id="main-content">
        <HeroPlayground
          locale={locale}
          uiTheme={uiTheme}
          activeThemeId={activeThemeId}
          onSelectTheme={handleSelectTheme}
          activeIconStyle={activeIconStyle}
          onSelectIconStyle={handleSelectIconStyle}
        />

        <HarnessProtocols locale={locale} />

        <EngineeringBento
          locale={locale}
          activeThemeId={activeThemeId}
          onSelectTheme={handleSelectTheme}
        />

        <TuiSpotlight locale={locale} />

        <WidgetExplorer
          locale={locale}
          activeThemeId={activeThemeId}
          activeIconStyle={activeIconStyle}
          searchInputRef={searchInputRef}
        />

        <QuickStartBuilder locale={locale} />
      </main>

      <Footer locale={locale} />
    </div>
  );
}

export default App;
