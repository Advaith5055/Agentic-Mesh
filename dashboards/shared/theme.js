/**
 * Colour theme: "system" follows the operating system; "light" and "dark" are fixed. The choice
 * is kept in this browser. The page reads `data-theme` on <html>, which index.html sets before
 * the first paint so there is no flash.
 */
import { useEffect, useState } from 'react';

const KEY = 'agentic-mesh.theme';
const query = '(prefers-color-scheme: dark)';
export const THEMES = ['system', 'light', 'dark'];

export function storedTheme() {
  try {
    const value = localStorage.getItem(KEY);
    return THEMES.includes(value) ? value : 'system';
  } catch {
    return 'system';
  }
}

function apply(choice) {
  const dark = choice === 'dark' || (choice === 'system' && window.matchMedia?.(query).matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  // Browser chrome follows the chosen theme, not only the system one.
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = dark ? '#0e1013' : '#f1f2f4';
}

export function useTheme() {
  const [theme, setThemeState] = useState(storedTheme);
  useEffect(() => {
    apply(theme);
    if (theme !== 'system') return undefined;
    const mq = window.matchMedia?.(query);
    const on = () => apply('system');
    mq?.addEventListener('change', on);
    return () => mq?.removeEventListener('change', on);
  }, [theme]);
  const setTheme = (next) => {
    try {
      localStorage.setItem(KEY, next);
    } catch {
      /* private mode: the choice lasts for this page only */
    }
    setThemeState(next);
  };
  return [theme, setTheme];
}
