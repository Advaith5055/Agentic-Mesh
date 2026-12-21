import { useMemo } from 'react';
import { useMesh } from '../shared/store.jsx';
import { formatDuration, formatInt } from '../shared/format.js';
import { Empty, Loading, Panel, Reading, ROLE_LABELS } from '../shared/ui.jsx';
import { Timeline } from '../shared/Timeline.jsx';
import { EXAMPLE_PROMPTS, TaskComposer } from '../shared/views/tasks.jsx';
import { exampleRequests, StockWatch, useInventory } from '../shared/views/data.jsx';
import { MeshFlow, MeshNodesPanel } from '../shared/views/flow.jsx';

export function PlannerOverview() {
  const { loaded, taskList, activity, status, model } = useMesh();
  const inventory = useInventory();
  const examples = useMemo(() => exampleRequests(inventory.data?.items, EXAMPLE_PROMPTS), [inventory.data]);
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

  return (
    <>
      <MeshFlow />
      <div className="grid grid-main">
        <div className="stack">
          <TaskComposer examples={examples} />
          <StockWatch inventory={inventory} />
          <Panel title="Recent agent activity" actions={<a className="btn ghost small" href="#/activity">View All</a>} flush>
            {activity.length === 0 ? <Empty title="No activity yet">Send a request to watch the planner, the agents and the executor work.</Empty> : <Timeline events={activity.slice(0, 8)} />}
          </Panel>
        </div>

        <div className="stack">
          <MeshNodesPanel />
          <section className="panel" aria-labelledby="summary-title">
            <div className="panel-head"><h2 id="summary-title">This node</h2><span className="hint" translate="no">{status?.name}{status?.name !== ROLE_LABELS[status?.role] ? ` · ${ROLE_LABELS[status?.role]}` : ''}</span></div>
            <div className="readings">
              <Reading label="Completed" value={formatInt(done)} unit={done === 1 ? 'task' : 'tasks'} note={stopped ? `${formatInt(stopped)} failed, rejected or cancelled` : 'None stopped'} />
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
        </div>
      </div>
    </>
  );
}
