import {
  CircleCheck, CircleX, Cpu, FileText, GitFork, Hand, ListTodo, MessageSquare, MessageSquarePlus,
  Network, Play, RefreshCw, Send, ShieldAlert, ShieldCheck, UserCheck, Wrench, Zap,
} from 'lucide-react';
import { formatDuration, formatTime } from './format.js';
import { href } from './router.js';
import { ROLE_LABELS } from './ui.jsx';

export const EVENT_META = {
  TASK_SUBMITTED: { icon: MessageSquarePlus, kind: 'submit', group: 'workflow', label: 'Request' },
  PLANNING_STARTED: { icon: ListTodo, kind: 'plan', group: 'workflow', label: 'Planning' },
  TEMPLATE_MATCH: { icon: Zap, kind: 'proposal', group: 'agents', label: 'Template' },
  MODEL_CALL: { icon: Cpu, kind: 'model', group: 'agents', label: 'Model call' },
  PLAN_REPAIR: { icon: Wrench, kind: 'repair', group: 'agents', label: 'Repair' },
  AGENT_PROPOSAL: { icon: FileText, kind: 'proposal', group: 'agents', label: 'Proposal' },
  AGENT_VERIFICATION: { icon: ShieldCheck, kind: 'verification', group: 'agents', label: 'Verification' },
  AGENT_CHAT_MESSAGE: { icon: MessageSquare, kind: 'chat', group: 'agents', label: 'Agent note' },
  APPROVAL_REQUESTED: { icon: Hand, kind: 'decision', group: 'workflow', label: 'Approval needed' },
  DECISION: { icon: UserCheck, kind: 'decision', group: 'workflow', label: 'Decision' },
  EXECUTION_HANDOFF: { icon: Send, kind: 'execution', group: 'workflow', label: 'Handoff' },
  EXECUTION_STARTED: { icon: Play, kind: 'execution', group: 'workflow', label: 'Execution' },
  TASK_COMPLETED: { icon: CircleCheck, kind: 'done', group: 'workflow', label: 'Completed' },
  TASK_FAILED: { icon: CircleX, kind: 'failed', group: 'workflow', label: 'Failed' },
  GUARD_BLOCKED: { icon: ShieldAlert, kind: 'failed', group: 'workflow', label: 'Blocked' },
  REPLICATION: { icon: RefreshCw, kind: 'net', group: 'network', label: 'Replication' },
  CONFLICT: { icon: GitFork, kind: 'net', group: 'network', label: 'Conflict' },
  PEER: { icon: Network, kind: 'net', group: 'network', label: 'Peer' },
  MODEL_STATUS: { icon: Cpu, kind: 'model', group: 'agents', label: 'Model' },
};

export const EVENT_GROUPS = [
  { id: 'all', label: 'Everything' },
  { id: 'agents', label: 'Agent reasoning' },
  { id: 'workflow', label: 'Workflow' },
  { id: 'network', label: 'Network' },
];

/**
 * Readable activity timeline. Newest first unless `ascending`. Links to the task when the event
 * belongs to one and `linkTasks` is set.
 */
export function Timeline({ events, ascending = false, linkTasks = true, highlightSince = null, taskPrompts = {} }) {
  const list = ascending ? [...events].reverse() : events;
  return (
    <ol className="timeline">
      {list.map((event) => {
        const meta = EVENT_META[event.type] ?? { icon: MessageSquare, kind: 'chat', label: event.type };
        const Icon = meta.icon;
        const isNew = highlightSince && event.ts > highlightSince;
        return (
          <li key={event.id} className={`event${isNew ? ' event-new' : ''}`} data-kind={meta.kind} data-level={event.level}>
            <time dateTime={event.ts}>{formatTime(event.ts)}</time>
            <span className="icon" aria-hidden="true">
              <Icon />
            </span>
            <div className="body">
              <span className="who">
                <span>
                  <strong className="secondary" style={{ fontWeight: 600 }}>{meta.label}</strong> · <NodeName id={event.node_id} role={event.role} />
                </span>
                {linkTasks && event.task_id && (
                  <a href={href(`/tasks/${event.task_id}`)} className="truncate" style={{ maxWidth: '22rem' }}>
                    {taskPrompts[event.task_id] ? `“${taskPrompts[event.task_id]}”` : `Task ${event.task_id.slice(0, 8)}`}
                  </a>
                )}
              </span>
              <span className="msg">{event.message}</span>
              <EventExtra event={event} />
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function EventExtra({ event }) {
  const d = event.data;
  if (!d) return null;
  if (event.type === 'MODEL_CALL') {
    return (
      <>
        <span className="extra">
          {d.promptTokens ? `${d.promptTokens} prompt tokens · ` : ''}
          {d.context ? `context: ${d.context.categories} categories, ${d.context.items} of ${d.context.totalItems} items` : ''}
          {d.attempts > 1 ? ` · ${d.attempts} attempts` : ''}
        </span>
        {d.reply && (
          <details className="extra">
            <summary>Raw model output</summary>
            <pre className="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '.25rem 0 0' }}>{d.reply}</pre>
          </details>
        )}
      </>
    );
  }
  if (event.type === 'AGENT_VERIFICATION' && d.elapsedMs !== undefined) {
    return <span className="extra">Checked in {formatDuration(d.elapsedMs)} on a rolled-back savepoint</span>;
  }
  if (event.type === 'AGENT_PROPOSAL' && d.validationMs !== undefined) {
    return <span className="extra">Source: {d.source === 'template' ? 'template cache (no model)' : 'local model'}</span>;
  }
  return null;
}

/** "executor" with role executor reads as "Executor"; "lab-2" with role executor as "Executor lab-2". */
function NodeName({ id, role }) {
  const label = ROLE_LABELS[role] ?? role ?? '';
  if (!id) return label;
  if (String(id).toLowerCase() === String(label).toLowerCase()) return <span translate="no">{label}</span>;
  return (
    <>
      {label} <span translate="no">{id}</span>
    </>
  );
}
