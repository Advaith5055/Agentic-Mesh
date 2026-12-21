/**
 * Demo scenarios: scripted stories run by the node, reported step by step over the WebSocket.
 * "Live mesh" scenarios act on the running nodes (and clean up); "Sandbox" ones run the same node
 * code on a throwaway in-memory mesh inside this node.
 */
import { useEffect, useMemo, useState } from 'react';
import { CircleCheck, CircleDashed, CircleX, FlaskConical, LoaderCircle, Network, Play } from 'lucide-react';
import { Message } from './agents.jsx';
import { useLoader, useMesh } from '../store.jsx';
import { useQueryParam } from '../router.js';
import { Loading, Notice, Panel, RelativeTime, useToast } from '../ui.jsx';
import { durationBetween, formatDuration, formatTime } from '../format.js';

const WHERE = {
  live: { label: 'Live mesh', icon: Network, note: 'Runs on the real nodes and removes what it adds.' },
  sandbox: { label: 'Sandbox', icon: FlaskConical, note: 'Runs real node code on a temporary in-memory mesh; your data is not touched.' },
};

export function ScenariosView() {
  const { api, scenarioRuns, status } = useMesh();
  const toast = useToast();
  const { data, error, reload } = useLoader(() => api.scenarios(), [api]);
  const [selectedId, setSelectedId] = useQueryParam('scenario', '');
  const [runId, setRunId] = useQueryParam('run', '');
  const [starting, setStarting] = useState(false);
  const [modelChoice, setModelChoice] = useState(null);
  const modelReady = Boolean(status?.model?.available && status?.model?.installed);
  const useModel = modelReady && (modelChoice ?? true);

  const scenarios = data?.scenarios ?? [];
  const selected = scenarios.find((s) => s.id === selectedId) ?? scenarios[0];

  // Runs from the REST list, updated by live events.
  const runs = useMemo(() => {
    const map = new Map((data?.runs ?? []).map((r) => [r.id, r]));
    for (const r of Object.values(scenarioRuns)) map.set(r.id, r);
    return [...map.values()].sort((a, b) => (a.started_at < b.started_at ? 1 : -1));
  }, [data, scenarioRuns]);
  const active = runs.find((r) => r.status === 'running');
  const runsOfSelected = runs.filter((r) => r.scenario === selected?.id);
  const run = runsOfSelected.find((r) => r.id === runId) ?? runsOfSelected[0];

  useEffect(() => {
    if (active && !scenarioRuns[active.id]) reload();
  }, [active, scenarioRuns, reload]);

  const start = async () => {
    setStarting(true);
    try {
      const { run: started } = await api.runScenario(selected.id, selected.modelOption ? { model: useModel } : {});
      setRunId(started.id);
      reload();
    } catch (e) {
      toast(e.message, { tone: 'bad' });
    } finally {
      setStarting(false);
    }
  };

  if (error && !data) return <Notice tone="bad">Could not load the scenarios: {error.message}</Notice>;
  if (!data) return <Loading />;

  return (
    <div className="scenarios">
      <Panel title="Scenarios" hint="Scripted stories that show how the mesh behaves" flush>
        <ul className="scn-list" role="list">
          {scenarios.map((s) => {
            const where = WHERE[s.where];
            const last = runs.find((r) => r.scenario === s.id);
            return (
              <li key={s.id}>
                <button
                  type="button"
                  className="scn-item"
                  aria-current={s.id === selected?.id ? 'true' : undefined}
                  onClick={() => {
                    setSelectedId(s.id);
                    setRunId('');
                  }}
                >
                  <span className="scn-item-title">{s.title}</span>
                  <span className="scn-item-meta">
                    <where.icon aria-hidden="true" />
                    {where.label}
                    {last && <RunState run={last} compact />}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </Panel>

      {selected && (
        <section className="panel scn-detail" aria-labelledby="scn-title">
          <div className="scn-head">
            <div className="stack" style={{ gap: '.5rem' }}>
              <h2 id="scn-title">{selected.title}</h2>
              <p className="scn-summary">{selected.summary}</p>
              <p className="scn-where">
                {(() => {
                  const W = WHERE[selected.where];
                  return (
                    <>
                      <W.icon aria-hidden="true" />
                      <span>
                        <strong>{W.label}.</strong> {W.note}
                      </span>
                    </>
                  );
                })()}
              </p>
            </div>
            <div className="scn-actions">
              <button type="button" className="btn primary" onClick={start} disabled={starting || Boolean(active)} aria-describedby={active ? 'scn-busy' : undefined}>
                <Play aria-hidden="true" />
                {run?.scenario === selected.id && run.status !== 'running' ? 'Run again' : 'Run scenario'}
              </button>
              {selected.modelOption && (
                <label className="scn-model">
                  <input type="checkbox" name="model" checked={useModel} disabled={!modelReady || Boolean(active)} onChange={(e) => setModelChoice(e.target.checked)} />
                  <span>
                    Let the agents talk with {status?.model?.model ?? 'the model'}
                    <span className="muted small">{modelReady ? 'Slower, a minute or more. The tools still decide each verdict.' : 'The model is not available, so the agents use their rules.'}</span>
                  </span>
                </label>
              )}
              {active && (
                <span id="scn-busy" className="muted scn-busy">
                  {active.scenario === selected.id ? 'Running now' : `“${active.title}” is running`}
                </span>
              )}
            </div>
          </div>

          <div className="scn-shows">
            <h3>What it shows</h3>
            <ul>
              {selected.shows.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </div>

          {selected.expect?.length > 0 && (
            <Expectations
              items={run?.expectations?.length ? run.expectations : selected.expect.map((e) => ({ ...e, status: 'pending', evidence: null }))}
              state={run?.expectations?.length ? run.status : 'idle'}
            />
          )}

          {run ? (
            <RunTrace run={run} runs={runsOfSelected} onPick={setRunId} />
          ) : (
            <p className="scn-empty muted">Not run yet. Each step appears here as it happens, with what the nodes reported.</p>
          )}
        </section>
      )}
    </div>
  );
}

function RunState({ run, compact = false }) {
  const map = {
    running: { icon: LoaderCircle, text: 'Running', cls: 'running' },
    completed: { icon: CircleCheck, text: 'Passed', cls: 'ok' },
    failed: { icon: CircleX, text: 'Failed', cls: 'bad' },
  };
  const s = map[run.status] ?? map.running;
  return (
    <span className={`scn-state ${s.cls}${compact ? ' compact' : ''}`}>
      <s.icon aria-hidden="true" />
      {s.text}
    </span>
  );
}

/** One short sentence for screen readers: the latest step, or the result. */
function announce(run) {
  if (run.status === 'completed') return `Scenario passed. ${run.outcome ?? ''}`;
  if (run.status === 'failed') return `Scenario failed: ${run.error ?? ''}`;
  const step = run.steps.at(-1);
  if (!step) return 'Scenario started.';
  return `Step ${step.index + 1}, ${step.title}: ${step.status === 'ok' ? 'done' : step.status === 'failed' ? 'failed' : 'in progress'}.`;
}

function RunTrace({ run, runs, onPick }) {
  const total = run.ended_at ? formatDuration(durationBetween(run.started_at, run.ended_at)) : null;
  return (
    <div className="scn-run">
      <div className="scn-run-head">
        <h3>
          {run.status === 'running' ? 'Running' : 'Last run'}
        </h3>
        <RunState run={run} />
        <span className="muted">
          started <RelativeTime iso={run.started_at} />
          {total && ` · took ${total}`}
          {run.actor && run.actor !== 'operator' && ` · by ${run.actor}`}
          {run.options?.model && ' · agents talking with the real model'}
        </span>
        {runs.length > 1 && (
          <label className="scn-pick">
            <span className="sr-only">Show an earlier run</span>
            <select className="select" name="run" value={run.id} onChange={(e) => onPick(e.target.value)}>
              {runs.map((r, i) => (
                <option key={r.id} value={r.id}>
                  {i === 0 ? 'Latest' : `Run at ${formatTime(r.started_at)}`} · {r.status === 'completed' ? 'passed' : r.status}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <p className="sr-only" role="status">{announce(run)}</p>
      <ol className="scn-steps">
        {run.steps.map((step) => (
          <li key={step.index} className="scn-step" data-status={step.status}>
            <span className="scn-step-mark" aria-hidden="true">
              {step.status === 'ok' ? <CircleCheck /> : step.status === 'failed' ? <CircleX /> : <LoaderCircle />}
            </span>
            <div className="scn-step-body">
              <div className="scn-step-title">
                <h4>{step.title}</h4>
                <span className="sr-only">{step.status === 'ok' ? 'done' : step.status === 'failed' ? 'failed' : 'in progress'}</span>
                {step.ended_at && <span className="muted scn-step-time">{formatDuration(durationBetween(step.started_at, step.ended_at))}</span>}
              </div>
              {step.detail && <p>{step.detail}</p>}
              {step.facts.length > 0 && (
                <dl className="scn-facts">
                  {step.facts.map((f, i) => (
                    <div key={i}>
                      <dt>{f.label}</dt>
                      <dd>{f.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {step.chat?.length > 0 && (
                <ol className="transcript scn-chat" aria-label="The agents’ conversation">
                  {step.chat.map((m) => (
                    <Message key={m.id} message={m} mine={m.from_node !== 'planner'} />
                  ))}
                </ol>
              )}
              {step.votes?.length > 0 && <Votes votes={step.votes} />}
            </div>
          </li>
        ))}
      </ol>

      {run.status === 'completed' && run.outcome && (
        <Notice tone="ok">
          <strong>What happened</strong>
          <span>{run.outcome}</span>
        </Notice>
      )}
      {run.status === 'failed' && (
        <Notice tone="bad">
          <strong>The scenario stopped</strong>
          <span>{run.error}</span>
          <span>Anything it changed has been undone where it could be; check the step above for details.</span>
        </Notice>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- expectations and votes

const EXPECT_STATE = {
  held: { icon: CircleCheck, cls: 'ok', label: 'Held' },
  broken: { icon: CircleX, cls: 'bad', label: 'Broken' },
  pending: { icon: CircleDashed, cls: 'pending', label: 'Not checked yet' },
};

/** What should happen and what must never happen, each checked by the run. */
function Expectations({ items, state }) {
  const groups = [
    ['should', 'What should happen'],
    ['never', 'What must never happen'],
  ];
  const held = items.filter((e) => e.status === 'held').length;
  const broken = items.filter((e) => e.status === 'broken').length;
  const summary =
    state === 'idle'
      ? 'Each line is checked while the scenario runs.'
      : state === 'running'
        ? `${held + broken} of ${items.length} checked so far.`
        : broken
          ? `${broken} of ${items.length} did not hold.`
          : held === items.length
            ? `All ${items.length} held.`
            : `${held} of ${items.length} held; the rest were not reached.`;
  return (
    <div className="scn-expect">
      <div className="scn-expect-head">
        <h3>Right and wrong</h3>
        <span className="muted small">{summary}</span>
      </div>
      <div className="scn-expect-groups">
        {groups.map(([kind, title]) => {
          const list = items.filter((e) => e.kind === kind);
          if (!list.length) return null;
          return (
            <section key={kind} className="scn-expect-group" data-kind={kind} aria-label={title}>
              <h4>{title}</h4>
              <ul>
                {list.map((e) => {
                  const st = e.status === 'pending' && state !== 'idle' && state !== 'running' ? { ...EXPECT_STATE.pending, label: 'Not reached' } : EXPECT_STATE[e.status] ?? EXPECT_STATE.pending;
                  return (
                    <li key={e.id} data-status={e.status}>
                      <st.icon aria-hidden="true" className={st.cls} />
                      <div>
                        <p>
                          {e.text}
                          <span className="sr-only"> — {st.label}</span>
                        </p>
                        {e.evidence && <p className="scn-evidence">{e.evidence}</p>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}

const VOTE_TONE = (vote) => (/^(agrees|valid|approves$)/.test(vote) ? 'ok' : /^(objects|concern|refuses)/.test(vote) ? 'warn' : /^approves anyway/.test(vote) ? 'warn' : /^propos/.test(vote) ? 'plan' : 'neutral');

/** Who decided what, and on what basis. */
function Votes({ votes }) {
  return (
    <div className="scn-votes">
      <table>
        <caption className="sr-only">Who decided what, and why</caption>
        <thead>
          <tr>
            <th scope="col">Who</th>
            <th scope="col">Says</th>
            <th scope="col">Based on</th>
          </tr>
        </thead>
        <tbody>
          {votes.map((v, i) => (
            <tr key={i}>
              <th scope="row">
                <strong>{v.who}</strong>
                <span className="muted small">{v.role}{v.node ? ` · ${v.node}` : ''}</span>
              </th>
              <td>
                <span className="scn-vote" data-tone={VOTE_TONE(v.vote)}>{v.vote}</span>
              </td>
              <td className="secondary">{v.basis}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

