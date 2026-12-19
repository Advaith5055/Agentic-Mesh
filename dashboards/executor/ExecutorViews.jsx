import { useMemo } from 'react';
import { CircleCheck, Hourglass } from 'lucide-react';
import { useLoader, useMesh } from '../shared/store.jsx';
import { href, useQueryParam } from '../shared/router.js';
import { durationBetween, formatDateTime, formatDuration, formatInt, formatNumber } from '../shared/format.js';
import { Empty, Loading, Panel, PeerStatus, Reading, RelativeTime, ROLE_LABELS, StatusLabel, STATUS_LABELS } from '../shared/ui.jsx';
import { Timeline } from '../shared/Timeline.jsx';
import { PlanSteps } from '../shared/views/tasks.jsx';

const EXECUTION_EVENTS = new Set(['EXECUTION_HANDOFF', 'EXECUTION_STARTED', 'TASK_COMPLETED', 'TASK_FAILED', 'GUARD_BLOCKED', 'AGENT_CHAT_MESSAGE', 'REPLICATION', 'CONFLICT']);

function useExecutions() {
  const { taskList, status } = useMesh();
  const self = status?.node_id;
  return useMemo(() => {
    const mine = taskList.filter((t) => t.executor_node === self);
    return {
      current: mine.filter((t) => ['APPROVED', 'EXECUTING'].includes(t.status)),
      finished: mine.filter((t) => ['COMPLETED', 'FAILED'].includes(t.status)).sort((a, b) => (a.completed_at < b.completed_at ? 1 : -1)),
      all: mine,
      incoming: taskList.filter((t) => t.status === 'AWAITING_APPROVAL'),
    };
  }, [taskList, self]);
}

export function ExecutorOverview() {
  const { loaded, status, activity, peers, api, ledgerVersion } = useMesh();
  const { current, finished, incoming } = useExecutions();
  const rep = useLoader(() => api.replication(), [api, ledgerVersion]);
  const self = status?.node_id;
  const events = useMemo(() => activity.filter((e) => e.node_id === self && EXECUTION_EVENTS.has(e.type)).slice(0, 10), [activity, self]);

  if (!loaded) return <Loading label="Connecting to the node…" />;
  const succeeded = finished.filter((t) => t.status === 'COMPLETED');
  const durations = succeeded.map((t) => durationBetween(t.started_at, t.completed_at)).filter((x) => x !== null).sort((a, b) => a - b);
  const median = durations.length ? durations[Math.floor(durations.length / 2)] : null;
  const r = rep.data;

  return (
    <div className="grid grid-main">
      <div className="stack">
        <Panel title="Current work" hint={current.length ? undefined : 'Idle'} flush>
          {current.length === 0 ? (
            <Empty title="No plan is executing" icon={Hourglass}>
              Approved plans from planner nodes run here in one transaction each.{incoming.length ? ` ${incoming.length} plan${incoming.length === 1 ? ' is' : 's are'} waiting for approval on a planner.` : ''}
            </Empty>
          ) : (
            current.map((t) => (
              <div key={t.id} style={{ borderTop: '1px solid var(--line)' }}>
                <a className="list-link" href={href(`/tasks/${t.id}`)}>
                  <span style={{ fontWeight: 540 }}>{t.prompt}</span>
                  <span className="meta"><StatusLabel status={t.status} /><span>from {t.origin_node}</span><span>approved by {t.decided_by}</span></span>
                </a>
                <PlanSteps task={t} />
              </div>
            ))
          )}
        </Panel>

        <Panel title="Completed on this node" actions={<a className="btn ghost small" href="#/executions">All Executions</a>} flush>
          {finished.length === 0 ? (
            <Empty title="Nothing executed yet" icon={CircleCheck} />
          ) : (
            <ul className="list">
              {finished.slice(0, 6).map((t) => (
                <li key={t.id}>
                  <a className="list-link" href={href(`/tasks/${t.id}`)}>
                    <span className="truncate">{t.prompt}</span>
                    <span className="meta">
                      <StatusLabel status={t.status} />
                      <span>{t.steps.length} step{t.steps.length === 1 ? '' : 's'}</span>
                      <span>{formatDuration(durationBetween(t.started_at, t.completed_at))}</span>
                      <RelativeTime iso={t.completed_at} />
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Execution log" actions={<a className="btn ghost small" href="#/activity">View All</a>} flush>
          {events.length === 0 ? <Empty title="No execution events yet" /> : <Timeline events={events} />}
        </Panel>
      </div>

      <div className="stack">
        <section className="panel" aria-labelledby="exec-summary">
          <div className="panel-head"><h2 id="exec-summary">This executor</h2>{status?.name !== 'Executor' && <span className="hint" translate="no">{status?.name}</span>}</div>
          <div className="readings">
            <Reading label="Plans committed" value={formatInt(succeeded.length)} note={finished.length - succeeded.length ? `${finished.length - succeeded.length} rolled back` : 'None rolled back'} />
            <Reading label="Execution time" value={median !== null ? formatNumber(median) : '—'} unit={median !== null ? 'ms' : ''} note={durations.length ? `Median of ${durations.length}, validation included` : 'No executions yet'} />
          </div>
        </section>

        <section className="panel" aria-labelledby="rep-summary">
          <div className="panel-head"><h2 id="rep-summary">Replication</h2><a className="btn ghost small" href="#/replication">Details</a></div>
          {!r ? (
            <Loading />
          ) : (
            <div className="readings">
              <Reading label="Ledger" value={formatInt(status?.counts.ledger)} unit="entries" />
              <Reading label="From peers" value={formatInt(r.outcomes.applied ?? 0)} note={r.latencyMs.p50 !== null ? `Median delay ${formatNumber(r.latencyMs.p50)} ms` : 'No remote writes yet'} />
              <Reading label="Held back" value={formatInt(r.holdback.length)} />
              <Reading label="Open conflicts" value={formatInt(r.conflicts.filter((c) => !c.resolved).length)} />
            </div>
          )}
        </section>

        <Panel title="Peers" hint={`${peers.filter((p) => p.status === 'online').length} of ${peers.length} online`} actions={<a className="btn ghost small" href="#/topology">Topology</a>} flush>
          <ul className="list">
            {peers.map((p) => (
              <li key={p.node_id} className="list-link" style={{ cursor: 'default' }}>
                <span className="row tight"><strong>{p.name}</strong><span className="muted">{[p.name !== ROLE_LABELS[p.role] && ROLE_LABELS[p.role], p.self && 'this node'].filter(Boolean).join(' · ')}</span></span>
                <span className="meta"><PeerStatus status={p.status} />{!p.self && <span>seen <RelativeTime iso={p.last_seen} /></span>}</span>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  );
}

export function ExecutionsView() {
  const { loaded } = useMesh();
  const { all } = useExecutions();
  const [status, setStatus] = useQueryParam('status', 'all');
  const counts = all.reduce((acc, t) => ({ ...acc, [t.status]: (acc[t.status] ?? 0) + 1 }), {});
  const visible = all.filter((t) => status === 'all' || t.status === status).sort((a, b) => ((a.started_at ?? a.updated_at) < (b.started_at ?? b.updated_at) ? 1 : -1));

  if (!loaded) return <Loading />;
  return (
    <>
      <div className="filters" role="group" aria-label="Filter by result">
        <button type="button" className="filter" aria-pressed={status === 'all'} onClick={() => setStatus('all')}>All <span className="n">{all.length}</span></button>
        {Object.keys(STATUS_LABELS).filter((s) => counts[s]).map((s) => (
          <button key={s} type="button" className="filter" aria-pressed={status === s} onClick={() => setStatus(s)}>{STATUS_LABELS[s]} <span className="n">{counts[s]}</span></button>
        ))}
      </div>
      <Panel title="Plans executed on this node" hint={`Showing ${visible.length} of ${all.length}`} flush>
        {visible.length === 0 ? (
          <Empty title="No executions">Approved plans handed to this node appear here with their result.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Request</th><th>Result</th><th className="num">Steps</th><th>Started</th><th className="num">Took</th><th>Planner</th><th>Approved by</th></tr></thead>
              <tbody>
                {visible.map((t) => (
                  <tr key={t.id}>
                    <td style={{ maxWidth: '28rem' }}><a href={href(`/tasks/${t.id}`)} className="clamp-2">{t.prompt}</a>{t.error && <span className="field-error small clamp-2">{t.error}</span>}</td>
                    <td><StatusLabel status={t.status} /></td>
                    <td className="num">{t.steps.length}</td>
                    <td className="nowrap tabular">{formatDateTime(t.started_at)}</td>
                    <td className="num">{formatDuration(durationBetween(t.started_at, t.completed_at))}</td>
                    <td translate="no">{t.origin_node}</td>
                    <td>{t.decided_by ?? '—'}</td>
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
