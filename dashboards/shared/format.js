/** Locale-aware formatting (Intl) used across both dashboards. */

const locale = typeof navigator !== 'undefined' ? navigator.languages?.[0] ?? navigator.language : 'en';

const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' });
const timeOnly = new Intl.DateTimeFormat(locale, { timeStyle: 'medium' });
const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
const integer = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 });

export const formatDateTime = (iso) => (iso ? dateTime.format(new Date(iso)) : '—');
export const formatTime = (iso) => (iso ? timeOnly.format(new Date(iso)) : '—');
export const formatInt = (n) => (n === null || n === undefined ? '—' : integer.format(n));
export const formatNumber = (n) => (n === null || n === undefined ? '—' : decimal.format(n));
export const formatPercent = (n) => (n === null || n === undefined ? '—' : percent.format(n));

export function formatRelative(iso, now = Date.now()) {
  if (!iso) return '—';
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const abs = Math.abs(seconds);
  // Past events only reach the dashboard; a small future offset is clock skew or a stale "now".
  if (seconds > 0 && seconds < 120) return 'just now';
  if (abs < 45) return 'just now';
  if (abs < 3600) return relative.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return relative.format(Math.round(seconds / 3600), 'hour');
  return relative.format(Math.round(seconds / 86400), 'day');
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1) return `${decimal.format(ms)} ms`;
  if (ms < 1000) return `${integer.format(ms)} ms`;
  if (ms < 60_000) return `${decimal.format(ms / 1000)} s`;
  return `${integer.format(Math.round(ms / 60_000))} min`;
}

export function formatBytes(bytes) {
  if (!bytes) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${decimal.format(v)} ${units[i]}`;
}

export const shortId = (id) => (id ? String(id).slice(0, 8) : '—');

export function durationBetween(a, b) {
  if (!a || !b) return null;
  return new Date(b).getTime() - new Date(a).getTime();
}
