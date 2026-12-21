/**
 * Agent mesh: the two agents of this mesh, each with its own brain, talking over the network.
 * Shows both brain harnesses side by side, the channel between them with live traffic, every
 * conversation (plan reviews and open discussions) as a transcript with the evidence behind each
 * turn, and lets a person start a discussion or turn its conclusion into a task.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, BrainCircuit, CircleStop, MessagesSquare, Send } from 'lucide-react';
import { useMesh } from '../store.jsx';
import { href, navigate, useQueryParam } from '../router.js';
import { formatDuration, formatTime } from '../format.js';
import { Empty, Loading, Notice, Panel, RelativeTime, RiskLabel, ROLE_LABELS, useToast } from '../ui.jsx';

const CAN_CREATE_TASKS = ['planner', 'peer', 'router'];

export const ACT_LABELS = {
  propose: 'Proposes a plan',
  revise: 'Revises the plan',
  answer: 'Answers',
  question: 'Asks',
  concern: 'Raises a concern',
  agree: 'Agrees',
  idea: 'Suggests',
  done: 'Wraps up',
  summary: 'Sums up',
};

const ACT_TONE = { agree: 'ok', concern: 'warn', propose: 'plan', revise: 'plan', summary: 'plan' };

export const CONVERSATION_STATUS = {
  open: 'In progress',
  agreed: 'Agreed',
  disagreed: 'No agreement',
  'no-reply': 'No reply',
  closed: 'Concluded',
  stopped: 'Stopped',
  interrupted: 'Interrupted',
};

const KIND_LABELS = { 'plan-review': 'Plan review', 'answer-check': 'Answer check', discussion: 'Discussion' };

const TOOL_LABELS = {
  check_plan: 'Plan check',
  scope_check: 'Scope check',
  fact_check: 'Fact check',
  inventory_overview: 'Inventory overview',
  find_items: 'Item lookup',
  recent_changes: 'Recent changes',
  replan: 'Re-plan',
  answer_from_data: 'Answer from the data',
  model_answer: 'Model’s answer',
  data_fingerprint: 'Data fingerprint',
};

const EXAMPLE_TOPICS = [
  'Which items should we restock this week, and by how much?',
  'Are any prices out of line with the rest of their category?',
  'Which suppliers should we link to items that have none?',
];

export function ConversationStatus({ status }) {
  return (
    <span className="conv-status" data-c={status}>
      <span className="dot" aria-hidden="true" />
      {CONVERSATION_STATUS[status] ?? status}
    </span>
  );
}

// ---------------------------------------------------------------- page

export function AgentsView() {
  const { agents, conversationList, conversations, agentMessages, agentStates, loadConversation, status, loaded } = useMesh();
  const [param, setParam] = useQueryParam('c', '');
  const [filter, setFilter] = useState('all');

  const self = agents?.self ?? null;
  const peers = useMemo(() => (agents?.peers ?? []).filter((p) => p.node_id !== self?.node_id), [agents, self]);
  const onlinePeers = peers.filter((p) => p.node_status === 'online');

  // Follow the newest conversation until the person picks one.
  const selected = (param && conversations[param]) || (!param ? conversationList[0] : null) || null;
  const messages = (selected && agentMessages[selected.id]) || [];

  // Load the full transcript when a conversation is selected or has turns we have not seen.
  const loading = useRef(new Set());
  useEffect(() => {
    if (!selected) return;
    const known = messages.length;
    const expected = Math.max(selected.turns ?? 0, 1);
    if ((known === 0 || known < expected) && !loading.current.has(selected.id)) {
      loading.current.add(selected.id);
      loadConversation(selected.id)
        .catch(() => {})
        .finally(() => loading.current.delete(selected.id));
    }
  }, [selected, messages.length, loadConversation]);

  if (!loaded) return <Loading />;
  if (!self) {
    return (
      <Notice tone="info">
        <strong>This node has no agent.</strong>
        <span>{status?.role === 'router' ? 'Routers relay traffic and never think. Open the planner or executor console to see the agents talk.' : 'The agent layer is not available on this node.'}</span>
      </Notice>
    );
  }

  // Left is always this console's agent; right is whoever it is talking to.
  const partnerId = selected ? (selected.initiator === self.node_id ? selected.responder : selected.initiator) : onlinePeers[0]?.node_id ?? peers[0]?.node_id;
  const partner = peers.find((p) => p.node_id === partnerId) ?? null;
  const visible = conversationList.filter((c) => filter === 'all' || c.kind === filter);

  return (
    <>
      <MeshStage self={self} partner={partner} conversation={selected} messages={messages} states={agentStates} />

      <div className="agents-layout">
        <Panel
          title={selected ? KIND_LABELS[selected.kind] ?? 'Conversation' : 'Conversation'}
          hint={selected ? <>Started <RelativeTime iso={selected.created_at} /></> : undefined}
          actions={selected && <ConversationActions conversation={selected} self={self} />}
          flush
        >
          {selected ? (
            <Transcript conversation={selected} messages={messages} self={self} partner={partner} states={agentStates} />
          ) : (
            <Empty title="No conversations yet" icon={MessagesSquare}>
              {self.side === 'planning'
                ? 'Send a request that changes data: before it reaches a person, this agent presents the plan to the other agent. Or start a discussion.'
                : 'When the planner sends a plan, this agent checks it on its own copy of the data and says what it thinks. You can also start a discussion.'}
            </Empty>
          )}
        </Panel>

        <div className="stack">
          <DiscussionComposer self={self} peers={onlinePeers} onStarted={(id) => setParam(id)} />
          <Panel
            title="Conversations"
            hint={`${conversationList.length} on this node`}
            flush
          >
            <div className="filters" role="group" aria-label="Show" style={{ padding: '0 1.125rem .75rem' }}>
              {[['all', 'All'], ['plan-review', 'Plan reviews'], ['answer-check', 'Answer checks'], ['discussion', 'Discussions']].map(([id, label]) => (
                <button key={id} type="button" className="filter" aria-pressed={filter === id} onClick={() => setFilter(id)}>
                  {label}
                  <span className="n">{id === 'all' ? conversationList.length : conversationList.filter((c) => c.kind === id).length}</span>
                </button>
              ))}
            </div>
            {visible.length ? (
              <ul className="list conv-list">
                {visible.slice(0, 60).map((c) => (
                  <li key={c.id}>
                    <a
                      className="list-link"
                      href={href('/agents', { c: c.id })}
                      aria-current={selected?.id === c.id ? 'true' : undefined}
                    >
                      <span className="clamp-2" style={{ fontWeight: 520 }}>{c.topic}</span>
                      <span className="meta">
                        <ConversationStatus status={c.status} />
                        <span>{KIND_LABELS[c.kind] ?? c.kind}</span>
                        <span className="tabular">{c.turns} {c.turns === 1 ? 'turn' : 'turns'}</span>
                        <RelativeTime iso={c.updated_at} />
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted small" style={{ padding: '0 1.125rem 1rem' }}>Nothing here yet.</p>
            )}
          </Panel>
          <MemoryPanel memory={agents?.memory ?? []} name={self.name} />
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- stage: two brains and the channel

const SHORT_ACTS = {
  propose: 'Proposes',
  revise: 'Revises',
  answer: 'Answers',
  question: 'Asks',
  concern: 'Objects',
  agree: 'Agrees',
  idea: 'Suggests',
  done: 'Wraps up',
  summary: 'Sums up',
};
const SEQ_LIMIT = 8;

function MeshStage({ self, partner, conversation, messages, states }) {
  const selfState = states[self.node_id]?.state ?? self.state;
  const partnerState = partner ? states[partner.node_id]?.state ?? partner.state : null;

  return (
    <section className="panel stage" aria-label="The two agents and the conversation between them">
      <BrainCard profile={self} state={selfState} here />
      <div className="channel">
        <Sequence self={self} partner={partner} conversation={conversation} messages={messages} states={states} />
      </div>
      {partner ? (
        <BrainCard profile={partner} state={partnerState} nodeStatus={partner.node_status} />
      ) : (
        <div className="brain brain-missing">
          <BrainCircuit aria-hidden="true" />
          <strong>No other agent online</strong>
          <p className="small secondary">Start a second planner or executor node. Agents find each other through heartbeats.</p>
        </div>
      )}
    </section>
  );
}

/**
 * The open conversation as a sequence diagram: this node's agent on the left lifeline, the other
 * agent on the right, one arrow per turn. Selecting a turn jumps to it in the transcript.
 */
function Sequence({ self, partner, conversation, messages, states }) {
  if (!conversation) {
    return (
      <div className="seq-empty">
        <MessagesSquare aria-hidden="true" />
        <p className="small secondary">
          No conversation selected. Agents talk over the <span className="mono">mesh:agents</span> topic, signed like every other mesh message.
        </p>
      </div>
    );
  }
  const nextSpeaker = nextSpeakerOf(conversation, messages);
  const thinking = nextSpeaker && states[nextSpeaker]?.state === 'thinking';
  const hidden = Math.max(0, messages.length - SEQ_LIMIT);
  const rows = messages.slice(hidden);
  const nameOf = (id) => (id === self.node_id ? self.name : partner?.node_id === id ? partner.name : 'The other agent');
  const jump = (id) => {
    const el = document.getElementById(`msg-${id}`);
    if (!el) return;
    el.scrollIntoView({ block: 'nearest', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    el.focus({ preventScroll: true });
  };
  return (
    <div className="seq-wrap">
      <div className="seq-head">
        <span className="secondary small">{KIND_LABELS[conversation.kind]} · <ConversationStatus status={conversation.status} /></span>
        <strong className="clamp-2">{conversation.topic}</strong>
      </div>
      <div className="seq-names" aria-hidden="true">
        <span translate="no">{self.name}</span>
        <span translate="no">{partner?.name ?? 'Other agent'}</span>
      </div>
      <ol className="seq" aria-label={`Turns, ${messages.length} of at most ${conversation.max_turns}`}>
        {hidden > 0 && <li className="seq-more small secondary">{hidden} earlier turn{hidden === 1 ? '' : 's'}</li>}
        {rows.map((m, i) => {
          const dir = m.from_node === self.node_id ? 'right' : 'left';
          const label = `${SHORT_ACTS[m.act] ?? m.act}${m.plan ? ` v${m.plan.version}` : ''}`;
          return (
            <li key={m.id} className="seq-row" data-dir={dir} data-tone={ACT_TONE[m.act] ?? 'neutral'} data-new={i === rows.length - 1}>
              <button type="button" onClick={() => jump(m.id)} aria-label={`Turn ${m.turn}: ${m.from_agent} ${(ACT_LABELS[m.act] ?? m.act).toLowerCase()}${m.plan ? ` (plan version ${m.plan.version})` : ''}. Show the message.`}>
                <span className="seq-label">
                  <span className="seq-turn tabular">{m.turn}</span>
                  {label}
                </span>
                <span className="seq-arrow" aria-hidden="true" />
              </button>
            </li>
          );
        })}
        {conversation.status === 'open' && nextSpeaker && (
          <li className="seq-row seq-waiting" data-dir={nextSpeaker === self.node_id ? 'right' : 'left'} aria-live="polite">
            <span className="seq-label small secondary">
              {thinking ? `${nameOf(nextSpeaker)} is thinking…` : `Waiting for ${nameOf(nextSpeaker)}`}
            </span>
            <span className="seq-arrow" aria-hidden="true" />
          </li>
        )}
      </ol>
      {conversation.status !== 'open' && (
        <p className="seq-end small" data-c={conversation.status}>
          {seqEnd(conversation)}
        </p>
      )}
    </div>
  );
}

/** One line for the end of the diagram. */
function seqEnd(conversation) {
  const o = conversation.outcome ?? {};
  if (conversation.kind === 'plan-review') {
    if (o.outcome === 'agreed') return `Agreed on plan v${o.plan_version}. A person decides next.`;
    if (o.outcome === 'disagreed') return `No agreement. Plan v${o.plan_version} goes to a person, marked disputed.`;
  }
  if (conversation.kind === 'answer-check') {
    if (o.outcome === 'agreed') return 'Both copies give the same answer.';
    if (o.outcome === 'disagreed') return 'The copies differ.';
  }
  return CONVERSATION_STATUS[conversation.status] ?? conversation.status;
}

function BrainCard({ profile, state, here = false, nodeStatus }) {
  const thinking = state === 'thinking';
  return (
    <article className="brain" data-thinking={thinking} aria-label={`${profile.name}, ${here ? 'this node’s agent' : 'the other agent'}`}>
      <header className="brain-head">
        <span className="brain-icon" aria-hidden="true"><BrainCircuit /></span>
        <div style={{ minWidth: 0 }}>
          <h2 className="brain-name">{profile.name}</h2>
          <p className="small secondary">
            {ROLE_LABELS[profile.role] ?? profile.role} on <span translate="no">{profile.node_id}</span>
            {here ? ' (this node)' : nodeStatus && nodeStatus !== 'online' ? ` (${nodeStatus})` : ''}
          </p>
        </div>
        <span className="brain-state" role="status">
          <span className="dot" aria-hidden="true" />
          {thinking ? 'Thinking…' : 'Idle'}
        </span>
      </header>
      <p className="brain-persona">{profile.persona}</p>
      <dl className="facts small brain-facts">
        <dt>Brain</dt>
        <dd>{profile.model ? <><span translate="no">{profile.model}</span>, temperature {profile.temperature}</> : 'Rules only (no model on this node)'}</dd>
        <dt>Decides by</dt>
        <dd>{profile.side === 'planning' ? 'Plans, then defends or revises when challenged' : 'Its own checks on its own copy of the data'}</dd>
        <dt>Tools</dt>
        <dd>
          <ul className="tool-list">
            {profile.tools.map((t) => (
              <li key={t.name} title={t.description}>{TOOL_LABELS[t.name] ?? t.name}</li>
            ))}
          </ul>
        </dd>
        <dt>Memory</dt>
        <dd>{profile.memory} {profile.memory === 1 ? 'note' : 'notes'} from earlier conversations, kept on its own node</dd>
        <dt>Fingerprint</dt>
        <dd className="mono" translate="no" title="Hash of this agent’s identity, persona, model, tools, allowed acts and instructions. Two agents with the same fingerprint would think alike.">{profile.fingerprint}</dd>
      </dl>
      <div className="readings brain-readings">
        <div className="reading"><span className="label">Thoughts</span><span className="value">{profile.stats.thoughts}</span><span className="note">{profile.stats.model} model, {profile.stats.rules} rules</span></div>
        <div className="reading" title="Replies the harness changed: a disallowed act, an echo, or agreeing to a plan its own check rejected"><span className="label">Corrections</span><span className="value">{profile.stats.overrides}</span><span className="note">by the harness</span></div>
        <div className="reading"><span className="label">Think time</span><span className="value">{profile.stats.avgThinkMs === null ? '—' : formatDuration(profile.stats.avgThinkMs)}</span><span className="note">average</span></div>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------- transcript

function Transcript({ conversation, messages, self, partner, states }) {
  const { tasks } = useMesh();
  const ref = useRef(null);
  const stick = useRef(true);
  const nextSpeaker = nextSpeakerOf(conversation, messages);
  const nextState = nextSpeaker ? states[nextSpeaker]?.state : null;
  const nextName = nextSpeaker === self.node_id ? self.name : partner?.node_id === nextSpeaker ? partner.name : 'The other agent';

  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, nextState]);

  const task = conversation.task_id ? tasks[conversation.task_id] : null;

  return (
    <>
      {conversation.kind === 'plan-review' && conversation.task_id && (
        <p className="small secondary transcript-context">
          About the request {task ? <a href={href(`/tasks/${conversation.task_id}`)}>“{task.prompt}”</a> : <span>“{conversation.topic}”</span>}.
          The planner’s agent presents the plan; the other agent checks it on its own copy of the data. A person still makes the decision.
        </p>
      )}
      {conversation.kind === 'answer-check' && (
        <p className="small secondary transcript-context">
          About the question {task ? <a href={href(`/tasks/${conversation.task_id}`)}>“{task.prompt}”</a> : <span>“{conversation.topic}”</span>}.
          The planner answered it from its copy of the data; the other agent answers it from its own copy and compares. No model is used and nothing is written.
        </p>
      )}
      <ol
        className="transcript"
        ref={ref}
        role="log"
        aria-label="Conversation transcript"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {messages.map((m) => (
          <Message key={m.id} message={m} mine={m.from_node === self.node_id} />
        ))}
        {conversation.status === 'open' && nextState === 'thinking' && (
          <li className="msg-typing" data-mine={nextSpeaker === self.node_id}>
            <span className="typing" aria-hidden="true"><i /><i /><i /></span>
            {nextName} is thinking…
          </li>
        )}
      </ol>
      <Outcome conversation={conversation} self={self} />
    </>
  );
}

function nextSpeakerOf(conversation, messages) {
  if (conversation.status !== 'open') return null;
  const last = messages.at(-1);
  if (!last) return conversation.initiator;
  return last.to_node;
}

export function Message({ message: m, mine }) {
  const meta = m.meta ?? {};
  const tools = meta.tools ?? [];
  const tone = ACT_TONE[m.act] ?? 'neutral';
  return (
    <li className="msg" id={`msg-${m.id}`} tabIndex={-1} data-mine={mine} data-tone={tone}>
      <div className="msg-head">
        <strong>{m.from_agent}</strong>
        <span className="act" data-tone={tone}>{ACT_LABELS[m.act] ?? m.act}</span>
        <span className="muted small tabular">Turn {m.turn} · <time dateTime={m.ts}>{formatTime(m.ts)}</time></span>
      </div>
      <p className="msg-body">{m.content}</p>
      {m.plan && <PlanBlock plan={m.plan} />}
      {meta.override && (
        <p className="msg-override small">
          <span className="muted">Harness correction: </span>{meta.override}
        </p>
      )}
      <div className="msg-foot small muted">
        <span>
          {meta.scripted ? 'Scripted model reply (part of the scenario)' : meta.source === 'model' ? `Worded by ${meta.model ?? 'the model'}` : 'Rule-based reply'}
          {!meta.scripted && meta.thinkMs !== undefined && meta.thinkMs !== null ? ` in ${formatDuration(meta.thinkMs)}` : ''}
        </span>
        {meta.check && (
          <span>Own check: {meta.check.ok ? 'applies cleanly' : 'does not apply'}{meta.check.risk ? `, ${meta.check.risk} risk` : ''}</span>
        )}
        {meta.modelError && <span title={meta.modelError}>Model unavailable</span>}
      </div>
      {tools.length > 0 && (
        <details className="msg-tools">
          <summary>What it looked at ({tools.length})</summary>
          <ul>
            {tools.map((t, i) => (
              <li key={i}>
                <strong>{TOOL_LABELS[t.tool] ?? t.tool}</strong>
                {t.input ? <span className="muted"> — {t.input}</span> : null}
                <span className="tool-out">{t.output}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

function PlanBlock({ plan }) {
  return (
    <div className="msg-plan">
      <div className="row tight small">
        <strong>Plan version {plan.version}</strong>
        {plan.risk?.level && <RiskLabel level={plan.risk.level} />}
      </div>
      <ol>
        {plan.steps.map((s, i) => (
          <li key={i} data-op={s.op?.op}>{s.description}</li>
        ))}
      </ol>
    </div>
  );
}

function Outcome({ conversation, self }) {
  const o = conversation.outcome;
  if (conversation.status === 'open' || !o) return null;
  if (conversation.kind === 'answer-check') {
    const text = {
      agreed: o.same_answer ? `${o.checker_agent} got the same answer from its own copy.` : `${o.checker_agent} holds the same data the answer was read from.`,
      disagreed: o.their_answer ? `${o.checker_agent} got a different answer from its copy.` : `${o.checker_agent} holds different data.`,
      'no-reply': `${o.checker_agent ?? 'The other agent'} did not reply in time.`,
      interrupted: 'The node restarted during the check.',
      error: `The check stopped: ${o.reason}`,
    }[o.outcome] ?? o.reason;
    return (
      <div className="outcome">
        <Notice tone={o.outcome === 'agreed' ? 'ok' : o.outcome === 'disagreed' ? 'warn' : 'info'}>
          <strong>{text}</strong>
          {o.outcome === 'disagreed' && o.their_answer && <span>{o.their_answer}</span>}
          {conversation.task_id && (
            <a href={href(`/tasks/${conversation.task_id}`)}>
              Open the task <ArrowRight size={14} aria-hidden="true" style={{ verticalAlign: '-2px' }} />
            </a>
          )}
        </Notice>
      </div>
    );
  }
  if (conversation.kind === 'plan-review') {
    const tone = o.outcome === 'agreed' ? 'ok' : o.outcome === 'disagreed' ? 'warn' : 'info';
    const text = {
      agreed: `${o.reviewer_agent} agreed to plan version ${o.plan_version} after ${o.turns} turns.`,
      disagreed: `No agreement after ${o.turns} turns. Plan version ${o.plan_version} goes to a person with the objection attached, and is never approved automatically.`,
      'no-reply': `${o.reviewer_agent ?? 'The other agent'} did not reply in time. The plan went to a person without a review.`,
      interrupted: 'The node restarted during the review. The plan went to a person without a review.',
      error: `The review stopped: ${o.reason}`,
    }[o.outcome] ?? o.reason;
    return (
      <div className="outcome">
        <Notice tone={tone}>
          <strong>{text}</strong>
          {o.outcome === 'disagreed' && o.reason && <span>{o.reason}</span>}
          {conversation.task_id && (
            <a href={href(`/tasks/${conversation.task_id}`)}>
              Open the task <ArrowRight size={14} aria-hidden="true" style={{ verticalAlign: '-2px' }} />
            </a>
          )}
        </Notice>
      </div>
    );
  }
  return <DiscussionOutcome conversation={conversation} self={self} />;
}

function DiscussionOutcome({ conversation, self }) {
  const { api, status, upsertTask } = useMesh();
  const toast = useToast();
  const o = conversation.outcome;
  const [prompt, setPrompt] = useState(o.request ?? '');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const canCreate = CAN_CREATE_TASKS.includes(status?.role);

  async function submit(e) {
    e.preventDefault();
    if (!prompt.trim()) return;
    setBusy(true);
    try {
      const { task } = await api.createTask(prompt.trim());
      upsertTask(task);
      navigate(`/tasks/${task.id}`);
    } catch (error) {
      toast(error.message, { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="outcome stack" style={{ gap: '.75rem' }}>
      <Notice tone="info">
        <strong>{conversation.status === 'stopped' ? 'Stopped by the person who started it.' : 'Discussion concluded.'}</strong>
        {o.summary && <span>{o.summary}</span>}
        {o.request && <span>Suggested request: “{o.request}”</span>}
      </Notice>
      {canCreate && self.side === 'planning' && (
        open ? (
          <form className="stack" style={{ gap: '.5rem' }} onSubmit={submit}>
            <label className="field">
              <span>Request to plan</span>
              <textarea className="textarea" name="request" autoComplete="off" value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={2000} placeholder="e.g. Set the stock of Green Tea to 20…" required />
              <span className="help">It goes through the normal workflow: planned, reviewed by the agents, then approved by a person.</span>
            </label>
            <div className="row">
              <button type="submit" className="btn primary" disabled={busy}>
                <Send aria-hidden="true" /> {busy ? 'Sending…' : 'Send Request'}
              </button>
              <button type="button" className="btn ghost" onClick={() => setOpen(false)}>Cancel</button>
            </div>
          </form>
        ) : (
          <button type="button" className="btn" style={{ justifySelf: 'start' }} onClick={() => { setPrompt(o.request ?? ''); setOpen(true); }}>
            Turn Into a Request
          </button>
        )
      )}
    </div>
  );
}

function ConversationActions({ conversation, self }) {
  const { api, loadConversation } = useMesh();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (conversation.status !== 'open' || conversation.kind !== 'discussion' || conversation.initiator !== self.node_id) return null;
  async function stop() {
    setBusy(true);
    try {
      await api.stopConversation(conversation.id);
      await loadConversation(conversation.id);
    } catch (error) {
      toast(error.message, { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  }
  return (
    <button type="button" className="btn small" onClick={stop} disabled={busy}>
      <CircleStop aria-hidden="true" /> {busy ? 'Stopping…' : 'Stop After This Turn'}
    </button>
  );
}

// ---------------------------------------------------------------- composer + memory

function DiscussionComposer({ self, peers, onStarted }) {
  const { api } = useMesh();
  const toast = useToast();
  const [topic, setTopic] = useState('');
  const [withNode, setWithNode] = useState('');
  const [turns, setTurns] = useState('6');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const disabled = peers.length === 0;

  async function submit(e) {
    e.preventDefault();
    const text = topic.trim();
    if (!text) {
      setError('Write what the agents should discuss.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { conversation } = await api.startDiscussion({ topic: text, withNode: withNode || peers[0]?.node_id, maxTurns: Number(turns) });
      setTopic('');
      onStarted(conversation.id);
    } catch (err) {
      setError(err.message);
      toast(err.message, { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Start a discussion" hint="Talk only: nothing is planned or written">
      <form className="stack" style={{ gap: '.75rem' }} onSubmit={submit} noValidate>
        <label className="field">
          <span>Topic</span>
          <textarea
            className="textarea"
            name="topic"
            autoComplete="off"
            value={topic}
            onChange={(e) => { setTopic(e.target.value); setError(null); }}
            placeholder="e.g. Which items should we restock this week…"
            maxLength={500}
            rows={3}
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={error ? 'topic-error' : undefined}
            disabled={disabled}
          />
          {error && <span id="topic-error" className="field-error">{error}</span>}
        </label>
        <div className="examples" aria-label="Example topics">
          {EXAMPLE_TOPICS.map((t) => (
            <button key={t} type="button" className="example" onClick={() => setTopic(t)} disabled={disabled}>{t}</button>
          ))}
        </div>
        <div className="row">
          {peers.length > 1 && (
            <label className="field" style={{ flex: '1 1 10rem' }}>
              <span>With</span>
              <select className="select" name="with" value={withNode} onChange={(e) => setWithNode(e.target.value)}>
                {peers.map((p) => <option key={p.node_id} value={p.node_id}>{p.name} on {p.node_id}</option>)}
              </select>
            </label>
          )}
          <label className="field" style={{ flex: '0 1 8rem' }}>
            <span>Turns</span>
            <select className="select" name="turns" value={turns} onChange={(e) => setTurns(e.target.value)} disabled={disabled}>
              {['4', '6', '8', '10'].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        </div>
        <button type="submit" className="btn primary" disabled={busy || disabled} style={{ justifySelf: 'start' }}>
          <MessagesSquare aria-hidden="true" /> {busy ? 'Starting…' : peers.length ? `Start With ${peers.find((p) => p.node_id === withNode)?.name ?? peers[0].name}` : 'Start Discussion'}
        </button>
        {disabled && <p className="small muted">No other agent is online. {self.name} needs someone to talk to.</p>}
      </form>
    </Panel>
  );
}

function MemoryPanel({ memory, name }) {
  if (!memory.length) return null;
  return (
    <Panel title={`What ${name} remembers`} hint="Kept on this node only">
      <ul className="memory-list small">
        {[...memory].reverse().slice(0, 8).map((note, i) => <li key={i}>{note}</li>)}
      </ul>
    </Panel>
  );
}

// ---------------------------------------------------------------- agent review on a task

/** The agents' verdict on a task's plan, for the task and approval pages. */
export function AgentReviewPanel({ task }) {
  const review = task.agent_review;
  if (!review) return null;
  const tone = review.outcome === 'agreed' ? 'ok' : review.outcome === 'disagreed' ? 'warn' : 'info';
  const text = {
    agreed: `${review.reviewer_agent} agreed to plan version ${review.plan_version} after ${review.turns} turns.`,
    disagreed: `${review.reviewer_agent} did not agree. This plan will not be approved automatically.`,
    'no-reply': `${review.reviewer_agent ?? 'The reviewing agent'} did not reply in time.`,
    interrupted: 'The node restarted before the agents finished.',
    error: 'The agents’ review stopped with an error.',
  }[review.outcome] ?? review.outcome;
  return (
    <Panel title="Agents’ review" hint={review.reviewer ? `With ${review.reviewer}` : undefined}>
      <div className="stack" style={{ gap: '.625rem' }}>
        <Notice tone={tone}>
          <strong>{text}</strong>
          {review.outcome !== 'agreed' && review.reason && <span>{review.reason}</span>}
        </Notice>
        {review.conversation_id && (
          <a href={href('/agents', { c: review.conversation_id })} className="small">
            Read the conversation <ArrowRight size={14} aria-hidden="true" style={{ verticalAlign: '-2px' }} />
          </a>
        )}
      </div>
    </Panel>
  );
}
