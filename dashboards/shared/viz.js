/** Small helpers shared by the dashboards' SVG charts. */
import { useEffect, useRef, useState } from 'react';

/** Width of an element, kept up to date; `fallback` until the first measurement. */
export function useWidth(fallback) {
  const ref = useRef(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(200, Math.floor(entry.contentRect.width))));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** A round axis maximum at or above `value` that splits into four even ticks. */
export function niceMax(value) {
  if (value <= 0) return 4;
  const step = 10 ** Math.floor(Math.log10(value / 4));
  const unit = [1, 2, 2.5, 5, 10].map((m) => m * step).find((s) => s * 4 >= value) ?? step * 10;
  return unit * 4;
}

/** Path of a bar with 4px rounded top corners, anchored to the baseline. */
export function barPath(x, top, width, bottom) {
  const h = bottom - top;
  if (h <= 0) return null;
  const r = Math.min(4, width / 2, h);
  return `M${x},${bottom}V${top + r}Q${x},${top} ${x + r},${top}H${x + width - r}Q${x + width},${top} ${x + width},${top + r}V${bottom}Z`;
}

/** A stacked segment: rounded only when it is the top of its stack. */
export function segmentPath(x, top, width, bottom, rounded) {
  if (bottom - top <= 0) return null;
  return rounded ? barPath(x, top, width, bottom) : `M${x},${bottom}V${top}H${x + width}V${bottom}Z`;
}
