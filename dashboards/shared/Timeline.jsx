import {
  CircleCheck, CircleX, Cpu, FileText, GitFork, Hand, ListTodo, MessageSquare, MessageSquarePlus,
  MessagesSquare, Network, Play, RefreshCw, Send, ShieldAlert, ShieldCheck, UserCheck, Wrench, Zap,
} from 'lucide-react';
import { formatDuration, formatTime } from './format.js';
import { href } from './router.js';
import { ROLE_LABELS } from './ui.jsx';
import { useMesh } from './store.jsx';

export const EVENT_META = {
  TASK_SUBMITTED: { icon: MessageSquarePlus, kind: 'submit', group: 'workflow', label: 'Request' },
  PLANNING_STARTED: { icon: ListTodo, kind: 'plan', group: 'workflow', label: 'Planning' },
  TEMPLATE_MATCH: { icon: Zap, kind: 'proposal', group: 'agents', label: 'Template' },
  MODEL_CALL: { icon: Cpu, kind: 'model', group: 'agents', label: 'Model call' },
  PLAN_REPAIR: { icon: Wrench, kind: 'repair', group: 'agents', label: 'Repair' },
  AGENT_PROPOSAL: { icon: FileText, kind: 'proposal', group: 'agents', label: 'Proposal' },
  AGENT_VERIFICATION: { icon: ShieldCheck, kind: 'verification', group: 'agents', label: 'Verification' },
  AGENT_CHAT_MESSAGE: { icon: MessageSquare, kind: 'chat', group: 'agents', label: 'Agent note' },
  AGENT_DIALOGUE: { icon: MessagesSquare, kind: 'dialogue', group: 'agents', label: 'Agent dialogue' },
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
export function Timeline({ events, ascending = false, linkTasks = true, highlightSince = null, taskPrompts = {}, dayHeadings = false }) {
  const { tasks } = useMesh();
  const list = ascending ? [...events].reverse() : events;
  const promptOf = (id) => {
    const text = taskPrompts[id] ?? tasks[id]?.prompt;
    return text && text.length > 60 ? `${text.slice(0, 59)}…` : text;
  };
  let lastDay = null;
  return (
    <ol className="timeline">
      {list.flatMap((event) => {
        const meta = EVENT_META[event.type] ?? { icon: MessageSquare, kind: 'chat', label: event.type };
        const Icon = meta.icon;
        const isNew = highlightSince && event.ts > highlightSince;
        const day = dayHeadings ? dayKey(event.ts) : null;
        const heading = dayHeadings && day !== lastDay ? (
          <li key={`day-${day}`} className="event-day">
            <h3>{dayName(event.ts)}</h3>
          </li>
        ) : null;
        lastDay = day;
        return [heading, (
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
                    {promptOf(event.task_id) ? `“${promptOf(event.task_id)}”` : `Task ${event.task_id.slice(0, 8)}`}
                  </a>
                )}
              </span>
              <span className="event-text">{event.message}</span>
              <EventExtra event={event} />
            </div>
          </li>
        )];
      })}
    </ol>
  );
}

const dayKey = (iso) => new Date(iso).toDateString();

/** "Today", "Yesterday", or the weekday and date. */
function dayName(iso) {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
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
  if (event.type === 'AGENT_DIALOGUE' && d.conversation_id) {
    return (
      <span className="extra">
        {d.content ? `“${d.content.length > 180 ? `${d.content.slice(0, 180)}…` : d.content}” · ` : ''}
        <a href={href('/agents', { c: d.conversation_id })}>Open conversation</a>
      </span>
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
