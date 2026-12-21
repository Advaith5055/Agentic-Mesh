import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, CircleCheck, Search, Send } from 'lucide-react';
import { useMesh, useLoader } from '../store.jsx';
import { href, navigate, useQueryParam } from '../router.js';
import { formatDateTime, formatDuration, durationBetween, formatNumber, shortId } from '../format.js';
import { ConfirmDialog, Empty, Loading, Notice, Panel, RelativeTime, RiskLabel, StatusLabel, STATUS_LABELS, useToast } from '../ui.jsx';
import { Timeline } from '../Timeline.jsx';
import { AgentReviewPanel } from './agents.jsx';

const CAN_PLAN = ['planner', 'peer', 'router'];
const CAN_APPROVE = ['planner', 'peer'];

export const EXAMPLE_PROMPTS = [
  'Add a Bakery category with Sourdough Loaf (SKU BRD-01) at 3.75, 15 in stock',
  'Make all beverages 10% more expensive',
  'Set the stock of TEA-01 to 25',
  'Add supplier Leaf Traders with email hello@leaf.test and link it to green tea',
  'How many items are in each category?',
];

// ---------------------------------------------------------------- composer

export function TaskComposer({ compact = false, examples = EXAMPLE_PROMPTS }) {
  const { api, status, tasks, upsertTask } = useMesh();
  const toast = useToast();
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [submittedId, setSubmittedId] = useState(null);
  const inputRef = useRef(null);
  const role = status?.role;
  const allowed = !role || CAN_PLAN.includes(role);
  const submitted = submittedId ? tasks[submittedId] : null;

  async function submit(e) {
    e?.preventDefault();
    const text = prompt.trim();
    if (!text) {
      setError('Describe the change you want, for example one of the suggestions below.');
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.createTask(text);
      if (result.routed) {
        toast(`Sent to planner ${result.target}. It will appear on the board shortly.`);
      } else {
        upsertTask(result.task);
        setSubmittedId(result.task.id);
      }
      setPrompt('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-labelledby="composer-title">
      <form className="composer" onSubmit={submit} noValidate>
        <div className="row">
          <h2 id="composer-title">{compact ? 'New request' : 'What should change in the inventory?'}</h2>
        </div>
        <label className="field">
          <span className="sr-only">Request</span>
          <textarea
            ref={inputRef}
            className="textarea"
            name="prompt"
            autoComplete="off"
            maxLength={2000}
            value={prompt}
            disabled={!allowed}
            aria-invalid={Boolean(error)}
            aria-describedby="composer-help composer-error"
            placeholder="e.g. Add a Dairy category with Whole Milk (SKU MLK-01) at 1.20, 30 in stock…"
            onChange={(e) => {
              setPrompt(e.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(e);
            }}
          />
          <span id="composer-help" className="help">
            Write in plain language. The planner turns it into checked database steps, and nothing changes until someone approves them. Press Ctrl+Enter to send.
          </span>
          {error && (
            <span id="composer-error" className="field-error" role="alert">
              {error}
            </span>
          )}
        </label>
        {!allowed && <Notice tone="info">This is a {role} node; it cannot plan. Open the planner console to submit requests.</Notice>}
        <div className="row">
          <button type="submit" className="btn primary" disabled={!allowed || busy}>
            <Send aria-hidden="true" />
            {busy ? 'Sending…' : 'Send to Planner'}
          </button>
          <span className="muted small tabular">{prompt.length > 1500 ? `${prompt.length} / 2000` : ''}</span>
        </div>
        {!compact && (
          <div className="stack" style={{ gap: '.5rem' }}>
            <span className="muted small">Try one of these:</span>
            <div className="examples">
              {examples.map((p) => (
                <button key={p} type="button" className="example" onClick={() => { setPrompt(p); inputRef.current?.focus(); }}>
                  {p}
                </button>
              ))}
            </div>
          </div>
        )}
        <div aria-live="polite">
          {submitted && <SubmissionStatus task={submitted} />}
        </div>
      </form>
    </section>
  );
}

function SubmissionStatus({ task }) {
  const text = {
    QUEUED: 'Planning… the local model can take a few seconds.',
    PLANNED: 'Plan ready; checking risk.',
    AWAITING_APPROVAL: 'Plan ready for review.',
    COMPLETED: task.result?.readOnly ? 'Answered without changing any data.' : 'Done.',
    FAILED: task.error,
  }[task.status] ?? STATUS_LABELS[task.status];
  return (
    <Notice tone={task.status === 'FAILED' ? 'bad' : task.status === 'AWAITING_APPROVAL' ? 'warn' : task.status === 'COMPLETED' ? 'ok' : 'info'}
      action={<a className="btn small" href={href(task.status === 'AWAITING_APPROVAL' ? '/approvals' : `/tasks/${task.id}`, task.status === 'AWAITING_APPROVAL' ? { task: task.id } : undefined)}>{task.status === 'AWAITING_APPROVAL' ? 'Review Plan' : 'Open Task'}</a>}>
      <span className="row tight"><StatusLabel status={task.status} /></span>
      <span>{text}</span>
    </Notice>
  );
}

// ---------------------------------------------------------------- cards + board

export function TaskCard({ task }) {
  return (
    <a className="card" href={href(`/tasks/${task.id}`)}>
      <span className="prompt clamp-2">{task.prompt}</span>
      <span className="meta">
        <StatusLabel status={task.status} />
        {task.risk_level && <RiskLabel level={task.risk_level} />}
      </span>
      <span className="meta">
        {task.steps.length > 0 && <span>{task.steps.length} step{task.steps.length === 1 ? '' : 's'}</span>}
        <RelativeTime iso={task.updated_at} />
        <span translate="no">{task.origin_node}</span>
      </span>
    </a>
  );
}

const COLUMNS = [
  { id: 'planning', title: 'Planning', statuses: ['QUEUED', 'PLANNED'] },
  { id: 'approval', title: 'Needs approval', statuses: ['AWAITING_APPROVAL'] },
  { id: 'execution', title: 'Approved & executing', statuses: ['APPROVED', 'EXECUTING'] },
  { id: 'done', title: 'Completed', statuses: ['COMPLETED'] },
  { id: 'stopped', title: 'Stopped', statuses: ['FAILED', 'REJECTED', 'CANCELLED'] },
];

export function WorkflowBoard({ filterTasks = (t) => t, intro = null }) {
  const { taskList, loaded } = useMesh();
  const [status, setStatus] = useQueryParam('status', 'all');
  const [query, setQuery] = useQueryParam('q', '');
  const scoped = useMemo(() => filterTasks(taskList), [taskList, filterTasks]);
  const counts = useMemo(() => {
    const c = {};
    for (const t of scoped) c[t.status] = (c[t.status] ?? 0) + 1;
    return c;
  }, [scoped]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return scoped.filter(
      (t) => (status === 'all' || t.status === status) && (!q || t.prompt.toLowerCase().includes(q) || t.id.startsWith(q)),
    );
  }, [scoped, status, query]);

  if (!loaded) return <Loading />;

  return (
    <>
      {intro}
      <div className="row">
        <div className="filters" role="group" aria-label="Filter by status">
          <button type="button" className="filter" aria-pressed={status === 'all'} onClick={() => setStatus('all')}>
            All <span className="n">{scoped.length}</span>
          </button>
          {Object.keys(STATUS_LABELS)
            .filter((s) => counts[s])
            .map((s) => (
              <button key={s} type="button" className="filter" aria-pressed={status === s} onClick={() => setStatus(s)}>
                {STATUS_LABELS[s]} <span className="n">{counts[s]}</span>
              </button>
            ))}
        </div>
        <span className="spacer" />
        <label className="search-field">
          <Search size={16} aria-hidden="true" />
          <span className="sr-only">Search requests</span>
          <input className="input" type="search" name="q" autoComplete="off" placeholder="Search requests…" defaultValue={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      </div>
      <p className="muted small" aria-live="polite">
        Showing {visible.length} of {scoped.length} task{scoped.length === 1 ? '' : 's'}
        {status !== 'all' ? ` · status ${STATUS_LABELS[status]}` : ''}
        {query ? ` · matching “${query}”` : ''}
      </p>
      {scoped.length === 0 ? (
        <Panel>
          <Empty title="No tasks yet">Requests you send to the planner appear here as they move from planning to approval and execution.</Empty>
        </Panel>
      ) : (
        <div className="board">
          {COLUMNS.map((col) => {
            const items = visible.filter((t) => col.statuses.includes(t.status));
            return (
              <section key={col.id} className="column" aria-label={`${col.title}: ${items.length}`}>
                <div className="column-head">
                  <h2 style={{ fontSize: '.9375rem' }}>{col.title}</h2>
                  <span className="n">{items.length}</span>
                </div>
                <div className="column-body">
                  {items.length === 0 ? <p className="card-empty">Nothing here</p> : items.map((t) => <TaskCard key={t.id} task={t} />)}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- plan steps

const STEP_STATE = { pending: 'Pending', validated: 'Checked', applied: 'Applied', failed: 'Failed', rolled_back: 'Rolled back' };
const HIDDEN_COLUMNS = new Set(['id', 'created_at', 'category_id', 'item_id', 'supplier_id']);

export function PlanSteps({ task }) {
  if (!task.steps.length) {
    if (task.status === 'QUEUED') return <Loading label="The planner is working out the steps…" />;
    if (task.status === 'FAILED') return <Empty title="No plan">Planning stopped before a plan was ready, so nothing was changed. The reason is under Status.</Empty>;
    if (task.status === 'CANCELLED') return <Empty title="No plan">The task was cancelled before a plan was ready. Nothing was changed.</Empty>;
    return <Empty title="No data changes">{task.result?.summary ?? task.plan_summary ?? 'This request did not need any changes.'}</Empty>;
  }
  return (
    <ol className="steps">
      {task.steps.map((step) => (
        <li key={step.idx} className="step" data-op={step.operation}>
          <span className="what">{step.description}</span>
          <span className="step-state" data-s={step.status}>{STEP_STATE[step.status] ?? step.status}</span>
          <span className="op" style={{ gridColumn: '2 / -1' }}>
            <b>{step.operation}</b> on <span translate="no">{step.table}</span>
            {step.tx_id && <> · transaction <span className="mono" translate="no">{shortId(step.tx_id)}</span></>}
          </span>
          {step.operation === 'UPDATE' && step.before && (
            <span className="diff">
              {Object.entries(step.op.data).map(([col, value]) => (
                <span key={col}>
                  <span className="col">{col}: </span>
                  <span className="was">{fmt(step.before[col])}</span> <span aria-hidden="true">→</span>
                  <span className="sr-only"> becomes </span> <span className="now">{fmt(value)}</span>
                </span>
              ))}
            </span>
          )}
          {step.operation === 'INSERT' && (
            <span className="diff">
              {Object.entries(step.op.data).filter(([c]) => !HIDDEN_COLUMNS.has(c)).map(([col, value]) => (
                <span key={col}><span className="col">{col}: </span><span className="now">{fmt(value)}</span></span>
              ))}
            </span>
          )}
          {step.error && <span className="field-error" style={{ gridColumn: '2 / -1' }}>{step.error}</span>}
        </li>
      ))}
    </ol>
  );
}

const fmt = (v) => (v === null || v === undefined ? '—' : typeof v === 'number' ? formatNumber(v) : String(v));

// ---------------------------------------------------------------- decision controls

export function DecisionControls({ task, onDone }) {
  const { api, status, upsertTask } = useMesh();
  const toast = useToast();
  const [dialog, setDialog] = useState(null); // 'approve-high' | 'reject' | 'cancel'
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const self = status?.node_id;
  const owner = task.origin_node === self;
  const canDecide = owner && CAN_APPROVE.includes(status?.role) && task.status === 'AWAITING_APPROVAL';
  const canCancel = owner && ['QUEUED', 'PLANNED', 'AWAITING_APPROVAL'].includes(task.status) || (owner && task.status === 'APPROVED' && !task.executor_node);
  const canRetry = owner && task.status === 'APPROVED';

  async function act(kind) {
    setBusy(true);
    try {
      const fn = { approve: () => api.approve(task.id, note || null), reject: () => api.reject(task.id, note || null), cancel: () => api.cancel(task.id), execute: () => api.execute(task.id) }[kind];
      const { task: updated } = await fn();
      upsertTask(updated);
      toast({ approve: 'Approved. Execution starts right away.', reject: 'Rejected. Nothing was changed.', cancel: 'Task cancelled.', execute: 'Sent for execution.' }[kind]);
      setDialog(null);
      setNote('');
      onDone?.(kind, updated);
    } catch (error) {
      toast(error.message, { tone: 'bad', timeout: 8000 });
    } finally {
      setBusy(false);
    }
  }

  if (!owner && task.status === 'AWAITING_APPROVAL') {
    return <Notice tone="info">This task belongs to node <strong translate="no">{task.origin_node}</strong>. Approve it from that node’s planner console.</Notice>;
  }
  if (!canDecide && !canCancel && !canRetry) return null;

  return (
    <div className="stack" style={{ gap: '.75rem' }}>
      {canDecide && (
        <>
          <label className="field">
            <span>Note for the audit trail <span className="muted">(optional)</span></span>
            <textarea className="textarea" name="note" rows={2} style={{ minHeight: '3.5rem' }} autoComplete="off" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Checked against the price list…" />
          </label>
          <div className="row">
            <button type="button" className="btn primary" disabled={busy} onClick={() => (task.risk_level === 'high' ? setDialog('approve-high') : act('approve'))}>
              <CircleCheck aria-hidden="true" />
              {busy ? 'Working…' : 'Approve & Execute'}
            </button>
            <button type="button" className="btn danger" disabled={busy} onClick={() => setDialog('reject')}>
              Reject Plan
            </button>
          </div>
        </>
      )}
      <div className="row">
        {canRetry && (
          <button type="button" className="btn" disabled={busy} onClick={() => act('execute')}>
            {task.executor_node ? 'Send to Executor Again' : 'Execute Now'}
          </button>
        )}
        {canCancel && (
          <button type="button" className="btn ghost" disabled={busy} onClick={() => setDialog('cancel')}>
            Cancel Task
          </button>
        )}
      </div>

      <ConfirmDialog open={dialog === 'approve-high'} title="Approve a high-risk plan?" confirmLabel="Approve & Execute" tone="danger" busy={busy} onCancel={() => setDialog(null)} onConfirm={() => act('approve')}>
        <p>This plan was flagged because it:</p>
        <ul>{task.risk_reasons.map((r) => <li key={r}>{r}</li>)}</ul>
        <p>Once executed, the changes are committed and sent to every peer.</p>
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'reject'} title="Reject this plan?" confirmLabel="Reject Plan" tone="danger" busy={busy} onCancel={() => setDialog(null)} onConfirm={() => act('reject')}>
        <p>Rejection is final for this task. No data changes. {note ? 'Your note is saved with the decision.' : 'You can add a note above before rejecting.'}</p>
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'cancel'} title="Cancel this task?" confirmLabel="Cancel Task" tone="danger" busy={busy} onCancel={() => setDialog(null)} onConfirm={() => act('cancel')}>
        <p>The task stops here and cannot be resumed. No data changes.</p>
      </ConfirmDialog>
    </div>
  );
}

/** A question: completed without data changes. */
const isAnswered = (task) => task.status === 'COMPLETED' && Boolean(task.result?.readOnly) && !task.steps.length;

/** What the agent on another node found when it answered the same question from its replica. */
function AnswerCheck({ check }) {
  if (!check) return null;
  const who = `${check.checker_agent ?? 'The agent'} on ${check.checker ?? 'another node'}`;
  const conversation = check.conversation_id ? <> <a href={href(`/agents?c=${check.conversation_id}`)}>See the exchange</a>.</> : null;
  if (check.outcome === 'skipped') return <p className="muted small">No other node was online, so the answer was not cross-checked.</p>;
  if (check.outcome === 'agreed') {
    return (
      <Notice tone="ok">
        <strong>{check.same_answer ? `${who} got the same answer from its own copy of the data.` : `${who} confirmed it holds the same data this answer was read from.`}</strong>
        <span>
          Both replicas have the fingerprint <code>{check.fingerprint?.hash}</code> ({formatNumber(check.fingerprint?.rows ?? 0)} rows).{conversation}
        </span>
      </Notice>
    );
  }
  if (check.outcome === 'disagreed') {
    return (
      <Notice tone="warn">
        <strong>{check.their_answer ? `${who} got a different answer from its copy: ${check.their_answer}` : `${who} holds different data, so the answer may not hold there.`}</strong>
        <span>{check.reason}{conversation}</span>
      </Notice>
    );
  }
  return <Notice tone="info">{`The cross-check did not finish: ${check.reason ?? check.outcome}.`}{conversation}</Notice>;
}

// ---------------------------------------------------------------- inspector

export function TaskInspector({ task, children }) {
  const answered = isAnswered(task);
  const check = task.result?.check;
  // [label, time, text shown instead of a time, bad]
  const steps = answered
    ? [
        ['Created', task.created_at],
        ['Answered', task.planned_at],
        ...(check
          ? [[check.outcome === 'skipped' ? 'Cross-check' : `Checked on ${check.checker ?? 'another node'}`, check.outcome === 'skipped' ? null : check.at, check.outcome === 'skipped' ? 'No other node online' : null, ['disagreed', 'no-reply', 'error'].includes(check.outcome)]]
          : []),
        ['Approval', null, 'Not needed'],
        ['Execution', null, 'Not needed'],
        ['Finished', task.completed_at],
      ]
    : [
        ['Created', task.created_at],
        ['Planned', task.planned_at],
        [task.status === 'REJECTED' ? 'Rejected' : task.status === 'CANCELLED' ? 'Cancelled' : 'Approved', task.decided_at],
        ['Execution started', task.started_at],
        [task.status === 'FAILED' ? 'Failed' : 'Finished', task.completed_at],
      ];
  return (
    <aside className="inspector" aria-label="Task details">
      <Panel title="Status">
        <div className="stack" style={{ gap: '.875rem' }}>
          <div className="row">
            <StatusLabel status={task.status} />
            {!answered && <RiskLabel level={task.risk_level} />}
          </div>
          {!answered && task.risk_reasons?.length > 0 && (
            <ul className="small secondary" style={{ margin: 0, paddingLeft: '1.1rem' }}>
              {task.risk_reasons.map((r) => <li key={r}>{r}</li>)}
            </ul>
          )}
          {task.error && <Notice tone="bad">{task.error}</Notice>}
          {children}
        </div>
      </Panel>
      <AgentReviewPanel task={task} />
      <Panel title="Lifecycle">
        <ol className="lifecycle">
          {steps.map(([label, ts, text, bad]) => (
            <li key={label} data-done={Boolean(ts)} data-bad={Boolean(ts) && (bad || ['Failed', 'Rejected', 'Cancelled'].includes(label))}>
              <span>{label}</span>
              {ts ? <time dateTime={ts}>{formatDateTime(ts)}</time> : <span className="lifecycle-note">{text ?? '—'}</span>}
            </li>
          ))}
        </ol>
        <dl className="facts small" style={{ marginTop: '.875rem' }}>
          <dt>Plan source</dt>
          <dd>{task.plan_source === 'template' ? 'Template cache (no model)' : task.plan_source === 'model' ? 'Local model' : '—'}</dd>
          {task.model_latency_ms !== null && <><dt>Planning time</dt><dd className="tabular">{formatDuration(task.model_latency_ms)}</dd></>}
          {durationBetween(task.started_at, task.completed_at) !== null && <><dt>Execution time</dt><dd className="tabular">{formatDuration(durationBetween(task.started_at, task.completed_at))}</dd></>}
          <dt>Planner node</dt>
          <dd translate="no">{task.origin_node}</dd>
          <dt>Executor node</dt>
          <dd translate="no">{task.executor_node ?? '—'}</dd>
          {task.decided_by && <><dt>Decided by</dt><dd>{task.decided_by}{task.decision_note ? ` — “${task.decision_note}”` : ''}</dd></>}
          <dt>Plan hash</dt>
          <dd className="mono" translate="no" title={task.plan_hash ?? ''}>{task.plan_hash ? `${task.plan_hash.slice(0, 16)}…` : '—'}</dd>
          <dt>Task id</dt>
          <dd className="mono" translate="no">{task.id}</dd>
        </dl>
      </Panel>
    </aside>
  );
}

// ---------------------------------------------------------------- task detail page

export function TaskDetailView({ id, backHref = '#/workflow', backLabel = 'Back to Board' }) {
  const { api, tasks, activity } = useMesh();
  const { data, error, loading } = useLoader(() => api.task(id), [api, id]);
  const live = tasks[id];
  const task = live && (!data || live.revision >= data.task.revision) ? live : data?.task;
  const events = useMemo(() => {
    const merged = new Map((data?.activity ?? []).map((e) => [e.id, e]));
    for (const e of activity) if (e.task_id === id) merged.set(e.id, e);
    return [...merged.values()].sort((a, b) => (a.ts < b.ts ? 1 : -1));
  }, [data, activity, id]);

  if (!task && loading) return <Loading />;
  if (!task) return <Notice tone="bad">{error?.status === 404 ? 'This task does not exist on this node.' : error?.message ?? 'Task not found.'}</Notice>;
  const answered = isAnswered(task);

  return (
    <>
      <a href={backHref} className="btn ghost small" style={{ justifySelf: 'start' }}>
        <ArrowLeft aria-hidden="true" /> {backLabel}
      </a>
      <div className="proof">
        <div className="stack">
          <Panel title="Request">
            <p className="request">{task.prompt}</p>
            {task.plan_summary && !answered && (
              <p className="secondary" style={{ marginTop: '.75rem' }}>
                <span className="muted">{task.plan_source === 'template' ? 'Summary: ' : 'Model’s summary: '}</span>{task.plan_summary}
              </p>
            )}
          </Panel>
          {answered ? (
            <Panel
              title="Answer"
              hint={task.plan_source === 'template' ? 'Worked out from this node’s data, without the model' : 'Written by the model from a summary of the data; check figures in the Data view'}
            >
              <div className="stack" style={{ gap: '.875rem' }}>
                <p className="answer">{task.result?.summary ?? task.plan_summary}</p>
                <AnswerCheck check={task.result?.check} />
                <p className="muted small">A question changes no data, so there is nothing to approve, execute or replicate.</p>
              </div>
            </Panel>
          ) : (
            <Panel title="Plan" hint={task.steps.length ? 'Descriptions are generated from the validated steps, not by the model.' : undefined} flush>
              <PlanSteps task={task} />
            </Panel>
          )}
          <Panel title="Agent activity" hint="Oldest first" flush>
            {events.length ? <Timeline events={events} ascending linkTasks={false} /> : <Empty title="No activity recorded yet" />}
          </Panel>
          <AuditPanel taskId={task.id} audit={data?.audit} revision={task.revision} />
        </div>
        <TaskInspector task={task}>
          <DecisionControls task={task} />
        </TaskInspector>
      </div>
    </>
  );
}

function AuditPanel({ taskId, audit: initial, revision }) {
  const { api } = useMesh();
  const { data } = useLoader(() => api.audit(taskId), [api, taskId, revision]);
  const rows = data?.events ? [...data.events].reverse() : initial ?? [];
  return (
    <Panel title="Audit trail" hint={data?.integrity ? (data.integrity.ok ? `Hash chain verified (${data.integrity.checked} entries on this node)` : 'Hash chain broken — the audit file was altered') : undefined} flush>
      {rows.length === 0 ? (
        <Empty title="No audit entries on this node" />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Time</th><th>Action</th><th>Actor</th><th>Node</th></tr></thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.id}>
                  <td className="nowrap tabular">{formatDateTime(a.ts)}</td>
                  <td className="mono">{a.action}</td>
                  <td>{a.actor}</td>
                  <td translate="no">{a.node_id}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- approvals (one decision at a time)

export function ApprovalsView() {
  const { taskList, loaded, status } = useMesh();
  const [selected, setSelected] = useQueryParam('task', '');
  const queue = useMemo(
    () => taskList.filter((t) => t.status === 'AWAITING_APPROVAL').sort((a, b) => (a.created_at < b.created_at ? -1 : 1)),
    [taskList],
  );
  const recent = useMemo(() => taskList.filter((t) => t.decided_at).sort((a, b) => (a.decided_at < b.decided_at ? 1 : -1)).slice(0, 6), [taskList]);
  const current = queue.find((t) => t.id === selected) ?? queue[0];

  useEffect(() => {
    if (current && current.id !== selected) setSelected(current.id);
  }, [current, selected, setSelected]);

  if (!loaded) return <Loading />;

  return (
    <div className="stack">
      <section className="queue" aria-labelledby="queue-title">
        <div className="queue-head">
          <h2 id="queue-title">Waiting for a decision</h2>
          <span className="hint">{queue.length ? `${queue.length} in queue, oldest first` : 'Queue is empty'}</span>
        </div>
        {queue.length > 0 && (
          <ul className="queue-list">
            {queue.map((t) => (
              <li key={t.id}>
                <a className="queue-item" href={href('/approvals', { task: t.id })} aria-current={current?.id === t.id ? 'true' : undefined}>
                  <span className="clamp-2">{t.prompt}</span>
                  <span className="meta"><RiskLabel level={t.risk_level} /><span>{t.steps.length} {t.steps.length === 1 ? 'step' : 'steps'}</span><RelativeTime iso={t.planned_at ?? t.created_at} /></span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      {current ? (
        <div className="proof">
          <div className="stack">
            <section className="panel decision-request" aria-labelledby="request-title">
              <div className="panel-body">
                <h2 id="request-title" className="request-title">{current.prompt}</h2>
                <p className="muted small" style={{ marginTop: '.5rem' }}>
                  Planned by <span translate="no">{current.origin_node}</span> using {current.plan_source === 'template' ? 'the template cache' : 'the local model'} · <RelativeTime iso={current.planned_at} />
                </p>
              </div>
            </section>
            <Panel title="Proposed changes" hint="Each step was validated against the current data and rolled back. Nothing is written until you approve." flush>
              <PlanSteps task={current} />
            </Panel>
            <ProposalChecks taskId={current.id} />
          </div>
          <TaskInspector task={current}>
            <DecisionControls task={current} />
          </TaskInspector>
        </div>
      ) : (
        <Panel>
          <Empty title="You’re all caught up" icon={CircleCheck}>{status?.role === 'executor' ? 'Executors do not approve plans.' : 'New plans that change data appear here after the agents have reviewed them.'}</Empty>
        </Panel>
      )}

      {recent.length > 0 && (
        <Panel title="Recent decisions" flush>
          <ul className="list">
            {recent.map((t) => (
              <li key={t.id}>
                <a className="list-link" href={href(`/tasks/${t.id}`)}>
                  <span className="truncate">{t.prompt}</span>
                  <span className="meta"><StatusLabel status={t.status} /><span>{t.decided_by}</span><RelativeTime iso={t.decided_at} /></span>
                </a>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}

function ProposalChecks({ taskId }) {
  const { activity } = useMesh();
  const checks = activity.filter((e) => e.task_id === taskId && ['AGENT_VERIFICATION', 'AGENT_CHAT_MESSAGE', 'PLAN_REPAIR', 'TEMPLATE_MATCH', 'MODEL_CALL'].includes(e.type));
  if (!checks.length) return null;
  return (
    <Panel title="How this plan was checked" flush>
      <Timeline events={checks} ascending linkTasks={false} />
    </Panel>
  );
}

export { CAN_APPROVE, CAN_PLAN };
