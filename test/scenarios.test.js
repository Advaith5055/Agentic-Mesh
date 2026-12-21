import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startServer } from '../src/server.js';
import { openDatabase } from '../src/db/database.js';
import { MemoryNetwork, MemoryTransport } from '../src/p2p/transport.js';
import { silentLogger } from '../src/logger.js';
import { ScenarioRunner } from '../src/scenarios/runner.js';
import { mockClient, waitFor, testConfig } from './helpers.js';

/** A runner on a stand-in node: enough for the sandbox scenarios, which build their own mesh. */
function sandboxRunner({ pace = 0 } = {}) {
  const events = [];
  const node = { events: new EventEmitter(), audit: { append: (e) => events.push(e.action) }, config: {} };
  return { runner: new ScenarioRunner(node, { pace }), audits: events };
}

async function runToEnd(runner, id) {
  runner.start(id);
  await runner.done;
  return runner.runs[0];
}

const facts = (run) => Object.fromEntries(run.steps.flatMap((s) => s.facts.map((f) => [f.label, f.value])));

test('same-SKU scenario: both nodes refuse the duplicate, then one resolution settles it on both', async () => {
  const { runner, audits } = sandboxRunner();
  const run = await runToEnd(runner, 'same-sku');
  assert.equal(run.status, 'completed', run.error);
  const f = facts(run);
  assert.equal(f['Alpha keeps'], 'Desk Lamp');
  assert.equal(f['Bravo keeps'], 'Reading Lamp');
  assert.match(f["Alpha refused Bravo's insert"], /LAMP-01/);
  assert.match(f.Clocks, /^equal on both/);
  assert.match(f.Chosen, /LAMP-02/);
  assert.equal(f['Alpha holds'], 'Desk Lamp LAMP-01 · Reading Lamp LAMP-02');
  assert.equal(f['Bravo holds'], f['Alpha holds'], 'one resolution leaves both replicas identical');
  assert.equal(f['Open conflicts'], '0 on Alpha, 0 on Bravo');
  assert.deepEqual(audits, ['SCENARIO_STARTED', 'SCENARIO_FINISHED']);
});

test('out-of-order scenario: the early item is held back, then applied after its category', async () => {
  const { runner } = sandboxRunner();
  const run = await runToEnd(runner, 'out-of-order');
  assert.equal(run.status, 'completed', run.error);
  const f = facts(run);
  assert.equal(f['Held back'], 'INSERT items (Alpha 2)');
  assert.equal(f['Items on Bravo'], '0');
  assert.equal(f['Applied on Bravo, in order'], 'categories (applied) → items (applied)');
  assert.equal(f.Conflicts, '0');
});

const expectations = (run) => Object.fromEntries(run.expectations.map((e) => [e.id, e.status]));
const allHeld = (run) => assert.deepEqual(Object.entries(expectations(run)).filter(([, st]) => st !== 'held'), [], JSON.stringify(run.expectations, null, 1));

test('agents-disagree scenario: the reviewer objects with evidence, re-planning cannot fix it, a person decides', async () => {
  const { runner } = sandboxRunner();
  const run = await runToEnd(runner, 'agents-disagree');
  assert.equal(run.status, 'completed', run.error);
  allHeld(run);
  const f = facts(run);
  assert.equal(f['Prices on executor'], 'Black Coffee 3.2 · Green Tea 4.5 · Oat Milk 2.2', 'nothing was written');
  const talk = run.steps.find((st) => st.chat);
  assert.deepEqual(talk.chat.slice(0, 2).map((m) => [m.from_node, m.act]), [['planner', 'propose'], ['executor', 'concern']]);
  assert.ok(talk.chat[1].meta.tools.some((t) => t.tool === 'scope_check'));
  assert.equal(talk.chat[1].meta.observations, undefined, 'long observation lists are not sent to the dashboard');
  const votes = run.steps.find((st) => st.votes).votes;
  assert.deepEqual(votes.map((v) => v.vote), ['proposes version 1', 'objects', 'valid (version 1)', 'not yet']);
});

test('agents-fix-plan scenario: an objection leads to version 2, three checks and a person, and only version 2 is written', async () => {
  const { runner } = sandboxRunner();
  const run = await runToEnd(runner, 'agents-fix-plan');
  assert.equal(run.status, 'completed', run.error);
  allHeld(run);
  const talk = run.steps.find((st) => st.chat).chat;
  assert.deepEqual(talk.map((m) => [m.from_node, m.act, m.plan?.version ?? null]), [
    ['planner', 'propose', 1],
    ['executor', 'concern', null],
    ['planner', 'revise', 2],
    ['executor', 'agree', null],
  ]);
  const votes = run.steps.find((st) => st.votes).votes;
  assert.ok(votes.some((v) => v.vote === 'valid (version 1)' && /3 steps/.test(v.basis)), 'votes are matched to their version');
  assert.ok(votes.some((v) => v.vote === 'valid (version 2)' && /1 step /.test(v.basis)));
  assert.match(facts(run)['Prices on validator'], /Green Tea 4\.05/);
});

test('model-overruled scenario: the model agrees to a stale plan, the guardrail and the executor refuse it', async () => {
  // At the dashboard's own pace: the pauses give the sale time to reach the planner some other way.
  const { runner } = sandboxRunner({ pace: 650 });
  const run = await runToEnd(runner, 'model-overruled');
  assert.equal(run.status, 'completed', run.error);
  allHeld(run);
  const reply = run.steps.find((st) => st.chat).chat.find((m) => m.from_node === 'executor');
  assert.equal(reply.act, 'concern');
  assert.match(reply.meta.override, /Changed "agree" to "concern"/);
  assert.equal(reply.meta.scripted, true, 'the scripted "model" reply is labelled as scripted, not as the model');
  assert.match(facts(run).Task, /^FAILED: Step 2: "Oat Milk" changed after the plan was made: stock is 5 on this copy, the plan expected 20/);
});

test('expectations that a run never reaches stay pending; an unknown one is an error', async () => {
  const { runner } = sandboxRunner();
  const scenario = { id: 'x', title: 'x', where: 'sandbox', summary: '', shows: [], expect: [{ id: 'a', kind: 'should', text: 'A' }, { id: 'b', kind: 'never', text: 'B' }] };
  const { SCENARIOS } = await import('../src/scenarios/library.js');
  SCENARIOS.push({ ...scenario, run: async (ctx) => { ctx.expect('a', false, 'did not happen'); ctx.expect('a', true); ctx.expect('nope', true); } });
  try {
    const run = await runToEnd(runner, 'x');
    assert.equal(run.status, 'failed');
    assert.match(run.error, /Unknown expectation "nope"/);
    assert.deepEqual(expectations(run), { a: 'broken', b: 'pending' }, 'a broken expectation stays broken');
    assert.equal(run.expectations[0].evidence, 'did not happen');
  } finally {
    SCENARIOS.pop();
  }
});

test('a failing step fails the run, runs clean-ups, and frees the runner', async () => {
  const { runner } = sandboxRunner();
  // The live partition scenario needs two nodes; the stand-in node has none.
  runner.node.peersView = () => [];
  runner.node.config = { role: 'planner', nodeId: 'solo' };
  const run = await runToEnd(runner, 'partition');
  assert.equal(run.status, 'failed');
  assert.match(run.error, /needs two online nodes/);
  assert.equal(run.steps[0].status, 'failed');
  assert.equal(runner.active, null);
});

async function bootPair() {
  const network = new MemoryNetwork();
  const boot = async (id, role) => {
    const client = Object.assign(mockClient([]), {
      listModels: async () => ({ available: true, models: [{ name: 'mock-model' }], error: null }),
      version: async () => 'mock',
      host: 'mock://ollama',
    });
    const running = await startServer(testConfig(id, role, { API_PORT: '0', HOST: '127.0.0.1', SERVE_DASHBOARDS: 'false', AGENT_DIALOGUE: 'false' }), {
      transport: new MemoryTransport(network, `peer-${id}`),
      modelClient: client,
      logger: silentLogger,
      db: openDatabase(':memory:'),
    });
    const base = `http://127.0.0.1:${running.port}`;
    running.node.config.publicApiUrl = base; // so the other node can reach this one's API
    running.node.scenarios.pace = 0;
    const call = async (method, path, body) => {
      const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-operator': 'scenario-test' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    return { running, call, node: running.node };
  };
  const planner = await boot('planner-scn', 'planner');
  const executor = await boot('executor-scn', 'executor');
  await waitFor(() => [planner, executor].every((n) => n.node.peersView().some((p) => !p.self && p.status === 'online' && p.api_url?.startsWith('http://127.0.0.1'))), { timeout: 5000, message: 'both nodes to see each other' });
  return { planner, executor, stop: () => Promise.all([planner.running.stop(), executor.running.stop()]) };
}

test('REST: fault switch and the live partition scenario on two real nodes', async () => {
  const mesh = await bootPair();
  const { planner, executor } = mesh;
  try {
    assert.equal((await planner.call('POST', '/api/faults', { isolate: 'soon' })).status, 400);
    assert.equal((await planner.call('GET', '/api/faults')).body.isolated, false);

    const list = await planner.call('GET', '/api/scenarios');
    assert.deepEqual(list.body.scenarios.map((s) => s.id), ['partition', 'same-sku', 'out-of-order', 'agents-disagree', 'agents-fix-plan', 'model-overruled']);
    assert.ok(list.body.scenarios.find((s) => s.id === 'agents-fix-plan').expect.length > 0);
    assert.equal((await planner.call('POST', '/api/scenarios/nope/run')).status, 404);

    const started = await planner.call('POST', '/api/scenarios/partition/run');
    assert.equal(started.status, 202);
    const busy = await planner.call('POST', '/api/scenarios/same-sku/run');
    assert.equal(busy.status, 409, 'one scenario at a time');

    let run;
    await waitFor(async () => {
      run = (await planner.call('GET', `/api/scenarios/runs/${started.body.run.id}`)).body.run;
      return run.status !== 'running';
    }, { timeout: 45_000, interval: 200, message: 'the partition scenario to finish' });
    assert.equal(run.status, 'completed', `${run.error}\n${JSON.stringify(run.steps, null, 1)}`);
    assert.equal(run.steps.length, 7);
    const f = facts(run);
    const caughtUp = Object.entries(f).find(([label]) => /^SCN-\w+ on /.test(label));
    assert.match(caughtUp?.[1] ?? '', /stock 7$/, 'the observer ends with the sale applied (10 - 3)');

    // Healed, and the clean-up replicated to both.
    assert.equal(planner.node.faults.status().isolated, false);
    for (const n of [planner.node, executor.node]) {
      assert.equal(n.db.prepare("SELECT COUNT(*) AS n FROM items WHERE sku LIKE 'SCN-%'").get().n, 0);
      assert.equal(n.db.prepare("SELECT COUNT(*) AS n FROM mesh_conflicts").get().n, 0);
    }
    const actions = planner.node.db.prepare("SELECT action FROM audit_events WHERE action LIKE 'FAULT_%' OR action LIKE 'SCENARIO_%' ORDER BY rowid").all().map((r) => r.action);
    assert.deepEqual(actions, ['SCENARIO_STARTED', 'FAULT_ISOLATE', 'FAULT_HEAL', 'SCENARIO_FINISHED']);
  } finally {
    await mesh.stop();
  }
});
