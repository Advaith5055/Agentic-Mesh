import { useEffect, useMemo, useState } from 'react';
import { Cpu, Database, GitFork, RefreshCw, Route, Server, ShieldCheck, Waypoints } from 'lucide-react';
import { useLoader, useMesh } from '../store.jsx';
import { navigate, useQueryParam } from '../router.js';
import { niceMax, useWidth } from '../viz.js';
import { formatBytes, formatDateTime, formatDuration, formatInt, formatNumber, formatPercent, formatTime, shortId } from '../format.js';
import { Empty, Loading, Notice, Panel, PeerStatus, Reading, RelativeTime, ROLE_LABELS, useToast } from '../ui.jsx';
import { ConflictDialog } from './conflicts.jsx';
import { StoragePanel } from './storage.jsx';

// ================================================================ topology

const ROLE_ICONS = { peer: Waypoints, router: Route, planner: Cpu, executor: Database, validator: ShieldCheck };

export function TopologyView() {
  const { peers, status } = useMesh();
  const [selectedId, setSelectedId] = useQueryParam('node', '');
  const nodes = peers;
  const selected = nodes.find((n) => n.node_id === selectedId) ?? nodes.find((n) => n.self);

  const layout = useMemo(() => {
    const W = 640;
    const H = nodes.length <= 2 ? 300 : 420;
    const pos = {};
    if (nodes.length === 2) {
      // Two nodes face each other, like the two agents they carry.
      nodes.forEach((n, i) => { pos[n.node_id] = { x: i === 0 ? W * 0.22 : W * 0.78, y: H / 2 - 18 }; });
    } else {
      const r = nodes.length <= 1 ? 0 : Math.min(150, 70 + nodes.length * 18);
      nodes.forEach((n, i) => {
        const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(nodes.length, 1);
        pos[n.node_id] = { x: W / 2 + r * Math.cos(angle), y: H / 2 - 18 + r * Math.sin(angle) };
      });
    }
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
          <defs>
            <pattern id="topo-grid" width="24" height="24" patternUnits="userSpaceOnUse">
              <circle cx="1.5" cy="1.5" r="1.1" className="topo-grid-dot" />
            </pattern>
          </defs>
          <rect width={layout.W} height={layout.H} fill="url(#topo-grid)" rx="10" />
          {layout.edges.map((e) => {
            const a = layout.pos[e.a];
            const b = layout.pos[e.b];
            return (
              <g key={`${e.a}|${e.b}`}>
                <line className="topo-edge" data-state={e.healthy ? 'ok' : 'degraded'} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
                {e.healthy && <line className="topo-flow" x1={a.x} y1={a.y} x2={b.x} y2={b.y} />}
                {e.healthy && Math.abs(b.x - a.x) > 120 && layout.edges.length <= 3 && (
                  <text className="topo-edge-label" x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 12} textAnchor="middle">encrypted libp2p link</text>
                )}
              </g>
            );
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
                {n.self && <circle className="halo" r="48" />}
                <circle className="ring" r="38" />
                <g className="glyph"><Icon x={-14} y={-14} width={28} height={28} aria-hidden="true" /></g>
                <text className="name" y="64" textAnchor="middle">{n.name}{n.self ? ' (this node)' : ''}</text>
                <text className="role" y="82" textAnchor="middle">{ROLE_LABELS[n.role]} · {n.status}</text>
                {n.agent && <text className="agent" y="100" textAnchor="middle">agent {n.agent.name}</text>}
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
        <Notice tone="info">This node has no model configured. Its agent still reviews plans with rule-based replies, and it re-validates and commits approved plans as usual. Model status of the planning nodes is shown below.</Notice>
      ) : status.error ? (
        <Notice tone="bad" action={<button type="button" className="btn small" onClick={check} disabled={checking}>{checking ? 'Checking…' : 'Check Again'}</button>}>
          <strong>This node cannot use its model.</strong>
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

      {status.enabled && stats.recent.length > 1 && (
        <Panel title="How long each call took" hint={`Last ${stats.recent.length} calls on this node, oldest first`}>
          <LatencyChart calls={stats.recent} median={stats.latencyMs.p50} />
        </Panel>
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
                      <td>{(PURPOSES.find((p) => p.key === c.purpose) ?? { label: c.purpose }).label}{c.attempt > 1 ? ` (attempt ${c.attempt})` : ''}</td>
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
  const [ledgerTable, setLedgerTable] = useQueryParam('ltable', '');
  const [ledgerOp, setLedgerOp] = useQueryParam('lop', '');
  const [ledgerStatus, setLedgerStatus] = useQueryParam('lstatus', '');
  const [ledgerLimit, setLedgerLimit] = useState(25);
  const ledger = useLoader(
    () => api.ledger(ledgerLimit, { table: ledgerTable, op: ledgerOp, status: ledgerStatus }),
    [api, ledgerVersion, ledgerLimit, ledgerTable, ledgerOp, ledgerStatus],
  );
  const [busy, setBusy] = useState(null);
  const [conflictId, setConflictId] = useQueryParam('conflict', '');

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

      <ConflictDialog
        id={conflictId || null}
        onClose={() => setConflictId('')}
        onResolved={(message) => {
          toast(message);
          setConflictId('');
          rep.reload();
        }}
      />
      <Panel title="Conflicts" hint="Changes from another node that this node refused. Until one is resolved, the nodes differ for that row." flush>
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
                    <td>{c.resolved ? <span className="muted break">{c.resolution}</span> : <button type="button" className="btn small" onClick={() => setConflictId(c.id)}>Resolve…</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title="Ledger"
        hint={ledger.data ? `${formatInt(ledger.data.total)} ${ledgerTable || ledgerOp || ledgerStatus ? 'matching entries' : 'entries'} in this node’s append-only mesh_log` : null}
        flush
      >
        <div className="row ledger-filters">
          <label className="row tight">
            <span className="muted small">Table</span>
            <select className="select" name="ltable" value={ledgerTable} onChange={(e) => { setLedgerTable(e.target.value); setLedgerLimit(25); }}>
              <option value="">All tables</option>
              {LEDGER_TABLES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
          <label className="row tight">
            <span className="muted small">Change</span>
            <select className="select" name="lop" value={ledgerOp} onChange={(e) => { setLedgerOp(e.target.value); setLedgerLimit(25); }}>
              <option value="">Any</option>
              <option value="INSERT">Insert</option>
              <option value="UPDATE">Update</option>
              <option value="DELETE">Delete</option>
            </select>
          </label>
          <label className="row tight">
            <span className="muted small">Status</span>
            <select className="select" name="lstatus" value={ledgerStatus} onChange={(e) => { setLedgerStatus(e.target.value); setLedgerLimit(25); }}>
              <option value="">Any</option>
              <option value="applied">Applied</option>
              <option value="rejected">Rejected</option>
              <option value="superseded">Superseded</option>
            </select>
          </label>
        </div>
        {!ledger.data ? (
          <Loading />
        ) : ledger.data.entries.length === 0 ? (
          <Empty title={ledgerTable || ledgerOp || ledgerStatus ? 'No entries match' : 'Ledger is empty'} />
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
                    <td>{e.status === 'applied' ? <span className="peer-status" data-p="online">Applied</span> : e.status === 'superseded' ? <span className="muted">Superseded</span> : <span className="peer-status" data-p="offline">Rejected</span>}</td>
                    <td className="mono small">{Object.entries(e.clock).map(([k, v]) => `${k}:${v}`).join(' ')}</td>
                    <td className="mono small" translate="no">{shortId(e.tx_id)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {ledger.data && ledger.data.entries.length > 0 && (
          <div className="row timeline-more">
            {ledger.data.total > ledger.data.entries.length && ledgerLimit < 1000 && (
              <button type="button" className="btn small" onClick={() => setLedgerLimit((n) => Math.min(1000, n + 50))} disabled={ledger.loading}>
                {ledger.loading ? 'Loading…' : `Show ${formatInt(Math.min(50, ledger.data.total - ledger.data.entries.length))} More`}
              </button>
            )}
            <span className="muted small">Showing the latest {formatInt(ledger.data.entries.length)} of {formatInt(ledger.data.total)}</span>
          </div>
        )}
      </Panel>

      <StoragePanel />
    </>
  );
}

const LEDGER_TABLES = ['categories', 'items', 'suppliers', 'item_suppliers', 'stock_movements', 'purchase_orders'];

// ================================================================ model latency chart

// Fixed order: the colour follows the purpose, never its rank.
const PURPOSES = [
  { key: 'dialogue', label: 'Agent message', color: 'var(--viz-1)' },
  { key: 'plan', label: 'Plan', color: 'var(--viz-2)' },
  { key: 'plan-repair', label: 'Plan repair', color: 'var(--viz-3)' },
];
const OTHER_PURPOSE = { key: 'other', label: 'Other', color: 'var(--ink-3)' };

function LatencyChart({ calls, median }) {
  const [ref, width] = useWidth(720);
  const [active, setActive] = useState(null);
  const rows = [...calls].reverse(); // oldest first, left to right
  const purposeOf = (c) => PURPOSES.find((p) => p.key === c.purpose) ?? OTHER_PURPOSE;
  const present = [...PURPOSES, OTHER_PURPOSE].filter((p) => rows.some((c) => purposeOf(c) === p));
  const H = 220;
  const pad = { top: 12, right: 12, bottom: 26, left: 40 };
  const plotW = width - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const max = niceMax(Math.max(...rows.map((c) => c.latency_ms / 1000)));
  const ticks = [0, 1, 2, 3, 4].map((i) => (max / 4) * i);
  const step = plotW / rows.length;
  const x = (i) => pad.left + step * (i + 0.5);
  const y = (sec) => pad.top + plotH - (sec / max) * plotH;
  const hot = active !== null ? rows[active] : null;
  const describe = (c) => `${formatTime(c.ts)}, ${purposeOf(c).label.toLowerCase()}: ${formatDuration(c.latency_ms)}${c.prompt_tokens ? `, ${formatInt(c.prompt_tokens)} prompt tokens` : ''}${c.ok ? '' : ', failed'}`;

  return (
    <div className="viz">
      <ul className="legend" aria-label="Purpose">
        {present.map((p) => (
          <li key={p.key}><i style={{ background: p.color }} aria-hidden="true" />{p.label}</li>
        ))}
        {median !== null && <li><i className="legend-ref" aria-hidden="true" />Median {formatDuration(median)}</li>}
      </ul>
      <div className="viz-plot" ref={ref} onMouseLeave={() => setActive(null)}>
        <svg width={width} height={H} role="group" aria-label="Latency of each recent model call, oldest first, coloured by purpose">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} className={t === 0 ? 'viz-axis' : 'viz-grid'} />
              <text x={pad.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="viz-tick">{formatNumber(t)} s</text>
            </g>
          ))}
          {median !== null && <line x1={pad.left} x2={width - pad.right} y1={y(median / 1000)} y2={y(median / 1000)} className="viz-ref" />}
          <text x={pad.left} y={H - 8} className="viz-tick">{formatTime(rows[0].ts)}</text>
          <text x={width - pad.right} y={H - 8} textAnchor="end" className="viz-tick">{formatTime(rows.at(-1).ts)}</text>
          {hot && <line x1={x(active)} x2={x(active)} y1={pad.top} y2={pad.top + plotH} className="viz-cross" />}
          {rows.map((c, i) => {
            const p = purposeOf(c);
            return (
              <g key={`${c.ts}-${i}`}>
                <circle cx={x(i)} cy={y(c.latency_ms / 1000)} r={active === i ? 7 : 5.5} fill={c.ok ? p.color : 'var(--surface)'} stroke={c.ok ? 'var(--surface)' : p.color} strokeWidth="2" />
                <rect
                  x={x(i) - step / 2}
                  y={pad.top}
                  width={step}
                  height={plotH}
                  className="viz-hit"
                  tabIndex={0}
                  role={c.task_id ? 'link' : 'img'}
                  aria-label={`${describe(c)}${c.task_id ? '. Open the task.' : ''}`}
                  onMouseEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                  onClick={() => c.task_id && navigate(`/tasks/${c.task_id}`)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && c.task_id) navigate(`/tasks/${c.task_id}`);
                  }}
                  style={{ cursor: c.task_id ? 'pointer' : 'default' }}
                />
              </g>
            );
          })}
        </svg>
        {hot && (
          <div className="viz-tip" style={{ left: Math.min(Math.max(x(active), 90), width - 90) }} aria-hidden="true">
            <span className="viz-tip-title">{formatTime(hot.ts)} · {purposeOf(hot).label}</span>
            <span className="viz-tip-row"><i style={{ background: purposeOf(hot).color }} /><strong>{formatDuration(hot.latency_ms)}</strong>{hot.ok ? '' : ' · failed'}</span>
            {hot.prompt_tokens ? <span className="viz-tip-row"><strong>{formatInt(hot.prompt_tokens)}</strong> prompt tokens, <strong>{formatInt(hot.completion_tokens)}</strong> in the answer</span> : null}
          </div>
        )}
      </div>
      <p className="small muted" style={{ margin: 0 }}>{promptNote(rows)}The table below lists the same calls.</p>
    </div>
  );
}

/** A sentence comparing prompt sizes, from the calls shown; empty when one kind is missing. */
function promptNote(rows) {
  const avg = (key) => {
    const list = rows.filter((c) => c.purpose === key && c.prompt_tokens);
    return list.length ? list.reduce((n, c) => n + c.prompt_tokens, 0) / list.length : null;
  };
  const plan = avg('plan');
  const talk = avg('dialogue');
  if (!plan || !talk) return '';
  return `Plans send the inventory with the request: their prompts average ${formatInt(plan)} tokens here, against ${formatInt(talk)} for an agent message. `;
}
