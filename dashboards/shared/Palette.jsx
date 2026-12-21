/**
 * Command palette (Ctrl+K or ⌘K): jump to a view, a request, an item or a conversation, or send
 * what was typed to the planner as a new request. A request sent here is planned and reviewed like
 * any other, and still waits for a person's approval before anything is written.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, Box, CornerDownLeft, MessagesSquare, Search, Send, SquareStack } from 'lucide-react';
import { useMesh } from './store.jsx';
import { href, navigate } from './router.js';
import { StatusLabel, useToast } from './ui.jsx';

const CAN_CREATE = ['planner', 'peer', 'router'];
export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const PALETTE_KEYS = isMac ? '⌘K' : 'Ctrl\u00a0K';

function matcher(query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return (text) => {
    const t = String(text ?? '').toLowerCase();
    return words.every((w) => t.includes(w));
  };
}

export function Palette({ open, onClose, nav }) {
  const { api, status, taskList, conversationList: conversations, upsertTask } = useMesh();
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [items, setItems] = useState(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const returnTo = useRef(null);
  const listId = useId();
  const canCreate = CAN_CREATE.includes(status?.role);

  useEffect(() => {
    if (!open) return undefined;
    returnTo.current = document.activeElement;
    setQuery('');
    setActive(0);
    inputRef.current?.focus();
    let live = true;
    api.inventory(null, null).then((d) => live && setItems(d.items ?? []), () => live && setItems([]));
    return () => {
      live = false;
      returnTo.current?.focus?.();
    };
  }, [open, api]);

  const results = useMemo(() => {
    if (!open) return [];
    const q = query.trim();
    const match = matcher(q);
    const out = [];
    const views = nav.filter((n) => match(n.label));
    for (const n of views) out.push({ id: `view:${n.path}`, group: 'Go to', icon: n.icon, label: n.label, run: () => navigate(n.path) });
    if (q) {
      for (const t of taskList.filter((t) => match(t.prompt)).slice(0, 6)) {
        out.push({ id: `task:${t.id}`, group: 'Requests', icon: SquareStack, label: t.prompt, meta: <StatusLabel status={t.status} />, run: () => navigate(`/tasks/${t.id}`) });
      }
      for (const i of (items ?? []).filter((i) => match(`${i.name} ${i.sku} ${i.category ?? ''}`)).slice(0, 6)) {
        out.push({ id: `item:${i.id}`, group: 'Items', icon: Box, label: i.name, meta: <span className="muted tabular">{i.sku} · {i.stock} in stock</span>, run: () => { window.location.hash = href('/data', { row: `items:${i.id}` }); } });
      }
      for (const c of (conversations ?? []).filter((c) => match(c.topic)).slice(0, 4)) {
        out.push({ id: `conv:${c.id}`, group: 'Conversations', icon: MessagesSquare, label: c.topic, run: () => navigate('/agents', { c: c.id }) });
      }
      if (canCreate && q.length >= 4) {
        out.push({ id: 'send', group: 'New request', icon: Send, label: `Send “${q}” to the planner`, meta: <span className="muted">Planned, reviewed, then waits for approval</span>, run: () => send(q) });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, nav, taskList, items, conversations, canCreate]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  async function send(text) {
    setBusy(true);
    try {
      const result = await api.createTask(text);
      if (result.routed) toast(`Sent to planner ${result.target}.`);
      else {
        upsertTask(result.task);
        navigate(`/tasks/${result.task.id}`);
      }
      onClose();
    } catch (err) {
      toast(err.message, { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  }

  function choose(r) {
    if (!r || busy) return;
    if (r.id !== 'send') onClose();
    r.run();
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (results.length ? (a + 1) % results.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (results.length ? (a - 1 + results.length) % results.length : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(results[active]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Tab') {
      e.preventDefault(); // focus stays in the palette
    }
  }

  if (!open) return null;
  let lastGroup = null;

  return (
    <div className="palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Jump to or send a request">
        <div className="palette-input">
          <Search aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            name="palette"
            role="combobox"
            aria-label={canCreate ? 'Search, or type a new request' : 'Search'}
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={results[active] ? `${listId}-${active}` : undefined}
            aria-autocomplete="list"
            autoComplete="off"
            spellCheck={false}
            placeholder={canCreate ? 'Search views, requests, items… or type a new request' : 'Search views, requests, items…'}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <kbd>Esc</kbd>
        </div>
        <ul className="palette-list" id={listId} role="listbox" ref={listRef} aria-label="Results">
          {results.length === 0 && (
            <li className="palette-empty" role="presentation">
              {items === null ? 'Loading…' : `Nothing matches “${query.trim()}”.`}
            </li>
          )}
          {results.flatMap((r, i) => {
            const Icon = r.icon ?? ArrowRight;
            const head = r.group !== lastGroup ? <li key={`g-${r.group}`} className="palette-group" role="presentation">{r.group}</li> : null;
            lastGroup = r.group;
            return [
              head,
              <li
                key={r.id}
                id={`${listId}-${i}`}
                data-index={i}
                role="option"
                aria-selected={i === active}
                className="palette-option"
                onMouseMove={() => setActive(i)}
                onClick={() => choose(r)}
              >
                <Icon aria-hidden="true" />
                <span className="palette-label">{r.label}</span>
                {r.meta && <span className="palette-meta small">{r.meta}</span>}
                {i === active && <CornerDownLeft className="palette-enter" aria-hidden="true" />}
              </li>,
            ];
          })}
        </ul>
        <p className="palette-foot small muted">
          <span><kbd>↑</kbd> <kbd>↓</kbd> to move</span>
          <span><kbd>Enter</kbd> to open</span>
          {busy && <span>Sending…</span>}
        </p>
      </div>
    </div>
  );
}
