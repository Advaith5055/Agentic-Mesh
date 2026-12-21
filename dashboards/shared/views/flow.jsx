/**
 * The mesh flow: where every request is right now, drawn as the path it takes through the mesh.
 * One line, five stations, each named after the node or agent that does the work there, with a
 * live count and the latest request at that station. It is the project's argument in one glance:
 * a model plans, two agents deliberate, a person decides, and every peer ends with the same data.
 */
import { useMemo } from 'react';
import { ArrowRight, Cpu, Database, Route, Server, ShieldCheck, Waypoints } from 'lucide-react';
import { useMesh } from '../store.jsx';
import { href } from '../router.js';
import { formatInt } from '../format.js';
import { Panel, PeerStatus, RelativeTime, ROLE_LABELS } from '../ui.jsx';

const STAGES = [
  { key: 'plan', label: 'Plan', statuses: ['QUEUED'] },
  { key: 'review', label: 'Agents review', statuses: ['PLANNED'] },
  { key: 'decide', label: 'A person decides', statuses: ['AWAITING_APPROVAL'] },
  { key: 'execute', label: 'Execute', statuses: ['APPROVED', 'EXECUTING'] },
  { key: 'replicate', label: 'Replicated', statuses: ['COMPLETED'] },
];

export function MeshFlow() {
  const { taskList, peers, status, agents } = useMesh();

  const byStage = useMemo(() => {
    const out = {};
    for (const stage of STAGES) {
      const list = taskList.filter((t) => stage.statuses.includes(t.status));
      const latest = [...list].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))[0] ?? null;
      out[stage.key] = { count: list.length, latest };
    }
    return out;
  }, [taskList]);

  const stopped = taskList.filter((t) => ['FAILED', 'REJECTED', 'CANCELLED'].includes(t.status)).length;

  // Who does the work at each station, from the live mesh.
  const all = [...(agents?.self ? [agents.self] : []), ...(agents?.peers ?? [])];
  const plannerAgent = all.find((a) => a.side === 'planning');
  const reviewerAgent = all.find((a) => a.side === 'reviewing');
  const plannerNode = peers.find((p) => ['planner', 'peer'].includes(p.role));
  const executorNode = peers.find((p) => ['executor', 'peer'].includes(p.role) && p.status === 'online') ?? peers.find((p) => p.role === 'executor');
  const online = peers.filter((p) => p.status === 'online').length;

  const nodeLabel = (n) => (n.node_id.toLowerCase() === n.role ? `the ${n.role} node` : `${ROLE_LABELS[n.role] ?? n.role} ${n.node_id}`);
  const who = {
    plan: plannerAgent ? `${plannerAgent.name} on ${plannerNode ? nodeLabel(plannerNode) : plannerAgent.node_id}` : plannerNode ? nodeLabel(plannerNode) : 'A planner node',
    review: plannerAgent && reviewerAgent ? `${plannerAgent.name} and ${reviewerAgent.name}` : 'Needs two agents online',
    decide: ['planner', 'peer'].includes(status?.role) ? 'You, on the approval page' : 'A person on the planner console',
    execute: executorNode ? `Commits on ${nodeLabel(executorNode)}` : 'An executor node',
    replicate: `Copied to ${online} of ${peers.length} ${peers.length === 1 ? 'node' : 'nodes'}`,
  };

  const decide = byStage.decide;
  const canDecide = ['planner', 'peer'].includes(status?.role);

  return (
    <section className="flow-panel" aria-labelledby="flow-title">
      <div className="flow-head">
        <h2 id="flow-title">Through the mesh</h2>
        <p className="secondary small">
          Every request takes this path. Counts are live.
          {stopped > 0 && (
            <> <a href="#/workflow">{formatInt(stopped)} stopped</a> along the way.</>
          )}
        </p>
        {decide.count > 0 && canDecide && (
          <a className="btn primary" href="#/approvals">
            Review {decide.count === 1 ? 'the Plan' : `${decide.count} Plans`} <ArrowRight aria-hidden="true" />
          </a>
        )}
      </div>
      <ol className="flow">
        {STAGES.map((stage, i) => {
          const { count, latest } = byStage[stage.key];
          const lit = count > 0;
          return (
            <li key={stage.key} className="flow-stage" data-lit={lit} data-key={stage.key}>
              <span className="flow-marker" aria-hidden="true">
                <span className="flow-dot" />
              </span>
              <div className="flow-body">
                <h3>{stage.label}</h3>
                <span className="flow-who small secondary" translate="no">{who[stage.key]}</span>
                <span className="flow-count">
                  <strong className="tabular">{formatInt(count)}</strong>
                  <span className="small secondary">{stage.key === 'replicate' ? (count === 1 ? 'request done' : 'requests done') : count === 1 ? 'request here' : 'requests here'}</span>
                </span>
                {latest ? (
                  <a className="flow-latest small" href={stage.key === 'decide' && canDecide ? href('/approvals', { task: latest.id }) : href(`/tasks/${latest.id}`)}>
                    <span className="clamp-2">{latest.prompt}</span>
                    <span className="muted"><RelativeTime iso={latest.updated_at} /></span>
                  </a>
                ) : (
                  <span className="flow-latest small muted">Nothing here now</span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

const ROLE_ICONS = { peer: Waypoints, router: Route, planner: Cpu, executor: Database, validator: ShieldCheck };

/** Every node in the mesh with its agent and what that agent is doing now. */
export function MeshNodesPanel() {
  const { peers, agentStates } = useMesh();
  return (
    <Panel
      title="Nodes and their agents"
      actions={<a className="btn ghost small" href="#/agents">Agent Mesh</a>}
      flush
    >
      <ul className="node-rows">
        {peers.map((p) => {
          const Icon = ROLE_ICONS[p.role] ?? Server;
          const thinking = (agentStates[p.node_id]?.state ?? p.agent?.state) === 'thinking';
          return (
            <li key={p.node_id} className="node-row" data-p={p.status}>
              <span className="glyph" aria-hidden="true"><Icon /></span>
              <span className="row tight" style={{ minWidth: 0 }}>
                <strong className="truncate" translate="no">{p.name}</strong>
                <span className="muted small">{[p.name !== ROLE_LABELS[p.role] && ROLE_LABELS[p.role], p.self && 'this node'].filter(Boolean).join(' · ')}</span>
              </span>
              <PeerStatus status={p.status} />
              <span className="agent-line" data-thinking={thinking}>
                {p.agent ? <>{p.agent.name} · {thinking ? 'thinking…' : p.agent.model ? `${p.agent.model}` : 'rules only'}</> : p.role === 'router' ? 'No agent: routers only relay' : 'No agent'}
                {!p.self && p.status !== 'online' && p.last_seen && <> · last seen <RelativeTime iso={p.last_seen} /></>}
              </span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
