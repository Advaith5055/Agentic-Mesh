import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMesh, waitFor, mockClient, testConfig } from './helpers.js';
import { startServer } from '../src/server.js';
import { openDatabase } from '../src/db/database.js';
import { MemoryNetwork, MemoryTransport } from '../src/p2p/transport.js';
import { silentLogger } from '../src/logger.js';
import { similarity } from '../src/agents/brain.js';

const say = (act, message, extra = {}) => ({ act, message, ...extra });
const acts = (node, conversationId) => node.comms.conversation(conversationId).messages.map((m) => m.act);

async function reviewed(planner, prompt) {
  const task = planner.submitTask(prompt);
  await waitFor(() => planner.tasks.get(task.id).status === 'AWAITING_APPROVAL', { message: 'awaiting approval', timeout: 8000 });
  return planner.tasks.get(task.id);
}

test('each node has its own brain: identity, tools, allowed acts and fingerprint differ', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner'],
    ['executor-1', 'executor', [], { AGENT_NAME: 'Quartermaster', AGENT_PERSONA: 'Counts everything twice.' }],
    ['router-1', 'router'],
  ]);
  try {
    const { 'planner-1': planner, 'executor-1': executor, 'router-1': router } = mesh.nodes;
    const a = planner.brain.profile();
    const b = executor.brain.profile();
    assert.equal(a.name, 'Strategist');
    assert.equal(b.name, 'Quartermaster');
    assert.equal(b.persona, 'Counts everything twice.');
    assert.notEqual(a.fingerprint, b.fingerprint);
    assert.ok(a.tools.some((t) => t.name === 'replan'));
    assert.ok(!b.tools.some((t) => t.name === 'replan'), 'an executor agent cannot re-plan');
    assert.deepEqual(b.acts.review, ['agree', 'concern', 'question']);
    assert.equal(router.brain, null, 'routers have no agent');
    // Profiles travel in heartbeats, so each node knows the other's brain.
    await waitFor(() => planner.presence.list().find((p) => p.node_id === 'executor-1')?.agent?.name === 'Quartermaster', { message: 'profile via heartbeat' });
  } finally {
    await mesh.stop();
  }
});

test('plan review: the executor agent checks the plan on its own replica and agrees; the verdict travels with the task', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [
      { summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Snacks' } }] },
      say('propose', 'One step: add the Snacks category, exactly as asked.'),
    ]],
    ['executor-1', 'executor', [say('agree', 'It applies cleanly on my copy and only adds a row. Agreed.')]],
  ]);
  try {
    const { 'planner-1': planner, 'executor-1': executor } = mesh.nodes;
    const task = await reviewed(planner, 'Add a Snacks category');
    assert.equal(task.agent_review.outcome, 'agreed');
    assert.equal(task.agent_review.reviewer_agent, 'Operator');
    assert.equal(task.agent_review.plan_version, 1);

    const conv = planner.comms.conversation(task.agent_review.conversation_id);
    assert.equal(conv.conversation.status, 'agreed');
    assert.deepEqual(conv.messages.map((m) => [m.from_node, m.act]), [['planner-1', 'propose'], ['executor-1', 'agree']]);
    assert.equal(conv.messages[0].plan.version, 1);
    assert.equal(conv.messages[1].meta.source, 'model');
    assert.equal(conv.messages[1].meta.check.ok, true, 'the reviewer ran check_plan on its own replica');

    // The executor's node stored the same conversation, and the reviewed task.
    await waitFor(() => executor.comms.getConversation(conv.conversation.id)?.status === 'agreed', { message: 'conversation replicated' });
    await waitFor(() => executor.tasks.get(task.id)?.agent_review?.outcome === 'agreed', { message: 'task review replicated' });
    assert.equal(executor.comms.conversation(conv.conversation.id).messages.length, 2);
    // Both agents remember it.
    assert.match(planner.brain.memories().at(-1), /agreed on plan v1/);
    await waitFor(() => executor.brain.memories().length === 1, { message: 'reviewer memory' });
  } finally {
    await mesh.stop();
  }
});

test('an objection makes the planner agent revise the plan, and the reviewer then agrees to version 2', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [
      // v1 adds a category nobody asked for
      { summary: 'x', operations: [
        { op: 'INSERT', table: 'categories', data: { name: 'Snacks' } },
        { op: 'INSERT', table: 'categories', data: { name: 'Drinks' } },
      ] },
      say('propose', 'Adds Snacks and Drinks.'),
      say('revise', 'Fair point, I will drop Drinks.'),
      { summary: 'y', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Snacks' } }] },
    ]],
    ['executor-1', 'executor', [
      say('concern', 'Step 2 adds a Drinks category, but the request only asks for Snacks.'),
      say('agree', 'Version 2 does exactly what was asked.'),
    ]],
  ]);
  try {
    const { 'planner-1': planner } = mesh.nodes;
    const task = await reviewed(planner, 'Add a Snacks category');
    assert.equal(task.steps.length, 1, 'the approval queue shows the revised plan');
    assert.equal(task.agent_review.outcome, 'agreed');
    assert.equal(task.agent_review.plan_version, 2);
    const id = task.agent_review.conversation_id;
    assert.deepEqual(acts(planner, id), ['propose', 'concern', 'revise', 'agree']);
    const revise = planner.comms.conversation(id).messages[2];
    assert.equal(revise.plan.version, 2);
    assert.ok(revise.meta.tools.some((t) => t.tool === 'replan'));
    // The objection was handed to the planner model as feedback.
    const replanCall = planner.client.calls.find((c) => c.purpose === 'plan' && /objected/.test(c.messages.at(-1).content));
    assert.ok(replanCall, 'planner re-planned with the objection');
    assert.ok(planner.audit.list({ taskId: task.id, limit: 50 }).some((e) => e.action === 'PLAN_REVISED'));
  } finally {
    await mesh.stop();
  }
});

for (const [policy, overrideText] of [
  ['grounded', /may not use \("agree"\)/], // grounded: with failing evidence, "agree" is not even an allowed act
  ['model', /does not apply cleanly/], // model policy: the act is allowed, but the evidence guard still overrides it
]) test(`guardrail (${policy} policy): a reviewer cannot agree to a plan that fails on its own replica; no agreement blocks auto-approval`, async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [
      { summary: 'x', operations: [{ op: 'INSERT', table: 'items', data: { name: 'Ghost Bun', sku: 'GHO-1', price: 2, stock: 1, category: 'Ghosts' } }] },
      say('propose', 'Adds one item to Ghosts.'),
    ], { AGENT_MAX_TURNS: '2', AUTO_APPROVE_LOW_RISK: 'true', AGENT_POLICY: policy }],
    ['executor-1', 'executor', [say('agree', 'Looks fine to me.')], { AGENT_POLICY: policy }],
  ]);
  try {
    const { 'planner-1': planner, 'executor-1': executor } = mesh.nodes;
    // Divergent replicas: the category exists only in the planner's copy (written behind replication's back).
    planner.db.prepare("INSERT INTO categories (id, name, created_at) VALUES ('0b7e1a52-6f0e-4c2a-9a51-3d6f2f0c9a11', 'Ghosts', '2026-01-01T00:00:00Z')").run();
    const task = await reviewed(planner, 'Add a Ghost Bun to Ghosts');
    const reply = planner.comms.conversation(task.agent_review.conversation_id).messages[1];
    assert.equal(reply.act, 'concern', 'the model said agree; the harness changed it');
    assert.match(reply.meta.override, overrideText);
    assert.equal(reply.meta.check.ok, false);
    assert.equal(task.agent_review.outcome, 'disagreed');
    assert.equal(planner.tasks.get(task.id).status, 'AWAITING_APPROVAL', 'low risk, but not auto-approved');
    assert.equal(executor.brain.profile().stats.overrides, 1);
  } finally {
    await mesh.stop();
  }
});

test('scope_check: items in a category the plan creates are in scope; unrelated and missing rows are flagged', async () => {
  const mesh = await startMesh([['planner-1', 'planner']]);
  try {
    const { brain, db } = mesh.nodes['planner-1'];
    db.prepare("INSERT INTO categories (id, name, created_at) VALUES ('7d2c1f0e-0b1a-4c3d-9e8f-1a2b3c4d5e6f', 'Tea', '2026-01-01T00:00:00Z')").run();
    for (const [id, name, sku] of [['5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', 'Green Tea', 'GRN-1'], ['6b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e', 'Coffee Beans', 'COF-1']]) {
      db.prepare("INSERT INTO items (id, name, sku, price, stock, category_id, created_at) VALUES (?, ?, ?, 3, 5, '7d2c1f0e-0b1a-4c3d-9e8f-1a2b3c4d5e6f', '2026-01-01T00:00:00Z')").run(id, name, sku);
    }
    const snacksId = '8e3d4f5a-6b7c-4d8e-8f9a-0b1c2d3e4f5a';
    const ok = brain.scopeCheck([
      { description: 'Add the Snacks category', op: { op: 'INSERT', table: 'categories', data: { id: snacksId, name: 'Snacks' } } },
      { description: 'Add Salted Crisps', op: { op: 'INSERT', table: 'items', data: { name: 'Salted Crisps', sku: 'SAL-1', category_id: snacksId } } },
    ], 'Add a few snack items');
    assert.equal(ok.ok, true, ok.lines.join(' '));

    const off = brain.scopeCheck([
      { description: 'Set Coffee Beans stock to 20', op: { op: 'UPDATE', table: 'items', data: { stock: 20 }, where: { sku: 'COF-1' } }, before: { name: 'Coffee Beans', sku: 'COF-1', category_id: null } },
    ], 'Set the stock of Green Tea to 20');
    assert.deepEqual(off.issues.map((i) => i.code).sort(), ['scope_extra', 'scope_missing']);
    assert.match(off.lines.join(' '), /Green Tea \(GRN-1\), but no step changes it/);
  } finally {
    await mesh.stop();
  }
});

test('echo guard: a reply that repeats the other agent is replaced', async () => {
  const proposal = 'This plan adds the Snacks category exactly as the request asks, nothing more.';
  const mesh = await startMesh([
    ['planner-1', 'planner', [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Snacks' } }] }, say('propose', proposal)]],
    ['executor-1', 'executor', [say('agree', 'This plan adds the Snacks category exactly as the request asks, nothing more!')]],
  ]);
  try {
    const { 'planner-1': planner } = mesh.nodes;
    const task = await reviewed(planner, 'Add a Snacks category');
    const reply = planner.comms.conversation(task.agent_review.conversation_id).messages[1];
    assert.equal(reply.act, 'agree');
    assert.match(reply.meta.override, /Repeated what Strategist already said/);
    assert.ok(similarity(reply.content, proposal) < 0.6);
    assert.equal(similarity('a b c', ''), 0);
  } finally {
    await mesh.stop();
  }
});

test('a length instruction the model copies into its reply is removed (real model output)', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Snacks' } }] }, say('propose', 'Adds the Snacks category.')]],
    ['executor-1', 'executor', [say('agree', 'The plan adds Snacks and nothing else, so I agree. One or two sentences.')]],
  ]);
  try {
    const { 'planner-1': planner } = mesh.nodes;
    const task = await reviewed(planner, 'Add a Snacks category');
    const reply = planner.comms.conversation(task.agent_review.conversation_id).messages[1];
    assert.equal(reply.content, 'The plan adds Snacks and nothing else, so I agree.');
    assert.match(reply.meta.override, /copied into its reply/);
  } finally {
    await mesh.stop();
  }
});

test('grounded review stops early when re-planning cannot fix the objection', async () => {
  const twoCategories = { summary: 'x', operations: [
    { op: 'INSERT', table: 'categories', data: { name: 'Snacks' } },
    { op: 'INSERT', table: 'categories', data: { name: 'Drinks' } },
  ] };
  const mesh = await startMesh([
    // The re-plan returns the same plan: the objection cannot be fixed.
    ['planner-1', 'planner', [twoCategories, say('propose', 'Adds Snacks and Drinks.'), say('revise', 'I will drop Drinks.'), twoCategories]],
    ['executor-1', 'executor'], // rules only
  ]);
  try {
    const { 'planner-1': planner } = mesh.nodes;
    const task = await reviewed(planner, 'Add a Snacks category');
    const { conversation, messages } = planner.comms.conversation(task.agent_review.conversation_id);
    assert.deepEqual(messages.map((m) => m.act), ['propose', 'concern', 'answer', 'concern']);
    assert.match(messages[2].content, /same plan again/);
    assert.equal(task.agent_review.outcome, 'disagreed');
    assert.ok(conversation.turns < conversation.max_turns, 'stopped before the turn limit');
    assert.match(task.agent_review.reason, /Drinks/);
    assert.equal(task.steps.length, 2, 'plan version 1 still stands for the person to decide');
  } finally {
    await mesh.stop();
  }
});

test('without a model both agents still review with their rules', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Tools' } }] }]],
    ['executor-1', 'executor'], // no replies: every model call fails
  ]);
  try {
    const task = await reviewed(mesh.nodes['planner-1'], 'Add a Tools category');
    assert.equal(task.agent_review.outcome, 'agreed');
    const messages = mesh.nodes['planner-1'].comms.conversation(task.agent_review.conversation_id).messages;
    assert.deepEqual(messages.map((m) => m.meta.source), ['rules', 'rules']);
    assert.match(messages[1].content, /apply cleanly/);
  } finally {
    await mesh.stop();
  }
});

test('if the reviewing agent never answers, the plan still reaches a person', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Tea' } }] }], { AGENT_REPLY_TIMEOUT_MS: '300' }],
    ['executor-1', 'executor'],
  ]);
  try {
    mesh.nodes['executor-1'].comms.handle = () => {}; // deaf agent
    const task = await reviewed(mesh.nodes['planner-1'], 'Add a Tea category');
    assert.equal(task.agent_review.outcome, 'no-reply');
    assert.equal(mesh.nodes['planner-1'].comms.getConversation(task.agent_review.conversation_id).status, 'no-reply');
  } finally {
    await mesh.stop();
  }
});

test('discussion: agents take turns, observe their own data, and the summary can carry a request for a person', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [
      say('idea', 'Nothing is in stock yet; we could start with a Bakery category.'),
      say('question', 'Should it start with bread only?'),
      say('summary', 'We agreed to add a Bakery category first.', { request: 'Add a Bakery category' }),
    ], { AGENT_MAX_TURNS: '4' }],
    ['executor-1', 'executor', [
      say('answer', 'My copy has no categories either, so that would be the first one.'),
      say('done', 'Yes, bread only to start.'),
    ]],
  ]);
  try {
    const { 'planner-1': planner, 'executor-1': executor } = mesh.nodes;
    const conv = planner.comms.startDiscussion({ topic: 'How should we start the inventory?' });
    assert.equal(conv.status, 'open');
    await waitFor(() => planner.comms.getConversation(conv.id).status === 'closed', { message: 'discussion closed', timeout: 8000 });
    const { conversation, messages } = planner.comms.conversation(conv.id);
    assert.deepEqual(messages.map((m) => `${m.from_node}:${m.act}`), [
      'planner-1:idea', 'executor-1:answer', 'planner-1:question', 'executor-1:done', 'planner-1:summary',
    ]);
    assert.deepEqual(messages.map((m) => m.turn), [1, 2, 3, 4, 5]);
    assert.equal(conversation.outcome.request, 'Add a Bakery category');
    // The agents looked at their own data before speaking.
    assert.match(planner.client.calls.find((c) => c.purpose === 'dialogue').messages[1].content, /0 categories, 0 items and 0 suppliers/);
    await waitFor(() => executor.comms.conversation(conv.id).messages.length === 5, { message: 'executor stored all turns' });
    // Nothing was planned or written: a request only becomes a task when a person submits it.
    assert.equal(planner.tasks.list().length, 0);
  } finally {
    await mesh.stop();
  }
});

test('a discussion needs another agent online, and only its initiator can stop it', async () => {
  const mesh = await startMesh([['planner-1', 'planner'], ['executor-1', 'executor']]);
  try {
    const { 'planner-1': planner, 'executor-1': executor } = mesh.nodes;
    assert.throws(() => planner.comms.startDiscussion({ topic: ' ' }), /something to discuss/);
    assert.throws(() => planner.comms.startDiscussion({ topic: 'x', withNode: 'nobody' }), (e) => e.status === 503);
    const conv = planner.comms.startDiscussion({ topic: 'Anything to restock?' });
    await waitFor(() => executor.comms.getConversation(conv.id), { message: 'executor sees the conversation' });
    assert.throws(() => executor.comms.stop(conv.id), (e) => e.code === 'NOT_OWNER');
    planner.comms.stop(conv.id);
    await waitFor(() => ['stopped', 'closed'].includes(planner.comms.getConversation(conv.id).status), { message: 'stopped' });
  } finally {
    await mesh.stop();
  }
});

test('a plan left in PLANNED by a restart goes to a person, marked as interrupted', async () => {
  const mesh = await startMesh([['planner-1', 'planner', [{ summary: 'x', operations: [{ op: 'INSERT', table: 'categories', data: { name: 'Rice' } }] }]]]);
  try {
    const { 'planner-1': planner } = mesh.nodes;
    planner.tasks.deliberate = () => new Promise(() => {}); // the node "dies" mid-dialogue
    const task = planner.submitTask('Add a Rice category');
    await waitFor(() => planner.tasks.get(task.id).status === 'PLANNED' && planner.tasks.get(task.id).steps.length === 1, { message: 'planned' });
    planner.tasks.resumePlanned();
    const resumed = planner.tasks.get(task.id);
    assert.equal(resumed.status, 'AWAITING_APPROVAL');
    assert.equal(resumed.agent_review.outcome, 'interrupted');
  } finally {
    await mesh.stop();
  }
});

test('REST: /api/agents shows both brains; a discussion started over HTTP is readable and stoppable', async () => {
  const network = new MemoryNetwork();
  const boot = (id, role, replies) =>
    startServer(testConfig(id, role, { API_PORT: '0', HOST: '127.0.0.1', SERVE_DASHBOARDS: 'false' }), {
      transport: new MemoryTransport(network, `peer-${id}`),
      modelClient: Object.assign(mockClient(replies), { listModels: async () => ({ available: true, models: [{ name: 'mock-model' }], error: null }), version: async () => 'mock', host: 'mock://ollama' }),
      logger: silentLogger,
      db: openDatabase(':memory:'),
    });
  const planner = await boot('planner-api', 'planner', []);
  const executor = await boot('executor-api', 'executor', []);
  const router = await boot('router-api', 'router', []);
  const call = async (server, method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-operator': 'api-test' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    await waitFor(async () => (await call(planner, 'GET', '/api/agents')).body.peers.some((p) => p.name === 'Operator'), { message: 'peer brain listed' });
    const agents = (await call(planner, 'GET', '/api/agents')).body;
    assert.equal(agents.self.name, 'Strategist');

    assert.equal((await call(planner, 'POST', '/api/conversations', { topic: '' })).status, 400);
    const started = await call(planner, 'POST', '/api/conversations', { topic: 'What should we stock first?', maxTurns: 6 });
    assert.equal(started.status, 202);
    const id = started.body.conversation.id;
    assert.equal((await call(executor, 'POST', `/api/conversations/${id}/stop`)).status, 409, 'only the initiator can stop it');
    await call(planner, 'POST', `/api/conversations/${id}/stop`);
    await waitFor(async () => (await call(planner, 'GET', `/api/conversations/${id}`)).body.conversation.status !== 'open', { message: 'stopped' });
    assert.ok((await call(planner, 'GET', '/api/conversations')).body.conversations.some((c) => c.id === id));
    assert.equal((await call(planner, 'GET', '/api/conversations/nope')).status, 404);
    assert.equal((await call(router, 'POST', '/api/conversations', { topic: 'Hi' })).status, 409, 'routers have no agent');
    const audit = (await call(planner, 'GET', '/api/audit?limit=20')).body.events;
    assert.ok(audit.some((e) => e.action === 'DISCUSSION_STARTED' && e.actor === 'api-test'), 'starting a discussion is audited');
  } finally {
    await Promise.all([planner.stop(), executor.stop(), router.stop()]);
  }
});

test('fact check: a reviewing agent without a model still answers with the real numbers for the items mentioned', async () => {
  const mesh = await startMesh([
    ['planner-1', 'planner', [
      say('idea', 'Black Coffee is running low, so we should restock 20.'),
      say('done', 'Fair, then Green Tea first.'),
      say('summary', 'Green Tea is the item that is actually low.'),
    ]],
    ['executor-1', 'executor'], // rules only
  ]);
  try {
    const { 'planner-1': planner, 'executor-1': executor } = mesh.nodes;
    executor.submitMutations([
      { op: 'INSERT', table: 'categories', data: { name: 'Beverages' } },
      { op: 'INSERT', table: 'items', data: { name: 'Black Coffee', sku: 'COF-01', price: 3.2, stock: 25, category: 'Beverages' } },
      { op: 'INSERT', table: 'items', data: { name: 'Green Tea', sku: 'TEA-01', price: 4.5, stock: 3, category: 'Beverages' } },
    ]);
    await waitFor(() => planner.db.prepare('SELECT COUNT(*) AS n FROM items').get().n === 2, { message: 'replicated' });
    const conv = planner.comms.startDiscussion({ topic: 'What should we restock?' });
    await waitFor(() => planner.comms.getConversation(conv.id).status === 'closed', { message: 'closed', timeout: 8000 });
    const reply = planner.comms.conversation(conv.id).messages[1];
    assert.equal(reply.act, 'answer');
    assert.match(reply.content, /Black Coffee \(COF-01\) has 25 in stock at 3.2, which is not low/);
    assert.ok(reply.meta.tools.some((t) => t.tool === 'fact_check'));
  } finally {
    await mesh.stop();
  }
});
