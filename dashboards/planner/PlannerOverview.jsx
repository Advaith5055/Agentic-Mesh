import { useMemo } from 'react';
import { CircleCheck, Hand } from 'lucide-react';
import { useMesh } from '../shared/store.jsx';
import { href } from '../shared/router.js';
import { formatDuration, formatInt } from '../shared/format.js';
import { Empty, Loading, Panel, PeerStatus, Reading, RelativeTime, RiskLabel, ROLE_LABELS, StatusLabel } from '../shared/ui.jsx';
import { Timeline } from '../shared/Timeline.jsx';
import { TaskComposer } from '../shared/views/tasks.jsx';

const ACTIVE = ['QUEUED', 'PLANNED', 'APPROVED', 'EXECUTING'];

export function PlannerOverview() {
  const { loaded, taskList, activity, peers, status, model } = useMesh();
  const awaiting = useMemo(() => taskList.filter((t) => t.status === 'AWAITING_APPROVAL').sort((a, b) => (a.created_at < b.created_at ? -1 : 1)), [taskList]);
  const active = useMemo(() => taskList.filter((t) => ACTIVE.includes(t.status)), [taskList]);
  const planning = useMemo(() => {
    const ms = taskList.filter((t) => t.plan_source && t.model_latency_ms !== null).map((t) => ({ ms: t.model_latency_ms, source: t.plan_source }));
    const median = (arr) => {
      if (!arr.length) return null;
      const s = [...arr].sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)];
    };
    return {
      model: median(ms.filter((x) => x.source === 'model').map((x) => x.ms)),
      template: ms.filter((x) => x.source === 'template').length,
      modelCount: ms.filter((x) => x.source === 'model').length,
    };
  }, [taskList]);

  if (!loaded) return <Loading label="Connecting to the node…" />;
  const c = status?.counts;
  const done = c?.tasks.COMPLETED ?? 0;
  const stopped = (c?.tasks.FAILED ?? 0) + (c?.tasks.REJECTED ?? 0) + (c?.tasks.CANCELLED ?? 0);
  const online = peers.filter((p) => p.status === 'online');

  return (
    <div className="grid grid-main">
      <div className="stack">
        <TaskComposer />

        <Panel title="In progress" hint={active.length ? `${active.length} task${active.length === 1 ? '' : 's'}` : undefined} flush>
          {active.length === 0 ? (
            <Empty title="Nothing in progress">Planning and execution show up here while they run.</Empty>
          ) : (
            <ul className="list">
              {active.map((t) => (
                <li key={t.id}>
                  <a className="list-link" href={href(`/tasks/${t.id}`)}>
                    <span className="truncate">{t.prompt}</span>
                    <span className="meta"><StatusLabel status={t.status} />{t.executor_node && <span>on {t.executor_node}</span>}<RelativeTime iso={t.updated_at} /></span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Recent agent activity" actions={<a className="btn ghost small" href="#/activity">View All</a>} flush>
          {activity.length === 0 ? <Empty title="No activity yet" /> : <Timeline events={activity.slice(0, 8)} />}
        </Panel>
      </div>

      <div className="stack">
        <Panel title="Needs your decision" hint={awaiting.length ? `${awaiting.length} waiting` : undefined} flush>
          {awaiting.length === 0 ? (
            <Empty title="Nothing to approve" icon={CircleCheck}>Plans that change data wait here for a person.</Empty>
          ) : (
            <ul className="list">
              {awaiting.slice(0, 4).map((t) => (
                <li key={t.id}>
                  <a className="list-link" href={href('/approvals', { task: t.id })}>
                    <span className="clamp-2" style={{ fontWeight: 520 }}>{t.prompt}</span>
                    <span className="meta"><RiskLabel level={t.risk_level} /><span>{t.steps.length} steps</span><RelativeTime iso={t.planned_at} /></span>
                  </a>
                </li>
              ))}
              {awaiting.length > 4 && <li><a className="list-link" href="#/approvals"><span><Hand size={14} aria-hidden="true" /> {awaiting.length - 4} more in the approval queue</span></a></li>}
            </ul>
          )}
        </Panel>

        <section className="panel" aria-labelledby="summary-title">
          <div className="panel-head"><h2 id="summary-title">This node</h2><span className="hint" translate="no">{status?.name}{status?.name !== ROLE_LABELS[status?.role] ? ` · ${ROLE_LABELS[status?.role]}` : ''}</span></div>
          <div className="readings">
            <Reading label="Completed tasks" value={formatInt(done)} note={stopped ? `${formatInt(stopped)} failed, rejected or cancelled` : 'None stopped'} />
            <Reading label="Planning time" value={planning.model !== null ? formatDuration(planning.model) : '—'} note={planning.modelCount ? `Median of ${planning.modelCount} model plans; ${planning.template} from templates` : planning.template ? `${planning.template} plans from templates, no model calls yet` : 'No plans yet'} />
            <Reading label="Inventory" value={formatInt(c?.items)} unit="items" note={`${formatInt(c?.categories)} categories · ${formatInt(c?.suppliers)} suppliers`} />
            <Reading label="Ledger" value={formatInt(c?.ledger)} unit="entries" note={c?.conflictsOpen ? `${c.conflictsOpen} open conflicts` : 'No open conflicts'} />
          </div>
        </section>

        <Panel title="Local model" actions={<a className="btn ghost small" href="#/model">Details</a>}>
          {!model?.enabled ? (
            <p className="muted">This node does not run a model.</p>
          ) : (
            <dl className="facts">
              <dt>Model</dt><dd className="mono" translate="no">{model.model}</dd>
              <dt>State</dt>
              <dd>
                {model.available === null ? 'Checking…' : model.error ? <span className="field-error">{model.error}</span> : <span className="peer-status" data-p="online"><span className="dot" aria-hidden="true" />Ready</span>}
              </dd>
            </dl>
          )}
        </Panel>

        <Panel title="Mesh" hint={`${online.length} of ${peers.length} nodes online`} actions={<a className="btn ghost small" href="#/topology">Topology</a>} flush>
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
