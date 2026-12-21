/**
 * Agent activity: everything the nodes report, as a chart of events over time and a searchable
 * timeline that shows a page at a time. Selecting a bar narrows the list to that stretch of time.
 */
import { useEffect, useMemo, useState } from 'react';
import { Pause, Play, Search, X } from 'lucide-react';
import { useMesh } from '../store.jsx';
import { useQueryParam } from '../router.js';
import { formatInt } from '../format.js';
import { Empty, Panel } from '../ui.jsx';
import { EVENT_GROUPS, EVENT_META, Timeline } from '../Timeline.jsx';
import { niceMax, segmentPath, useWidth } from '../viz.js';

const PAGE = 60;

// Fixed order: the colour follows the group, never its rank.
const SERIES = [
  { key: 'agents', label: 'Agent reasoning', color: 'var(--viz-1)' },
  { key: 'workflow', label: 'Workflow', color: 'var(--viz-2)' },
  { key: 'network', label: 'Network', color: 'var(--viz-3)' },
];

const SLOT_MINUTES = [5, 10, 15, 30, 60, 120, 180, 360, 720, 1440];
// Fewer, wider bars on a phone, so each one can be tapped.
const NARROW = '(max-width: 640px)';

function useNarrow() {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.(NARROW).matches));
  useEffect(() => {
    const mq = window.matchMedia?.(NARROW);
    if (!mq) return undefined;
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return narrow;
}

const locale = typeof navigator !== 'undefined' ? navigator.language : 'en';
const clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric' });
const longFmt = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function slotLabel(minutes) {
  if (minutes >= 1440) return 'day';
  if (minutes >= 60) return `${minutes / 60} hour${minutes === 60 ? '' : 's'}`;
  return `${minutes} minutes`;
}

/** Splits [oldest event, now] into at most `maxSlots` equal slots aligned to the local clock. */
function slotsFor(events, maxSlots, now = Date.now()) {
  if (!events.length) return { minutes: 60, slots: [] };
  const oldest = Math.min(...events.map((e) => Date.parse(e.ts)));
  const span = Math.max(now - oldest, 60_000);
  const minutes = SLOT_MINUTES.find((m) => span / (m * 60_000) <= maxSlots) ?? 1440;
  const size = minutes * 60_000;
  const first = new Date(oldest);
  if (minutes >= 1440) first.setHours(0, 0, 0, 0);
  else {
    first.setSeconds(0, 0);
    const offset = (first.getHours() * 60 + first.getMinutes()) % minutes;
    first.setMinutes(first.getMinutes() - offset);
  }
  const slots = [];
  for (let start = first.getTime(); start <= now; start += size) {
    slots.push({ start, end: start + size, agents: 0, workflow: 0, network: 0, total: 0 });
  }
  for (const e of events) {
    const t = Date.parse(e.ts);
    const i = Math.min(slots.length - 1, Math.floor((t - slots[0].start) / size));
    const group = EVENT_META[e.type]?.group ?? 'workflow';
    if (i >= 0) {
      slots[i][group] += 1;
      slots[i].total += 1;
    }
  }
  return { minutes, slots };
}

function rangeText(slot, minutes) {
  if (minutes >= 1440) return new Date(slot.start).toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' });
  return `${longFmt.format(slot.start)} – ${clock.format(slot.end)}`;
}

export function ActivityView() {
  const { activity, taskList, loadOlderActivity } = useMesh();
  const [group, setGroup] = useQueryParam('group', 'all');
  const [node, setNode] = useQueryParam('node', 'all');
  const [query, setQuery] = useQueryParam('q', '');
  const [at, setAt] = useQueryParam('at', '');
  const [paused, setPaused] = useState(null); // frozen copy while paused
  const [limit, setLimit] = useState(PAGE);
  const [olderState, setOlderState] = useState('idle');
  const [openedAt] = useState(() => new Date().toISOString());
  const source = paused ?? activity;
  const nodes = useMemo(() => [...new Set(activity.map((e) => e.node_id))].sort(), [activity]);
  const prompts = useMemo(() => Object.fromEntries(taskList.map((t) => [t.id, t.prompt.length > 60 ? `${t.prompt.slice(0, 59)}…` : t.prompt])), [taskList]);
  const fullPrompts = useMemo(() => Object.fromEntries(taskList.map((t) => [t.id, t.prompt])), [taskList]);

  // The chart follows the node and search filters and always shows every group, so the
  // proportions stay visible; the group filter only dims the other groups.
  const needle = query.trim().toLowerCase();
  const matches = (e) =>
    (node === 'all' || e.node_id === node) &&
    (!needle || `${e.message} ${EVENT_META[e.type]?.label ?? e.type} ${fullPrompts[e.task_id] ?? ''}`.toLowerCase().includes(needle));
  const charted = source.filter(matches);
  const narrow = useNarrow();
  const { minutes, slots } = useMemo(() => slotsFor(charted, narrow ? 24 : 48), [charted, narrow]);
  const range = at ? { start: Number(at), end: Number(at) + minutes * 60_000 } : null;
  const visible = charted.filter((e) => {
    if (group !== 'all' && EVENT_META[e.type]?.group !== group) return false;
    if (range) {
      const t = Date.parse(e.ts);
      if (t < range.start || t >= range.end) return false;
    }
    return true;
  });
  const shown = visible.slice(0, limit);
  const newWhilePaused = paused ? activity.length - paused.length : 0;
  const selectedSlot = range ? slots.find((s) => s.start === range.start) : null;

  async function older() {
    setOlderState('loading');
    try {
      const n = await loadOlderActivity();
      setOlderState(n ? 'idle' : 'end');
      setLimit((l) => l + PAGE);
    } catch {
      setOlderState('error');
    }
  }

  return (
    <>
      <div className="row activity-tools">
        <div className="filters" role="group" aria-label="Show events of">
          {EVENT_GROUPS.map((g) => (
            <button key={g.id} type="button" className="filter" aria-pressed={group === g.id} onClick={() => { setGroup(g.id); setLimit(PAGE); }}>
              {g.label}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <label className="search">
          <Search aria-hidden="true" />
          <span className="sr-only">Search events</span>
          <input
            type="search"
            className="input"
            name="q"
            autoComplete="off"
            placeholder="Search events…"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setLimit(PAGE); }}
          />
        </label>
        <label className="row tight">
          <span className="muted small">Node</span>
          <select className="select" name="node" value={node} onChange={(e) => setNode(e.target.value)} style={{ width: 'auto' }}>
            <option value="all">All nodes</option>
            {nodes.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button type="button" className="btn" onClick={() => setPaused(paused ? null : activity)} aria-pressed={Boolean(paused)}>
          {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
          {paused ? `Resume${newWhilePaused > 0 ? ` (${newWhilePaused} New)` : ''}` : 'Pause Live Feed'}
        </button>
      </div>

      <Panel
        title="Events over time"
        hint={charted.length ? `${formatInt(charted.length)} events loaded · one bar per ${slotLabel(minutes)}` : null}
      >
        {slots.length ? (
          <ActivityChart slots={slots} minutes={minutes} focus={group} selected={range?.start ?? null} onSelect={(s) => { setAt(s && s.start !== range?.start ? String(s.start) : ''); setLimit(PAGE); }} />
        ) : (
          <p className="muted">No events to chart.</p>
        )}
      </Panel>

      <Panel
        title="Timeline"
        hint={`${formatInt(visible.length)} event${visible.length === 1 ? '' : 's'}${paused ? ' · paused' : ' · updates live'}`}
        actions={
          selectedSlot ? (
            <button type="button" className="btn small" onClick={() => setAt('')}>
              <X aria-hidden="true" />
              {rangeText(selectedSlot, minutes)}
            </button>
          ) : null
        }
        flush
      >
        {visible.length === 0 ? (
          <Empty title="No events match">
            {needle || range || group !== 'all' || node !== 'all' ? 'Clear a filter to see more.' : 'Activity appears here as agents plan, check, hand off and replicate work.'}
          </Empty>
        ) : (
          <Timeline events={shown} taskPrompts={prompts} highlightSince={paused ? null : openedAt} dayHeadings />
        )}
        <div className="row timeline-more">
          {visible.length > limit ? (
            <button type="button" className="btn small" onClick={() => setLimit((l) => l + PAGE)}>
              Show {formatInt(Math.min(PAGE, visible.length - limit))} More
            </button>
          ) : (
            <button type="button" className="btn small" onClick={older} disabled={olderState === 'loading' || olderState === 'end' || Boolean(paused)}>
              {olderState === 'loading' ? 'Loading…' : olderState === 'end' ? 'No Older Events' : 'Load Older Events'}
            </button>
          )}
          <span className="muted small">
            Showing {formatInt(shown.length)} of {formatInt(visible.length)}
          </span>
          {olderState === 'error' && <span className="field-error">Could not load older events.</span>}
        </div>
      </Panel>
    </>
  );
}

function ActivityChart({ slots, minutes, focus, selected, onSelect }) {
  const [ref, width] = useWidth(720);
  const [active, setActive] = useState(null);
  const H = 192;
  const pad = { top: 22, right: 4, bottom: 26, left: 34 };
  const plotW = width - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const max = niceMax(Math.max(...slots.map((s) => s.total)));
  const ticks = [0, 1, 2, 3, 4].map((i) => (max / 4) * i);
  const band = plotW / slots.length;
  const barW = Math.max(2, Math.min(28, band - Math.max(2, band * 0.25)));
  const y = (v) => pad.top + plotH - (v / max) * plotH;
  const labelEvery = Math.max(1, Math.ceil(slots.length / Math.max(2, Math.floor(plotW / 56))));
  const daily = minutes >= 1440;
  // Where a new day starts: a thin line and the day's name above the plot.
  const dayStarts = daily ? [] : slots.flatMap((s, i) => {
    const d = new Date(s.start);
    const prev = i ? new Date(slots[i - 1].start) : null;
    return !prev || prev.toDateString() !== d.toDateString() ? [{ i, label: dayFmt.format(d) }] : [];
  });
  const describe = (s) => `${rangeText(s, minutes)}: ${s.total} event${s.total === 1 ? '' : 's'}${s.total ? ` (${SERIES.map((k) => `${s[k.key]} ${k.label.toLowerCase()}`).join(', ')})` : ''}`;
  const hot = active !== null ? slots[active] : null;

  return (
    <div className="viz">
      <ul className="legend" aria-label="Groups">
        {SERIES.map((s) => (
          <li key={s.key} data-dim={focus !== 'all' && focus !== s.key}>
            <i style={{ background: s.color }} aria-hidden="true" />
            {s.label}
          </li>
        ))}
      </ul>
      <div className="viz-plot" ref={ref} onMouseLeave={() => setActive(null)}>
        <svg width={width} height={H} role="group" aria-label={`Events per ${slotLabel(minutes)}, by group. Select a bar to list only its events.`}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} className={t === 0 ? 'viz-axis' : 'viz-grid'} />
              <text x={pad.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="viz-tick">{formatInt(t)}</text>
            </g>
          ))}
          {dayStarts.map(({ i, label }, k) => {
            const x = pad.left + i * band;
            const next = dayStarts[k + 1]?.i ?? slots.length;
            const room = (next - i) * band;
            return (
              <g key={label}>
                {i > 0 && <line x1={x} x2={x} y1={pad.top - 14} y2={pad.top + plotH} className="viz-day" />}
                {room > 44 && <text x={x + (i > 0 ? 4 : 0)} y={pad.top - 6} className="viz-tick strong">{label}</text>}
              </g>
            );
          })}
          {slots.map((s, i) => {
            const x0 = pad.left + i * band;
            const x = x0 + (band - barW) / 2;
            const isSelected = selected === s.start;
            // Stack bottom-up in the fixed order, with a 2px surface gap between segments.
            let base = s.total ? y(0) : null;
            const topKey = [...SERIES].reverse().find((k) => s[k.key] > 0)?.key;
            const parts = SERIES.map((k) => {
              const v = s[k.key];
              if (!v) return null;
              const bottom = base;
              const top = Math.min(bottom - 1, bottom - (v / max) * plotH);
              base = top - 2;
              const d = segmentPath(x, top, barW, bottom, k.key === topKey);
              return d ? <path key={k.key} d={d} fill={k.color} className="viz-bar" data-dim={focus !== 'all' && focus !== k.key} /> : null;
            });
            return (
              <g key={s.start}>
                {isSelected && <rect x={x0} y={pad.top} width={band} height={plotH} className="viz-selected" rx="4" />}
                {parts}
                {i % labelEvery === 0 && (
                  <text x={x0 + band / 2} y={H - 8} textAnchor="middle" className={`viz-tick${isSelected ? ' strong' : ''}`}>
                    {daily ? dayFmt.format(s.start) : clock.format(s.start)}
                  </text>
                )}
                <rect
                  x={x0}
                  y={pad.top}
                  width={band}
                  height={plotH + pad.bottom}
                  className="viz-hit"
                  tabIndex={s.total ? 0 : undefined}
                  role={s.total ? 'button' : undefined}
                  aria-pressed={s.total ? isSelected : undefined}
                  aria-hidden={s.total ? undefined : true}
                  aria-label={s.total ? `${describe(s)}. ${isSelected ? 'Show all times again.' : 'List only these events.'}` : undefined}
                  onMouseEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                  onClick={() => s.total && onSelect(s)}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && s.total) {
                      e.preventDefault();
                      onSelect(s);
                    }
                  }}
                  style={{ cursor: s.total ? 'pointer' : 'default' }}
                />
              </g>
            );
          })}
        </svg>
        {hot && (
          <div className="viz-tip" style={{ left: Math.min(Math.max(pad.left + (active + 0.5) * band, 90), width - 90) }} aria-hidden="true">
            <span className="viz-tip-title">{rangeText(hot, minutes)}</span>
            <span className="viz-tip-row"><strong>{formatInt(hot.total)}</strong> event{hot.total === 1 ? '' : 's'}</span>
            {SERIES.map((k) => (
              <span key={k.key} className="viz-tip-row"><i style={{ background: k.color }} /><strong>{formatInt(hot[k.key])}</strong> {k.label.toLowerCase()}</span>
            ))}
          </div>
        )}
      </div>
      <details className="table-view">
        <summary>Show as a table</summary>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Time</th>{SERIES.map((k) => <th key={k.key} className="num">{k.label}</th>)}<th className="num">Total</th></tr>
            </thead>
            <tbody>
              {slots.filter((s) => s.total).reverse().map((s) => (
                <tr key={s.start}>
                  <td>{rangeText(s, minutes)}</td>
                  {SERIES.map((k) => <td key={k.key} className="num">{formatInt(s[k.key])}</td>)}
                  <td className="num">{formatInt(s.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
