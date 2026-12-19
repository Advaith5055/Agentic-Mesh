import { useEffect, useMemo, useState } from 'react';
import { Cpu, Database, GitFork, Pause, Play, RefreshCw, Route, Server, ShieldCheck, Waypoints } from 'lucide-react';
import { useLoader, useMesh } from '../store.jsx';
import { useQueryParam } from '../router.js';
import { formatBytes, formatDateTime, formatDuration, formatInt, formatNumber, formatPercent, formatTime, shortId } from '../format.js';
import { Empty, Loading, Notice, Panel, PeerStatus, Reading, RelativeTime, ROLE_LABELS, useToast } from '../ui.jsx';
import { EVENT_GROUPS, EVENT_META, Timeline } from '../Timeline.jsx';

// ================================================================ activity

export function ActivityView() {
  const { activity, taskList, loadOlderActivity } = useMesh();
  const [group, setGroup] = useQueryParam('group', 'all');
  const [node, setNode] = useQueryParam('node', 'all');
  const [paused, setPaused] = useState(null); // frozen copy while paused
  const [olderState, setOlderState] = useState('idle');
  const [openedAt] = useState(() => new Date().toISOString());
  const source = paused ?? activity;
  const nodes = useMemo(() => [...new Set(activity.map((e) => e.node_id))].sort(), [activity]);
  const prompts = useMemo(() => Object.fromEntries(taskList.map((t) => [t.id, t.prompt.length > 60 ? `${t.prompt.slice(0, 59)}…` : t.prompt])), [taskList]);
  const visible = source.filter((e) => (group === 'all' || EVENT_META[e.type]?.group === group) && (node === 'all' || e.node_id === node));
  const newWhilePaused = paused ? activity.length - paused.length : 0;

  async function older() {
    setOlderState('loading');
    try {
      const n = await loadOlderActivity();
      setOlderState(n ? 'idle' : 'end');
    } catch {
      setOlderState('error');
    }
  }

  return (
    <>
      <div className="row">
        <div className="filters" role="group" aria-label="Filter events">
          {EVENT_GROUPS.map((g) => (
            <button key={g.id} type="button" className="filter" aria-pressed={group === g.id} onClick={() => setGroup(g.id)}>
              {g.label}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <label className="row tight">
          <span className="muted small">Node</span>
          <select className="select" value={node} onChange={(e) => setNode(e.target.value)} style={{ width: 'auto' }}>
            <option value="all">All nodes</option>
            {nodes.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button type="button" className="btn" onClick={() => setPaused(paused ? null : activity)} aria-pressed={Boolean(paused)}>
          {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
          {paused ? `Resume${newWhilePaused > 0 ? ` (${newWhilePaused} new)` : ''}` : 'Pause Live Feed'}
        </button>
      </div>
      <Panel
        title="Agent activity across the mesh"
        hint={`${visible.length} event${visible.length === 1 ? '' : 's'} shown${paused ? ' · paused' : ' · updates live'}`}
        flush
      >
        {visible.length === 0 ? (
          <Empty title="No events match">Activity appears here as agents plan, verify, hand off and replicate work.</Empty>
        ) : (
          <Timeline events={visible} taskPrompts={prompts} highlightSince={paused ? null : openedAt} />
        )}
        <div className="row" style={{ padding: '.75rem 1.125rem 0' }}>
          <button type="button" className="btn small" onClick={older} disabled={olderState === 'loading' || olderState === 'end'}>
            {olderState === 'loading' ? 'Loading…' : olderState === 'end' ? 'No older events' : 'Load Older Events'}
          </button>
          {olderState === 'error' && <span className="field-error">Could not load older events.</span>}
        </div>
      </Panel>
    </>
  );
}

// ================================================================ topology

const ROLE_ICONS = { peer: Waypoints, router: Route, planner: Cpu, executor: Database, validator: ShieldCheck };

export function TopologyView() {
  const { peers, status } = useMesh();
  const [selectedId, setSelectedId] = useQueryParam('node', '');
  const nodes = peers;
  const selected = nodes.find((n) => n.node_id === selectedId) ?? nodes.find((n) => n.self);

  const layout = useMemo(() => {
    const W = 640;
    const H = 420;
    const r = nodes.length <= 1 ? 0 : Math.min(150, 70 + nodes.length * 18);
    const pos = {};
    nodes.forEach((n, i) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(nodes.length, 1);
      pos[n.node_id] = { x: W / 2 + r * Math.cos(angle), y: H / 2 + r * Math.sin(angle) };
    });
    const byPeerId = new Map(nodes.filter((n) => n.peer_id).map((n) => [n.peer_id, n]));
    const edges = new Map();
    for (const n of nodes) {
      for (const pid of n.connections ?? []) {
        const other = byPeerId.get(pid);
        if (!other || other.node_id === n.node_id) continue;
        const key = [n.node_id, other.node_id].sort().join('|');
        const healthy = n.status === 'online' && other.status === 'online';
        if (!edges.has(key) || healthy) edges.set(key, { a: n.node_id, b: other.node_id, healthy });
      }
    }
    return { W, H, pos, edges: [...edges.values()] };
  }, [nodes]);

  const counts = nodes.reduce((acc, n) => ({ ...acc, [n.status]: (acc[n.status] ?? 0) + 1 }), {});

  return (
    <div className="topology">
      <Panel
        title="Mesh topology"
        hint={`${nodes.length} node${nodes.length === 1 ? '' : 's'} · ${counts.online ?? 0} online${counts.reconnecting ? ` · ${counts.reconnecting} reconnecting` : ''}${counts.offline ? ` · ${counts.offline} offline` : ''}`}
      >
        {nodes.length <= 1 && (
          <Notice tone="info">
            No other nodes found yet. Peers on the same network appear automatically through mDNS; for other laptops add their address to <code>PEERS</code> (see the setup guide).
          </Notice>
        )}
        <svg className="topo-svg" viewBox={`0 0 ${layout.W} ${layout.H}`} role="group" aria-label="Nodes and their live connections">
          {layout.edges.map((e) => {
            const a = layout.pos[e.a];
            const b = layout.pos[e.b];
            return <line key={`${e.a}|${e.b}`} className="topo-edge" data-state={e.healthy ? 'ok' : 'degraded'} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />;
          })}
          {nodes.map((n) => {
            const p = layout.pos[n.node_id];
            const Icon = ROLE_ICONS[n.role] ?? Server;
            const pick = () => setSelectedId(n.node_id);
            return (
              <g
                key={n.node_id}
                className="topo-node"
                data-p={n.status}
                data-self={Boolean(n.self)}
                transform={`translate(${p.x} ${p.y})`}
                tabIndex={0}
                role="button"
                aria-pressed={selected?.node_id === n.node_id}
                aria-label={`${n.name}, ${ROLE_LABELS[n.role]}, ${n.status}${n.self ? ', this node' : ''}`}
                onClick={pick}
                onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), pick())}
              >
                <circle className="ring" r="30" />
                <g className="glyph"><Icon x={-11} y={-11} width={22} height={22} aria-hidden="true" /></g>
                <text className="name" y="50" textAnchor="middle">{n.name}{n.self ? ' (this node)' : ''}</text>
                <text className="role" y="66" textAnchor="middle">{ROLE_LABELS[n.role]} · {n.status}</text>
              </g>
            );
          })}
        </svg>
        <p className="muted small">Solid lines are live libp2p connections; dashed lines are connections to a node that is reconnecting or offline. Select a node for details.</p>
      </Panel>
      {selected && <NodeInspector node={selected} self={status} />}
      <Panel title="All nodes" flush className="topology-table" as="section">
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Node</th><th>Role</th><th>Status</th><th>Last seen</th><th className="num">Writes seen</th><th className="num">Held back</th><th>Model</th></tr></thead>
            <tbody>
              {nodes.map((n) => (
                <tr key={n.node_id}>
                  <td><button type="button" className="btn ghost small" onClick={() => setSelectedId(n.node_id)}>{n.name}{n.self ? ' (this node)' : ''}</button></td>
                  <td>{ROLE_LABELS[n.role]}</td>
                  <td><PeerStatus status={n.status} /></td>
                  <td>{n.self ? 'now' : <RelativeTime iso={n.last_seen} />}</td>
                  <td className="num">{formatInt(Object.values(n.clock ?? {}).reduce((a, b) => a + b, 0))}</td>
                  <td className="num">{formatInt(n.holdback ?? 0)}</td>
                  <td>{n.model ? modelLabel(n.model) : <span className="muted">none (role)</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}

const modelLabel = (m) => (m.available === false ? 'Ollama offline' : m.installed === false ? `${m.model} missing` : m.available ? `${m.model} ready` : `${m.model} (checking)`);

function NodeInspector({ node }) {
  return (
    <Panel title={node.name} hint={node.self ? 'This node' : undefined}>
      <dl className="facts">
        <dt>Role</dt><dd>{ROLE_LABELS[node.role]}</dd>
        <dt>Status</dt><dd><PeerStatus status={node.status} /></dd>
        {!node.self && <><dt>Last heartbeat</dt><dd><RelativeTime iso={node.last_seen} /></dd></>}
        {node.uptimeS !== undefined && node.uptimeS !== null && <><dt>Uptime</dt><dd className="tabular">{formatDuration(node.uptimeS * 1000)}</dd></>}
        <dt>Node id</dt><dd className="mono" translate="no">{node.node_id}</dd>
        <dt>API</dt><dd className="break">{node.api_url ? <a href={node.api_url + '/api/status'} target="_blank" rel="noreferrer">{node.api_url}</a> : '—'}</dd>
        <dt>Peer id</dt><dd className="mono break" translate="no">{node.peer_id ?? '—'}</dd>
        <dt>Connections</dt><dd className="tabular">{formatInt(node.connections?.length ?? 0)}</dd>
        <dt>Vector clock</dt>
        <dd className="mono">{Object.keys(node.clock ?? {}).length ? Object.entries(node.clock).map(([k, v]) => `${k}: ${v}`).join(', ') : 'no writes yet'}</dd>
        {node.counts?.items !== undefined && <><dt>Data</dt><dd className="tabular">{formatInt(node.counts.items)} items, {formatInt(node.counts.categories)} categories, {formatInt(node.counts.ledger)} ledger entries</dd></>}
        <dt>Model</dt><dd>{node.model ? modelLabel(node.model) : 'Runs no model'}</dd>
      </dl>
    </Panel>
  );
}

// ================================================================ data browser

const TABLE_COLUMNS = {
  items: [['name', 'Name'], ['sku', 'SKU'], ['category_name', 'Category'], ['price', 'Price', 'num'], ['stock', 'Stock', 'int'], ['created_at', 'Created', 'date']],
  categories: [['name', 'Name'], ['description', 'Description'], ['item_count', 'Items', 'int'], ['created_at', 'Created', 'date']],
  suppliers: [['name', 'Name'], ['contact_email', 'Email'], ['item_count', 'Items supplied', 'int'], ['created_at', 'Created', 'date']],
  item_suppliers: [['item_name', 'Item'], ['item_sku', 'SKU'], ['supplier_name', 'Supplier']],
};

export function DataView({ note }) {
  const { api, ledgerVersion } = useMesh();
  const [table, setTable] = useQueryParam('table', 'items');
  const [search, setSearch] = useQueryParam('search', '');
  const tables = useLoader(() => api.tables(), [api, ledgerVersion]);
  const rows = useLoader(() => api.rows(table, search), [api, table, search, ledgerVersion]);
  const columns = TABLE_COLUMNS[table] ?? [];

  return (
    <>
      {note && <Notice tone="info">{note}</Notice>}
      <div className="panel">
        <div className="tabs" role="tablist" aria-label="Tables" style={{ padding: '0 .75rem' }}>
          {(tables.data?.tables ?? Object.keys(TABLE_COLUMNS).map((name) => ({ name, label: name }))).map((t) => (
            <button key={t.name} type="button" role="tab" className="tab" aria-selected={table === t.name} onClick={() => setTable(t.name)}>
              {t.label} {t.rows !== undefined && <span className="muted tabular">{formatInt(t.rows)}</span>}
            </button>
          ))}
        </div>
        <div className="panel-body" style={{ paddingTop: '1rem' }}>
          <label className="row tight" style={{ maxWidth: '22rem', marginBottom: '.75rem' }}>
            <span className="sr-only">Search this table</span>
            <input className="input" type="search" name="search" autoComplete="off" placeholder="Search by name or SKU…" defaultValue={search} key={table} onChange={(e) => setSearch(e.target.value)} />
          </label>
          {rows.error && <Notice tone="bad">{rows.error.message}</Notice>}
          {!rows.data && rows.loading ? (
            <Loading />
          ) : rows.data?.rows.length === 0 ? (
            <Empty title={search ? 'No rows match your search' : 'This table is empty'}>{search ? 'Try a shorter search.' : 'Rows appear when a plan is executed or a peer replicates its changes here.'}</Empty>
          ) : (
            <>
              <p className="muted small" aria-live="polite">Showing {formatInt(rows.data?.rows.length ?? 0)} of {formatInt(rows.data?.total ?? 0)} rows</p>
              <div className="table-wrap">
                <table className="table">
                  <thead><tr>{columns.map(([key, label, type]) => <th key={key} className={type === 'num' || type === 'int' ? 'num' : undefined}>{label}</th>)}</tr></thead>
                  <tbody>
                    {rows.data?.rows.map((row) => (
                      <tr key={row.id ?? `${row.item_id}:${row.supplier_id}`}>
                        {columns.map(([key, , type]) => (
                          <td key={key} className={type === 'num' || type === 'int' ? 'num' : type === 'date' ? 'nowrap' : undefined}>
                            {type === 'num' ? formatNumber(row[key]) : type === 'int' ? formatInt(row[key]) : type === 'date' ? formatDateTime(row[key]) : row[key] ?? <span className="muted">—</span>}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

// ================================================================ model status

export function ModelView() {
  const { api, model: liveModel, peers } = useMesh();
  const toast = useToast();
  const { data, error, loading, reload } = useLoader(() => api.model(), [api, liveModel?.lastCheckedAt, liveModel?.available]);
  const [checking, setChecking] = useState(false);
  const status = data?.status;
  const stats = data?.stats;
  const meshModels = peers.filter((p) => !p.self && p.model);

  useEffect(() => {
    const t = setInterval(reload, 10_000);
    return () => clearInterval(t);
  }, [reload]);

  async function check() {
    setChecking(true);
    try {
      const r = await api.checkModel();
      toast(r.status.error ? r.status.error : `${r.status.model} is ready.`, { tone: r.status.error ? 'bad' : 'info' });
      reload();
    } catch (e) {
      toast(e.message, { tone: 'bad' });
    } finally {
      setChecking(false);
    }
  }

  if (!data && loading) return <Loading />;
  if (error && !data) return <Notice tone="bad">{error.message}</Notice>;

  return (
    <>
      {!status.enabled ? (
        <Notice tone="info">This node is an executor: it re-validates and commits approved plans and never calls a model. Model status of the planning nodes is shown below.</Notice>
      ) : status.error ? (
        <Notice tone="bad" action={<button type="button" className="btn small" onClick={check} disabled={checking}>{checking ? 'Checking…' : 'Check Again'}</button>}>
          <strong>The planner cannot use its model.</strong>
          <span>{status.error}</span>
        </Notice>
      ) : null}

      {status.enabled && (
        <section className="panel" aria-labelledby="model-title">
          <div className="panel-head">
            <h2 id="model-title">Configured model</h2>
            <span className="hint">Last checked <RelativeTime iso={status.lastCheckedAt} /></span>
            <button type="button" className="btn small" onClick={check} disabled={checking}>
              <RefreshCw aria-hidden="true" /> {checking ? 'Checking…' : 'Check Again'}
            </button>
          </div>
          <div className="panel-body">
            <dl className="facts">
              <dt>Model tag</dt><dd className="mono" translate="no">{status.model}</dd>
              <dt>Ollama</dt><dd>{status.available === null ? 'Not checked yet' : status.available ? `Reachable at ${status.host}${status.version ? ` (version ${status.version})` : ''}` : `Not reachable at ${status.host}`}</dd>
              <dt>Installed</dt><dd>{status.installed === null ? '—' : status.installed ? 'Yes' : `No — run ollama pull ${status.model}`}</dd>
              {status.modelDetails && <><dt>Details</dt><dd>{[status.modelDetails.parameterSize, status.modelDetails.quantization, formatBytes(status.modelDetails.size)].filter(Boolean).join(' · ')}</dd></>}
              <dt>Other local models</dt><dd className="break">{status.installedModels?.filter((m) => m !== status.model).join(', ') || 'none'}</dd>
            </dl>
          </div>
          <div className="readings">
            <Reading label="Model calls" value={formatInt(stats.totalCalls)} note={stats.totalCalls ? `${formatPercent(stats.successRate)} succeeded` : 'No calls yet'} />
            <Reading label="Median latency" value={stats.latencyMs.p50 !== null ? formatNumber(stats.latencyMs.p50 / 1000) : '—'} unit={stats.latencyMs.p50 !== null ? 's' : ''} note={stats.latencyMs.p95 !== null ? `95th percentile ${formatDuration(stats.latencyMs.p95)}` : 'Needs a successful call'} />
            <Reading label="Prompt size" value={formatInt(stats.avgPromptTokens)} unit={stats.avgPromptTokens ? 'tokens' : ''} note="Average per call" />
            <Reading label="Answer size" value={formatInt(stats.avgCompletionTokens)} unit={stats.avgCompletionTokens ? 'tokens' : ''} note="Average per call" />
            <Reading label="Throughput" value={stats.tokensPerSecond !== null ? formatNumber(stats.tokensPerSecond) : '—'} unit={stats.tokensPerSecond !== null ? 'tok/s' : ''} note="End to end, including prompt reading" />
          </div>
        </section>
      )}

      {status.enabled && (
        <Panel title="Recent model calls" flush>
          {stats.recent.length === 0 ? (
            <Empty title="No model calls yet">Requests that match a template skip the model; others call it once, plus at most one repair round.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Time</th><th>Purpose</th><th>Result</th><th className="num">Latency</th><th className="num">Prompt tokens</th><th className="num">Answer tokens</th><th>Task</th></tr></thead>
                <tbody>
                  {stats.recent.map((c, i) => (
                    <tr key={`${c.ts}-${i}`}>
                      <td className="nowrap tabular">{formatTime(c.ts)}</td>
                      <td>{c.purpose}{c.attempt > 1 ? ` (attempt ${c.attempt})` : ''}</td>
                      <td>{c.ok ? <span className="peer-status" data-p="online">OK</span> : <span className="field-error">{c.error}</span>}</td>
                      <td className="num">{formatDuration(c.latency_ms)}</td>
                      <td className="num">{formatInt(c.prompt_tokens)}</td>
                      <td className="num">{formatInt(c.completion_tokens)}</td>
                      <td>{c.task_id ? <a href={`#/tasks/${c.task_id}`} className="mono">{shortId(c.task_id)}</a> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}

      <Panel title="Models across the mesh" hint="From node heartbeats" flush>
        {meshModels.length === 0 ? (
          <Empty title="No other planning nodes online" />
        ) : (
          <ul className="list">
            {meshModels.map((p) => (
              <li key={p.node_id} className="list-link" style={{ cursor: 'default' }}>
                <span><strong>{p.name}</strong> <span className="muted">({ROLE_LABELS[p.role]})</span></span>
                <span className="meta"><PeerStatus status={p.status} /><span>{modelLabel(p.model)}</span>{p.model.error && <span>{p.model.error}</span>}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </>
  );
}

// ================================================================ replication

export function ReplicationView() {
  const { api, ledgerVersion, peers } = useMesh();
  const toast = useToast();
  const rep = useLoader(() => api.replication(), [api, ledgerVersion]);
  const ledger = useLoader(() => api.ledger(50), [api, ledgerVersion]);
  const [busy, setBusy] = useState(null);

  useEffect(() => {
    const t = setInterval(() => rep.reload(), 5000);
    return () => clearInterval(t);
  }, [rep.reload]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!rep.data && rep.loading) return <Loading />;
  if (!rep.data) return <Notice tone="bad">{rep.error?.message}</Notice>;
  const r = rep.data;

  // Compare clocks across nodes (from heartbeats) to show who is behind.
  const origins = [...new Set(peers.flatMap((p) => Object.keys(p.clock ?? {})))].sort();
  const max = Object.fromEntries(origins.map((o) => [o, Math.max(0, ...peers.map((p) => p.clock?.[o] ?? 0))]));
  const behind = (p) => origins.reduce((sum, o) => sum + (max[o] - (p.clock?.[o] ?? 0)), 0);

  async function sync() {
    setBusy('sync');
    try {
      await api.syncNow();
      toast('Asked peers for anything this node is missing.');
    } catch (e) {
      toast(e.message, { tone: 'bad' });
    } finally {
      setBusy(null);
    }
  }
  async function resolve(id) {
    setBusy(id);
    try {
      await api.resolveConflict(id, 'Reviewed; local row kept');
      toast('Conflict marked as reviewed.');
      rep.reload();
    } catch (e) {
      toast(e.message, { tone: 'bad' });
    } finally {
      setBusy(null);
    }
  }

  const openConflicts = r.conflicts.filter((c) => !c.resolved);

  return (
    <>
      <section className="panel" aria-labelledby="rep-title">
        <div className="panel-head">
          <h2 id="rep-title">Replication health</h2>
          <span className="hint">This node’s view, updated with every transaction</span>
          <button type="button" className="btn small" onClick={sync} disabled={busy === 'sync'}>
            <RefreshCw aria-hidden="true" /> {busy === 'sync' ? 'Requesting…' : 'Sync Now'}
          </button>
        </div>
        <div className="readings">
          <Reading label="Applied from peers" value={formatInt(r.outcomes.applied ?? 0)} note={`${formatInt(r.outcomes.conflict ?? 0)} rejected as conflicts`} />
          <Reading label="Held back" value={formatInt(r.holdback.length)} note={r.holdback.length ? 'Waiting for earlier writes' : 'Nothing waiting'} />
          <Reading label="Open conflicts" value={formatInt(openConflicts.length)} note={`${formatInt(r.conflicts.length)} recorded in total`} />
          <Reading label="Replication delay" value={r.latencyMs.p50 !== null ? formatNumber(r.latencyMs.p50) : '—'} unit={r.latencyMs.p50 !== null ? 'ms' : ''} note={r.latencyMs.samples ? `Median of ${r.latencyMs.samples}; p95 ${formatDuration(r.latencyMs.p95)}` : 'No remote writes yet'} />
        </div>
      </section>

      <div className="grid grid-2">
        <Panel title="Vector clocks" hint="Writes from each origin that every node has applied">
          {origins.length === 0 ? (
            <Empty title="No writes yet">Each committed write increments its origin’s counter. Counters appear here after the first change.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Node</th>{origins.map((o) => <th key={o} className="num" translate="no">{o}</th>)}<th className="num">Behind</th></tr></thead>
                <tbody>
                  {peers.map((p) => (
                    <tr key={p.node_id}>
                      <td>{p.name}{p.self ? ' (this node)' : ''} <PeerStatus status={p.status} /></td>
                      {origins.map((o) => <td key={o} className="num" style={(p.clock?.[o] ?? 0) < max[o] ? { color: 'var(--warn)', fontWeight: 600 } : undefined}>{formatInt(p.clock?.[o] ?? 0)}</td>)}
                      <td className="num">{behind(p) ? formatInt(behind(p)) : <span className="peer-status" data-p="online">in sync</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="muted small" style={{ marginTop: '.75rem' }}>Other nodes’ clocks come from their last heartbeat, so a node can look a few seconds behind while a write is in flight.</p>
        </Panel>

        <Panel title="Hold-back queue" hint="Causal delivery: a write waits until everything it depends on has arrived" flush>
          {r.holdback.length === 0 ? (
            <Empty title="Queue is empty" icon={Waypoints}>Out-of-order writes wait here briefly, then apply in order.</Empty>
          ) : (
            <ul className="list">
              {r.holdback.map((h) => (
                <li key={h.tx_id} className="list-link" style={{ cursor: 'default' }}>
                  <span>{h.operation} on {h.table} from <span translate="no">{h.origin}</span> (#{h.seq})</span>
                  <span className="meta">Waiting {formatDuration(h.waiting_ms)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <Panel title="Conflicts" hint="Concurrent writes that could not both be kept. This node kept its own row." flush>
        {r.conflicts.length === 0 ? (
          <Empty title="No conflicts" icon={GitFork}>Conflicts happen when two partitioned nodes create the same unique value, such as a SKU.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Detected</th><th>From</th><th>Change</th><th>Reason</th><th>Status</th></tr></thead>
              <tbody>
                {r.conflicts.map((c) => (
                  <tr key={c.id}>
                    <td className="nowrap tabular">{formatDateTime(c.detected_at)}</td>
                    <td translate="no">{c.peer_id}</td>
                    <td>{c.operation} {c.table_name}{c.row_data?.data?.name ? ` “${c.row_data.data.name}”` : ''}{c.row_data?.data?.sku ? ` (${c.row_data.data.sku})` : ''}</td>
                    <td className="break">{c.reason}</td>
                    <td>{c.resolved ? <span className="muted">Reviewed: {c.resolution}</span> : <button type="button" className="btn small" onClick={() => resolve(c.id)} disabled={busy === c.id}>{busy === c.id ? 'Saving…' : 'Mark Reviewed'}</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="Ledger" hint="Latest entries in this node’s append-only mesh_log" flush>
        {!ledger.data ? (
          <Loading />
        ) : ledger.data.entries.length === 0 ? (
          <Empty title="Ledger is empty" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th className="num">#</th><th>Applied</th><th>Origin</th><th>Change</th><th>Status</th><th>Clock</th><th>Transaction</th></tr></thead>
              <tbody>
                {ledger.data.entries.map((e) => (
                  <tr key={e.tx_id}>
                    <td className="num">{e.seq}</td>
                    <td className="nowrap tabular">{formatTime(e.applied_at)}</td>
                    <td translate="no">{e.origin}</td>
                    <td>{e.op.op} {e.op.table}{e.op.data?.name ? ` “${e.op.data.name}”` : ''}</td>
                    <td>{e.status === 'applied' ? <span className="peer-status" data-p="online">Applied</span> : <span className="peer-status" data-p="offline">Rejected</span>}</td>
                    <td className="mono small">{Object.entries(e.clock).map(([k, v]) => `${k}:${v}`).join(' ')}</td>
                    <td className="mono small" translate="no">{shortId(e.tx_id)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}
