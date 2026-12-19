/**
 * Tiny hash router: #/path?query. Hash routes keep deep links and filters in the URL and work
 * both on the Vite dev server and when a node serves the built files from /planner/ or /executor/.
 */
import { useCallback, useEffect, useState } from 'react';

function parse() {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  const [path, query = ''] = raw.split('?');
  return { path: path || '/', params: new URLSearchParams(query) };
}

export function useRoute() {
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    const onChange = () => setRoute(parse());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export function href(path, params) {
  const q = params ? new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString() : '';
  return `#${path}${q ? `?${q}` : ''}`;
}

export function navigate(path, params, { replace = false } = {}) {
  const target = href(path, params);
  if (replace) window.history.replaceState(null, '', target);
  else window.location.hash = target.slice(1);
  if (replace) window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** Reads and writes one query parameter of the current route. */
export function useQueryParam(name, fallback = '') {
  const { path, params } = useRoute();
  const value = params.get(name) ?? fallback;
  const set = useCallback(
    (next) => {
      const p = Object.fromEntries(params.entries());
      if (next === fallback || next === '' || next === null) delete p[name];
      else p[name] = next;
      navigate(path, p, { replace: true });
    },
    [path, params, name, fallback],
  );
  return [value, set];
}

/** Matches "/tasks/:id" style patterns; returns params or null. */
export function match(pattern, path) {
  const a = pattern.split('/').filter(Boolean);
  const b = path.split('/').filter(Boolean);
  if (a.length !== b.length) return null;
  const out = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(':')) out[a[i].slice(1)] = decodeURIComponent(b[i]);
    else if (a[i] !== b[i]) return null;
  }
  return out;
}
