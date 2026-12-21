/**
 * Agent communication layer: typed messages between the agents of different nodes over the
 * libp2p topic mesh:agents. Every node stores every conversation it hears, so the whole mesh can
 * watch two agents plan together.
 *
 * Wire messages
 *   CONVERSATION   { conversation }                     created or status changed (owner: initiator)
 *   AGENT_MESSAGE  { message, conversation }            one turn, addressed to one agent
 *   AGENT_STATE    { node_id, agent, state, conversation_id }   thinking / idle
 *
 * Turn-taking: the initiator runs the conversation (opens it, waits for each reply, decides
 * when it ends); the responder answers every message addressed to it while the conversation is
 * open. Each side speaks only when addressed, so turns strictly alternate.
 *
 * Three kinds of conversation
 *   plan-review  planner agent proposes a task's plan; reviewing agent checks it on its own
 *                replica and agrees, asks or objects; planner answers or revises (re-plans).
 *                Ends when the reviewer agrees, after max turns, or when no reply arrives.
 *   discussion   free planning conversation on a topic; ends with a summary that may contain a
 *                concrete request a person can turn into a task.
 *   answer-check a question was answered on the planner (no data changes); the agent on another
 *                node answers the same question from its own replica and compares the answers
 *                and both replicas' data fingerprints. No model on either side: two turns.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { nowIso, parseJson } from '../db/database.js';
import { ACTS } from './brain.js';
import { ActivityType } from './activity.js';
import { clockGap } from '../db/fingerprint.js';

const FINAL = new Set(['agreed', 'disagreed', 'closed', 'no-reply', 'interrupted', 'stopped']);

export class CommsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class AgentComms extends EventEmitter {
  /**
   * @param {object} deps
   * @param {object} deps.db
   * @param {string} deps.nodeId
   * @param {import('./brain.js').AgentBrain} deps.brain
   * @param {Function} deps.publish        (message) => void on mesh:agents
   * @param {object} deps.activity
   * @param {Function} deps.peerAgents     () => [{ node_id, role, status, agent }] other nodes' agents
   * @param {Function} [deps.revisePlan]   async (taskId, feedback) => { ok, steps, error }
   * @param {Function} [deps.answerFor]    (question) => { summary } | null, from this replica
   * @param {Function} [deps.dataState]    () => { fingerprint: { hash, rows }, clock }
   * @param {object} deps.options          { maxTurns, replyTimeoutMs }
   */
  constructor({ db, nodeId, brain, publish, activity, peerAgents, revisePlan = null, answerFor = null, dataState = null, options = {}, logger = null }) {
    super();
    Object.assign(this, { db, nodeId, brain, publish, activity, peerAgents, revisePlan, answerFor, dataState, logger });
    this.maxTurns = options.maxTurns ?? 6;
    // grounded: verdicts follow the tools' evidence and the model words them (default; right for
    // small models). model: the model chooses agree/concern/question itself, within guardrails.
    this.policy = options.policy === 'model' ? 'model' : 'grounded';
    this.replyTimeoutMs = options.replyTimeoutMs ?? 120_000;
    this.waiting = new Map(); // conversationId -> { afterTurn, resolve, reject, timer }
    this.responding = new Map(); // conversationId -> promise chain
    this.stopped = new Set();
    this.states = new Map(); // node_id -> latest AGENT_STATE

    brain.on('state', (state) => {
      this.states.set(state.node_id, state);
      this.publish({ type: 'AGENT_STATE', ...state });
      this.emit('state', state);
    });

    this.stmts = {
      getConv: db.prepare('SELECT * FROM agent_conversations WHERE id = ?'),
      insertConv: db.prepare(`INSERT INTO agent_conversations (id, kind, topic, task_id, initiator, responder, status, turns, max_turns, outcome, revision, created_at, updated_at)
        VALUES (@id, @kind, @topic, @task_id, @initiator, @responder, @status, @turns, @max_turns, @outcome, @revision, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET status = excluded.status, turns = excluded.turns, outcome = excluded.outcome,
          revision = excluded.revision, updated_at = excluded.updated_at
        WHERE excluded.revision > agent_conversations.revision`),
      insertMsg: db.prepare(`INSERT OR IGNORE INTO agent_messages (id, conversation_id, turn, ts, from_node, from_agent, to_node, act, content, plan, meta)
        VALUES (@id, @conversation_id, @turn, @ts, @from_node, @from_agent, @to_node, @act, @content, @plan, @meta)`),
      messages: db.prepare('SELECT * FROM agent_messages WHERE conversation_id = ? ORDER BY turn, ts'),
      lastTurn: db.prepare('SELECT COALESCE(MAX(turn), 0) AS n FROM agent_messages WHERE conversation_id = ?'),
    };
  }

  // ---------------------------------------------------------------- reads

  getConversation(id) {
    const row = this.stmts.getConv.get(id);
    return row ? toConversation(row) : null;
  }

  conversation(id) {
    const conversation = this.getConversation(id);
    if (!conversation) throw new CommsError(404, 'NOT_FOUND', `Conversation ${id} not found`);
    return { conversation, messages: this.stmts.messages.all(id).map(toMessage) };
  }

  list({ taskId = null, limit = 50 } = {}) {
    const rows = taskId
      ? this.db.prepare('SELECT * FROM agent_conversations WHERE task_id = ? ORDER BY created_at DESC LIMIT ?').all(taskId, limit)
      : this.db.prepare('SELECT * FROM agent_conversations ORDER BY created_at DESC LIMIT ?').all(limit);
    return rows.map(toConversation);
  }

  /** Reviewing agents that are online now, preferred kinds first. */
  reviewers(preferred = ['executor', 'validator', 'peer']) {
    const online = this.peerAgents().filter((p) => p.status === 'online' && p.agent && p.node_id !== this.nodeId);
    return preferred.flatMap((role) => online.filter((p) => p.role === role));
  }

  // ---------------------------------------------------------------- plan review (initiator)

  /**
   * Called by the workflow while a task is PLANNED. Resolves with the review outcome stored on
   * the task: { outcome, conversation_id, reviewer, reviewer_agent, plan_version, turns, reason }.
   */
  async reviewPlan(task) {
    const peer = this.reviewers()[0];
    if (!peer) return { outcome: 'skipped', reason: 'No reviewing agent was online' };

    const conv = this.#open({ kind: 'plan-review', topic: task.prompt, taskId: task.id, responder: peer.node_id });
    const base = { conversation_id: conv.id, reviewer: peer.node_id, reviewer_agent: peer.agent.name, policy: this.policy };
    let steps = task.steps;
    let risk = { level: task.risk_level, reasons: task.risk_reasons };
    let version = 1;
    let previousIssues = null;
    let lastRevisionFailed = false;
    const goal = `Get agreement on a plan for the request "${task.prompt}"`;

    try {
      const own = this.#evidence(steps, task.prompt);
      const opening = await this.brain.think({
        kind: 'plan-review',
        goal,
        peer: peer.agent,
        observations: [...planLines(steps, risk, version), ...own.lines],
        instruction: `Present plan version ${version} to ${peer.agent.name}: say in two or three sentences what it changes and why it does what the request asks.`,
        acts: ['propose'],
        fallback: () => ({ act: 'propose', message: `I propose ${steps.length} step(s) for this request: ${steps.map((s) => s.description).join('; ')}. Risk is ${risk.level}.` }),
        conversationId: conv.id,
        taskId: task.id,
      });
      opening.meta.tools = [...own.tools, ...opening.meta.tools];
      let last = this.#send(conv, peer, { ...opening, act: 'propose', plan: planPayload(steps, risk, version) });

      for (;;) {
        const reply = await this.#waitFor(conv.id, last.turn);
        if (reply.act === 'agree') {
          return this.#finish(conv, 'agreed', { ...base, outcome: 'agreed', plan_version: version, turns: reply.turn, reason: reply.content });
        }
        const issues = reply.meta?.issues ?? [];
        const issuesKey = JSON.stringify(issues.map((i) => i.text));
        const stuck = this.policy === 'grounded' && previousIssues === issuesKey && lastRevisionFailed;
        if (reply.turn >= conv.max_turns || stuck) {
          return this.#finish(conv, 'disagreed', {
            ...base,
            outcome: 'disagreed',
            plan_version: version,
            turns: reply.turn,
            reason: issues.length ? issues.map((i) => i.text).join('; ') : reply.content,
          });
        }
        previousIssues = issuesKey;

        const codes = new Set(issues.map((i) => i.code));
        const fixable = codes.has('check_failed') || codes.has('scope_extra') || codes.has('scope_missing') || codes.has('scope_reason');
        const acts = this.policy === 'model' ? ['answer', 'revise'] : fixable ? ['revise'] : ['answer'];
        const own = this.#evidence(steps, task.prompt);
        const decision = await this.brain.think({
          kind: 'plan-review',
          goal,
          peer: peer.agent,
          transcript: this.#transcript(conv.id),
          observations: [...planLines(steps, risk, version), ...own.lines, ...issues.map((i) => `${peer.agent.name} found: ${i.text}.`)],
          instruction:
            acts.length > 1
              ? `${peer.agent.name} ${ACTS[reply.act]}: "${reply.content}". Choose "revise" if this shows the plan is wrong, incomplete or does more than asked; choose "answer" to explain why the plan is right.`
              : acts[0] === 'revise'
                ? `${peer.agent.name} found real problems with the plan. Tell them in one or two sentences that you will correct it and what you will change.`
                : codes.has('high_risk')
                  ? `${peer.agent.name} pointed out the plan is high risk. Explain in one or two sentences that the request asks for exactly this, so the plan stays, and the person approving will see the risk.`
                  : `Answer ${peer.agent.name} in one or two sentences, using only the observations.`,
          acts,
          fallback: () =>
            fixable
              ? { act: 'revise', message: `You are right: ${issues[0].text.charAt(0).toLowerCase()}${issues[0].text.slice(1)}. I will correct the plan.` }
              : { act: 'answer', message: `The request asks for exactly this, so the plan stays as it is; risk is ${risk.level} and the person approving will see it.` },
          conversationId: conv.id,
          taskId: task.id,
        });
        decision.meta.tools = [...own.tools, ...decision.meta.tools];

        if (decision.act === 'revise' && this.revisePlan) {
          const feedback = issues.length ? issues.map((i) => i.text).join('. ') : reply.content;
          const revised = await this.revisePlan(task.id, { text: feedback });
          decision.meta.tools.push({ tool: 'replan', input: feedback.slice(0, 300), output: revised.ok ? `plan version ${version + 1}: ${revised.steps.map((s) => s.description).join('; ')}` : revised.error });
          if (revised.ok) {
            version += 1;
            steps = revised.steps;
            risk = revised.risk;
            lastRevisionFailed = false;
            last = this.#send(conv, peer, { ...decision, act: 'revise', plan: planPayload(steps, risk, version) });
            continue;
          }
          lastRevisionFailed = true;
          last = this.#send(conv, peer, { ...decision, act: 'answer', message: `I re-planned, but ${revised.error.charAt(0).toLowerCase()}${revised.error.slice(1)}. Plan version ${version} still stands for the person to decide.` });
          continue;
        }
        lastRevisionFailed = this.policy === 'grounded'; // an answer cannot change the evidence either
        last = this.#send(conv, peer, { ...decision, act: decision.act === 'revise' ? 'answer' : decision.act });
      }
    } catch (error) {
      if (error instanceof ReplyTimeout) {
        return this.#finish(conv, 'no-reply', { ...base, outcome: 'no-reply', plan_version: version, reason: `${peer.agent.name} did not reply within ${Math.round(this.replyTimeoutMs / 1000)} s` });
      }
      this.#finish(conv, 'interrupted', { ...base, outcome: 'error', plan_version: version, reason: error.message });
      throw error;
    }
  }

  // ---------------------------------------------------------------- answer check (initiator)

  /**
   * Called by the workflow when a request was a question (no data changes). Resolves with the
   * outcome stored on the task: { outcome, conversation_id, checker, checker_agent, same_answer,
   * same_data, their_answer, reason }.
   */
  async checkAnswer(task) {
    const peer = this.reviewers()[0];
    if (!peer) return { outcome: 'skipped', reason: 'No other node was online to check the answer' };
    if (!this.dataState) return { outcome: 'skipped', reason: 'This node cannot fingerprint its data' };

    const conv = this.#open({ kind: 'answer-check', topic: task.prompt, taskId: task.id, responder: peer.node_id, maxTurns: 2 });
    const base = { conversation_id: conv.id, checker: peer.node_id, checker_agent: peer.agent.name };
    const answer = task.plan_summary ?? '';
    const fromData = task.plan_source === 'template';
    const data = this.dataState();
    try {
      const ask = this.#send(conv, peer, {
        act: 'question',
        message: `${fromData ? 'From my copy of the data' : 'The model’s answer on my copy'}: ${answer} Can you answer “${task.prompt}” from your copy?`,
        meta: {
          source: 'rules',
          answer,
          from_data: fromData,
          data,
          tools: [
            { tool: fromData ? 'answer_from_data' : 'model_answer', input: task.prompt, output: answer },
            { tool: 'data_fingerprint', input: 'all replicated tables', output: `${data.fingerprint.hash} (${data.fingerprint.rows} rows)` },
          ],
        },
      });
      const reply = await this.#waitFor(conv.id, ask.turn);
      const check = reply.meta?.check ?? {};
      const outcome = check.same ? 'agreed' : 'disagreed';
      return this.#finish(conv, outcome, {
        ...base,
        outcome,
        same_answer: check.same_answer ?? null,
        same_data: Boolean(check.same_data),
        their_answer: check.answer ?? null,
        fingerprint: data.fingerprint,
        their_fingerprint: check.data?.fingerprint ?? null,
        reason: reply.content,
      });
    } catch (error) {
      if (error instanceof ReplyTimeout) {
        return this.#finish(conv, 'no-reply', { ...base, outcome: 'no-reply', reason: `${peer.agent.name} did not reply within ${Math.round(this.replyTimeoutMs / 1000)} s` });
      }
      this.#finish(conv, 'interrupted', { ...base, outcome: 'error', reason: error.message });
      throw error;
    }
  }

  /** Responder side of an answer check: answer from this replica and compare. Rules only. */
  #answerCheckReply(conv, incoming) {
    const asked = incoming.meta ?? {};
    const own = this.answerFor ? this.answerFor(conv.topic) : null;
    const data = this.dataState ? this.dataState() : null;
    const theirs = asked.data ?? null;
    const sameData = Boolean(data && theirs?.fingerprint?.hash === data.fingerprint.hash);
    const sameAnswer = own ? own.summary === asked.answer : null;
    const gap = data && theirs ? clockGap(data.clock, theirs.clock) : null;
    const dataLine = !data
      ? 'I could not fingerprint my data.'
      : sameData
        ? `Our copies hold the same data (fingerprint ${data.fingerprint.hash}, ${data.fingerprint.rows} rows).`
        : `Our copies differ (my fingerprint ${data.fingerprint.hash}, yours ${theirs?.fingerprint?.hash ?? 'unknown'})${gap && (gap.ahead || gap.behind) ? `: I have ${gap.ahead} change(s) you have not seen and you have ${gap.behind} I have not` : ''}.`;

    let act;
    let message;
    if (own) {
      act = sameAnswer ? 'agree' : 'concern';
      message = sameAnswer ? `My copy gives the same answer: ${own.summary} ${dataLine}` : `My copy gives a different answer: ${own.summary} ${dataLine}`;
    } else {
      act = sameData ? 'agree' : 'concern';
      message = sameData
        ? `I cannot work this question out without a model, but ${dataLine.charAt(0).toLowerCase()}${dataLine.slice(1)} So the answer reads the same data on my copy.`
        : `I cannot work this question out without a model, and ${dataLine.charAt(0).toLowerCase()}${dataLine.slice(1)} The answer may not hold on my copy.`;
    }
    const same = own ? sameAnswer : sameData;
    return {
      act,
      message,
      meta: {
        source: 'rules',
        tools: [
          { tool: 'answer_from_data', input: conv.topic, output: own ? own.summary : 'no fixed form for this question' },
          ...(data ? [{ tool: 'data_fingerprint', input: 'all replicated tables', output: `${data.fingerprint.hash} (${data.fingerprint.rows} rows)` }] : []),
        ],
        check: { same, same_answer: sameAnswer, same_data: sameData, answer: own?.summary ?? null, data },
      },
    };
  }

  /** check_plan + scope_check on this node's replica: model-facing lines, tool records, issues. */
  #evidence(steps, request) {
    const check = this.brain.checkPlan(steps);
    const scope = this.brain.scopeCheck(steps, request);
    const issues = [
      ...(check.ok ? [] : check.errors.map((e) => ({ code: 'check_failed', text: `Step ${e.step + 1} does not apply to my data: ${e.message}` }))),
      ...scope.issues,
    ];
    return {
      check,
      scope,
      issues,
      lines: [...check.lines, ...scope.lines],
      tools: [
        { tool: 'check_plan', input: `${steps.length} step(s)`, output: check.lines.join(' ') },
        { tool: 'scope_check', input: request.slice(0, 120), output: scope.lines.join(' ') },
      ],
    };
  }

  // ---------------------------------------------------------------- discussion (initiator)

  /** Starts a discussion in the background and returns the new conversation at once. */
  startDiscussion({ topic, withNode = null, maxTurns = null }) {
    const text = String(topic ?? '').trim();
    if (!text) throw new CommsError(400, 'INVALID', 'Give the agents something to discuss');
    if (text.length > 500) throw new CommsError(400, 'INVALID', 'Keep the topic under 500 characters');
    const candidates = this.peerAgents().filter((p) => p.status === 'online' && p.agent && p.node_id !== this.nodeId);
    const peer = withNode ? candidates.find((p) => p.node_id === withNode) : candidates.find((p) => p.agent.side !== this.brain.side) ?? candidates[0];
    if (!peer) throw new CommsError(503, 'NO_AGENT', withNode ? `The agent on ${withNode} is not online` : 'No other agent is online to talk to');
    const turns = Math.min(12, Math.max(2, Number.parseInt(maxTurns ?? this.maxTurns, 10) || this.maxTurns));
    const conv = this.#open({ kind: 'discussion', topic: text, taskId: null, responder: peer.node_id, maxTurns: turns });
    this.#runDiscussion(conv, peer).catch((error) => this.logger?.warn('Discussion failed:', error.message));
    return conv;
  }

  stop(id) {
    const conv = this.getConversation(id);
    if (!conv) throw new CommsError(404, 'NOT_FOUND', `Conversation ${id} not found`);
    if (conv.initiator !== this.nodeId) throw new CommsError(409, 'NOT_OWNER', `Only ${conv.initiator}, which started it, can stop this conversation`);
    if (FINAL.has(conv.status)) return conv;
    this.stopped.add(id);
    const pending = this.waiting.get(id);
    if (pending) pending.reject(new Stopped());
    return this.getConversation(id);
  }

  async #runDiscussion(conv, peer) {
    const goal = conv.topic;
    const observe = () => [...this.brain.inventoryOverview().lines, ...this.brain.recentChanges().lines];
    try {
      const opening = await this.brain.think({
        kind: 'discussion',
        goal,
        peer: peer.agent,
        observations: observe(),
        instruction:
          this.brain.side === 'planning'
            ? `Open the discussion with ${peer.agent.name}: propose one concrete change toward the goal, with exact item names and numbers from the observations.`
            : `Open the discussion with ${peer.agent.name}: point out the most relevant facts from your observations and ask one question about the goal.`,
        acts: ['idea', 'question'],
        allowLookup: true,
        fallback: () => ({ act: 'question', message: `${peer.agent.name}, what do you see in your copy of the data about this: ${goal}?` }),
        conversationId: conv.id,
      });
      let last = this.#send(conv, peer, opening);

      for (;;) {
        const reply = await this.#waitFor(conv.id, last.turn);
        if (this.stopped.has(conv.id)) throw new Stopped();
        if (reply.act === 'done' || reply.turn >= conv.max_turns) break;
        const finalTurn = reply.turn + 1 >= conv.max_turns;
        const next = await this.brain.think({
          kind: 'discussion',
          goal,
          peer: peer.agent,
          transcript: this.#transcript(conv.id),
          observations: observe(),
          instruction: discussionInstruction(this.brain.side, peer.agent.name, finalTurn),
          allowLookup: true,
          fallback: () => ({ act: 'done', message: `Nothing new from me. ${this.brain.inventoryOverview().lines.at(-1)}` }),
          conversationId: conv.id,
        });
        last = this.#send(conv, peer, next);
        if (next.act === 'done' || last.turn >= conv.max_turns) break;
      }
      await this.#summarise(conv, peer, 'closed');
    } catch (error) {
      if (error instanceof Stopped) return this.#summarise(conv, peer, 'stopped');
      if (error instanceof ReplyTimeout) {
        return this.#finish(conv, 'no-reply', { outcome: 'no-reply', reason: `${peer.agent.name} did not reply within ${Math.round(this.replyTimeoutMs / 1000)} s` });
      }
      this.#finish(conv, 'interrupted', { outcome: 'error', reason: error.message });
      throw error;
    }
  }

  async #summarise(conv, peer, status) {
    const summary = await this.brain.think({
      kind: 'discussion',
      goal: conv.topic,
      peer: peer.agent,
      transcript: this.#transcript(conv.id),
      observations: [...this.brain.inventoryOverview().lines, 'Use only these numbers; do not invent any.'],
      instruction: `The discussion with ${peer.agent.name} is over. Sum up what you concluded together in two sentences, with exact names and numbers. If you agreed on a concrete inventory change, also write it as one instruction in "request", for example "Set the stock of Green Tea to 20".`,
      acts: ['summary'],
      fallback: () => ({ act: 'summary', message: `We discussed "${conv.topic}" over ${this.#lastTurn(conv.id)} turns.` }),
      conversationId: conv.id,
    });
    // A proposed request becomes a task only when a person chooses to submit it.
    const sent = this.#send(conv, peer, { ...summary, act: 'summary', meta: { ...summary.meta, request: summary.request } });
    return this.#finish(conv, status, { outcome: status, summary: sent.content, request: summary.request ?? null, turns: sent.turn });
  }

  // ---------------------------------------------------------------- responder

  async #respond(conv, incoming) {
    const peer = this.peerAgents().find((p) => p.node_id === incoming.from_node);
    const peerAgent = peer?.agent ?? { name: incoming.from_agent, role: conv.kind === 'plan-review' ? 'planner' : 'agent', node_id: incoming.from_node };
    if (incoming.turn >= conv.max_turns) return;

    if (conv.kind === 'answer-check') {
      this.#send(conv, { node_id: incoming.from_node, agent: peerAgent }, this.#answerCheckReply(conv, incoming));
      return;
    }

    if (conv.kind === 'plan-review') {
      const plan = this.#latestPlan(conv.id);
      const evidence = plan ? this.#evidence(plan.steps, conv.topic) : null;
      const issues = evidence ? [...evidence.issues] : [{ code: 'no_plan', text: 'No plan was attached' }];
      // High risk is raised once; after the planner has answered it, the reviewer may agree.
      const raisedRisk = this.stmts.messages
        .all(conv.id)
        .map(toMessage)
        .some((m) => m.from_node === this.nodeId && (m.meta?.issues ?? []).some((i) => i.code === 'high_risk'));
      const highRisk = evidence?.check.ok && evidence.check.risk.level === 'high';
      if (highRisk && !raisedRisk) issues.push({ code: 'high_risk', text: `The plan is high risk: ${evidence.check.risk.reasons.join('; ')}` });
      const acts = this.policy === 'model' ? ['agree', 'concern', 'question'] : issues.length ? ['concern'] : ['agree'];
      const reply = await this.brain.think({
        kind: 'plan-review',
        goal: `Decide whether plan version ${plan?.version ?? '?'} correctly does what was requested: "${conv.topic}"`,
        peer: peerAgent,
        transcript: this.#transcript(conv.id),
        observations: [...(plan ? planLines(plan.steps, plan.risk, plan.version) : ['No plan was attached.']), ...(evidence?.lines ?? [])],
        instruction:
          acts.length > 1
            ? `${peerAgent.name} ${ACTS[incoming.act]}: "${incoming.content}". Review plan version ${plan?.version ?? '?'}. Agree only if your checks passed and the steps do exactly what the request asks. Otherwise raise a concern or ask a question, naming the step.`
            : acts[0] === 'concern'
              ? `In one or two sentences, tell ${peerAgent.name} plainly what is wrong with plan version ${plan?.version ?? '?'}. The problems your checks found: ${issues.map((i) => i.text).join('; ')}.`
              : `Tell ${peerAgent.name} in one or two sentences that you agree with plan version ${plan.version} and why${highRisk ? ', and that the person approving should note the risk' : ''}.`,
        acts,
        facts: { check: evidence?.check },
        fallback: () =>
          issues.length
            ? { act: 'concern', message: `${issues.map((i) => i.text).join('. ')}.` }
            : { act: 'agree', message: `All ${plan.steps.length} step(s) apply cleanly to my copy of the data and match the request; risk is ${evidence.check.risk.level}. I agree.` },
        conversationId: conv.id,
        taskId: conv.task_id,
      });
      reply.meta.tools = [...(evidence?.tools ?? []), ...reply.meta.tools];
      reply.meta.check = evidence ? { ok: evidence.check.ok, risk: evidence.check.risk.level } : null;
      reply.meta.issues = reply.act === 'agree' ? [] : issues;
      this.#send(conv, { node_id: incoming.from_node, agent: peerAgent }, reply);
      return;
    }

    if (incoming.act === 'summary') return;
    const finalTurn = incoming.turn + 1 >= conv.max_turns;
    const facts = this.brain.tools.includes('fact_check') ? this.brain.factCheck(incoming.content) : null;
    const reply = await this.brain.think({
      kind: 'discussion',
      goal: conv.topic,
      peer: peerAgent,
      transcript: this.#transcript(conv.id),
      observations: [...(facts?.lines ?? []), ...this.brain.inventoryOverview().lines, ...this.brain.recentChanges().lines],
      instruction: discussionInstruction(this.brain.side, peerAgent.name, finalTurn),
      allowLookup: true,
      // Without a usable model reply, a fact check still has something to say: the real numbers.
      fallback: () =>
        facts?.named.length && !finalTurn
          ? { act: 'answer', message: `${facts.plain.join(' ')} ${this.brain.inventoryOverview().lines.at(-1)}` }
          : { act: 'done', message: `Nothing new from me. ${this.brain.inventoryOverview().lines.at(-1)}` },
      conversationId: conv.id,
    });
    if (facts) reply.meta.tools = [{ tool: 'fact_check', input: incoming.content.slice(0, 200), output: facts.lines.join(' ') }, ...reply.meta.tools];
    this.#send(conv, { node_id: incoming.from_node, agent: peerAgent }, reply);
  }

  // ---------------------------------------------------------------- wire

  handle(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'AGENT_STATE') {
      if (message.node_id === this.nodeId) return;
      this.states.set(message.node_id, message);
      this.emit('state', message);
      return;
    }
    if (message.type === 'CONVERSATION') {
      const before = this.getConversation(message.conversation?.id);
      if (this.#store(message.conversation)) {
        const after = this.getConversation(message.conversation.id);
        this.emit('conversation', after);
        if (after.responder === this.nodeId && FINAL.has(after.status) && !FINAL.has(before?.status)) {
          this.brain.remember(memoryNote(after, this.nodeId), after.id);
        }
      }
      return;
    }
    if (message.type === 'AGENT_MESSAGE') {
      const msg = message.message;
      if (!msg?.id || msg.from_node === this.nodeId) return;
      if (!this.getConversation(msg.conversation_id) && message.conversation) this.#store(message.conversation);
      const inserted = this.stmts.insertMsg.run(fromMessage(msg)).changes > 0;
      if (!inserted) return;
      this.emit('message', toMessage(fromMessage(msg)));

      const pending = this.waiting.get(msg.conversation_id);
      if (pending && msg.to_node === this.nodeId && msg.turn > pending.afterTurn) pending.resolve(toMessage(fromMessage(msg)));

      const conv = this.getConversation(msg.conversation_id);
      if (conv && msg.to_node === this.nodeId && conv.responder === this.nodeId && !FINAL.has(conv.status)) {
        const chain = (this.responding.get(conv.id) ?? Promise.resolve())
          .then(() => this.#respond(this.getConversation(conv.id) ?? conv, toMessage(fromMessage(msg))))
          .catch((error) => this.logger?.warn('Agent reply failed:', error.message));
        this.responding.set(conv.id, chain);
      }
    }
  }

  /** At start-up: conversations this node was running cannot continue. */
  recover() {
    const open = this.db.prepare("SELECT * FROM agent_conversations WHERE initiator = ? AND status = 'open'").all(this.nodeId);
    for (const row of open) this.#finish(toConversation(row), 'interrupted', { outcome: 'interrupted', reason: 'The node restarted during the conversation' });
    return open.length;
  }

  // ---------------------------------------------------------------- internals

  #open({ kind, topic, taskId, responder, maxTurns = null }) {
    const ts = nowIso();
    const row = {
      id: randomUUID(),
      kind,
      topic,
      task_id: taskId,
      initiator: this.nodeId,
      responder,
      status: 'open',
      turns: 0,
      max_turns: maxTurns ?? this.maxTurns,
      outcome: null,
      revision: 1,
      created_at: ts,
      updated_at: ts,
    };
    this.stmts.insertConv.run(row);
    const conv = toConversation(row);
    this.publish({ type: 'CONVERSATION', conversation: conv });
    this.emit('conversation', conv);
    this.activity.record(
      ActivityType.AGENT_DIALOGUE,
      kind === 'plan-review'
        ? `${this.brain.name} opened a plan review with the agent on ${responder}`
        : kind === 'answer-check'
          ? `${this.brain.name} asked the agent on ${responder} to answer the same question from its copy`
          : `${this.brain.name} started a discussion with the agent on ${responder}: "${truncate(topic, 100)}"`,
      { taskId, data: { conversation_id: conv.id, kind } },
    );
    return conv;
  }

  #send(conv, peer, { act, message, content, plan = null, meta = {} }) {
    const turn = this.#lastTurn(conv.id) + 1;
    const row = {
      id: randomUUID(),
      conversation_id: conv.id,
      turn,
      ts: nowIso(),
      from_node: this.nodeId,
      from_agent: this.brain.name,
      to_node: peer.node_id,
      act,
      content: message ?? content ?? '',
      plan: plan ? JSON.stringify(plan) : null,
      meta: JSON.stringify(meta),
    };
    this.stmts.insertMsg.run(row);
    const msg = toMessage(row);
    const current = this.getConversation(conv.id) ?? conv;
    this.publish({ type: 'AGENT_MESSAGE', message: msg, conversation: current });
    this.emit('message', msg);
    if (current.initiator === this.nodeId) this.#update(conv.id, { turns: turn });
    const to = peer.agent?.name ?? peer.node_id;
    this.activity.record(ActivityType.AGENT_DIALOGUE, `${this.brain.name} → ${to}: ${ACTS[act] ?? act}${plan ? ` (plan v${plan.version})` : ''}`, {
      taskId: conv.task_id,
      data: { conversation_id: conv.id, act, turn, content: msg.content, source: meta.source ?? null, thinkMs: meta.thinkMs ?? null },
    });
    return msg;
  }

  #update(id, fields) {
    const conv = this.getConversation(id);
    const next = { ...conv, ...fields, outcome: fields.outcome !== undefined ? JSON.stringify(fields.outcome) : conv.outcome ? JSON.stringify(conv.outcome) : null, revision: conv.revision + 1, updated_at: nowIso() };
    this.stmts.insertConv.run(next);
    const updated = this.getConversation(id);
    this.publish({ type: 'CONVERSATION', conversation: updated });
    this.emit('conversation', updated);
    return updated;
  }

  #finish(conv, status, outcome) {
    this.stopped.delete(conv.id);
    const updated = this.#update(conv.id, { status, outcome, turns: this.#lastTurn(conv.id) });
    this.brain.remember(memoryNote(updated, this.nodeId), conv.id);
    const label = { agreed: 'ended in agreement', disagreed: 'ended without agreement', closed: 'ended', 'no-reply': 'ended: no reply', interrupted: 'was interrupted', stopped: 'was stopped' }[status];
    this.activity.record(ActivityType.AGENT_DIALOGUE, `Conversation ${label}${outcome.reason && status !== 'closed' ? `: ${truncate(outcome.reason, 160)}` : ''}`, {
      taskId: conv.task_id,
      level: status === 'agreed' || status === 'closed' ? 'info' : 'warn',
      data: { conversation_id: conv.id, status, outcome },
    });
    return outcome;
  }

  #store(conversation) {
    if (!conversation?.id) return false;
    return (
      this.stmts.insertConv.run({
        id: conversation.id,
        kind: conversation.kind,
        topic: conversation.topic,
        task_id: conversation.task_id ?? null,
        initiator: conversation.initiator,
        responder: conversation.responder,
        status: conversation.status,
        turns: conversation.turns ?? 0,
        max_turns: conversation.max_turns ?? this.maxTurns,
        outcome: conversation.outcome ? JSON.stringify(conversation.outcome) : null,
        revision: conversation.revision ?? 1,
        created_at: conversation.created_at,
        updated_at: conversation.updated_at ?? conversation.created_at,
      }).changes > 0
    );
  }

  #waitFor(conversationId, afterTurn) {
    const existing = this.stmts.messages
      .all(conversationId)
      .map(toMessage)
      .find((m) => m.turn > afterTurn && m.to_node === this.nodeId);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const done = (fn) => (value) => {
        clearTimeout(timer);
        this.waiting.delete(conversationId);
        fn(value);
      };
      const timer = setTimeout(done(reject), this.replyTimeoutMs, new ReplyTimeout());
      timer.unref?.();
      this.waiting.set(conversationId, { afterTurn, resolve: done(resolve), reject: done(reject) });
    });
  }

  #lastTurn(conversationId) {
    return this.stmts.lastTurn.get(conversationId).n;
  }

  #transcript(conversationId) {
    return this.stmts.messages
      .all(conversationId)
      .map(toMessage)
      .slice(-8)
      .map((m) => ({ name: m.from_agent, act: m.act, content: m.content + (m.plan ? ` [plan v${m.plan.version}: ${m.plan.steps.map((s) => s.description).join('; ')}]` : '') }));
  }

  #latestPlan(conversationId) {
    const withPlan = this.stmts.messages.all(conversationId).map(toMessage).filter((m) => m.plan);
    return withPlan.at(-1)?.plan ?? null;
  }
}

class ReplyTimeout extends Error {
  constructor() {
    super('No reply in time');
  }
}
class Stopped extends Error {
  constructor() {
    super('Stopped by a person');
  }
}

function discussionInstruction(side, peerName, finalTurn) {
  if (finalTurn) return `This is the last turn. Reply to ${peerName} in one sentence and use "done".`;
  return side === 'planning'
    ? `Reply to ${peerName}: refine the proposal with exact item names and numbers from your observations, or use "done" if you agree on it. Do not repeat earlier messages.`
    : `Check what ${peerName} said against your observations and state the facts in one or two sentences: for each item they mention, its current stock and price on your copy, and whether their numbers make sense. Use "done" if you agree. Do not ask questions you can answer from the observations, and do not repeat earlier messages.`;
}

function planPayload(steps, risk, version) {
  return {
    version,
    risk: risk ? { level: risk.level, reasons: risk.reasons ?? [] } : null,
    steps: steps.map((s) => ({ description: s.description, op: s.op, before: s.before ?? null })),
  };
}

function planLines(steps, risk, version) {
  return [
    `plan version ${version}: ${steps.map((s, i) => `${i + 1}. ${s.description}`).join(' ')}`,
    ...(risk?.level ? [`risk assessment: ${risk.level}${risk.reasons?.length ? ` (${risk.reasons.join('; ')})` : ''}`] : []),
  ];
}

function memoryNote(conv, nodeId) {
  const other = conv.initiator === nodeId ? conv.responder : conv.initiator;
  const outcome = conv.outcome ?? {};
  const what =
    conv.kind === 'plan-review'
      ? `Plan review with ${other} of "${truncate(conv.topic, 80)}"`
      : conv.kind === 'answer-check'
        ? `Answer check with ${other} of "${truncate(conv.topic, 80)}"`
        : `Discussion with ${other} on "${truncate(conv.topic, 80)}"`;
  const result = {
    agreed: conv.kind === 'answer-check' ? 'same answer on both copies' : `agreed on plan v${outcome.plan_version ?? 1}`,
    disagreed: `no agreement (${truncate(outcome.reason ?? '', 100)})`,
    closed: outcome.summary ? `concluded: ${truncate(outcome.summary, 140)}` : 'closed',
    'no-reply': 'no reply',
    interrupted: 'interrupted',
    stopped: 'stopped by a person',
  }[conv.status];
  return `${what}: ${result}.`;
}

function toConversation(row) {
  return {
    id: row.id,
    kind: row.kind,
    topic: row.topic,
    task_id: row.task_id,
    initiator: row.initiator,
    responder: row.responder,
    status: row.status,
    turns: row.turns,
    max_turns: row.max_turns,
    outcome: typeof row.outcome === 'string' ? parseJson(row.outcome) : row.outcome ?? null,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toMessage(row) {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    turn: row.turn,
    ts: row.ts,
    from_node: row.from_node,
    from_agent: row.from_agent,
    to_node: row.to_node,
    act: row.act,
    content: row.content,
    plan: typeof row.plan === 'string' ? parseJson(row.plan) : row.plan ?? null,
    meta: typeof row.meta === 'string' ? parseJson(row.meta, {}) : row.meta ?? {},
  };
}

function fromMessage(m) {
  return {
    id: m.id,
    conversation_id: m.conversation_id,
    turn: m.turn,
    ts: m.ts,
    from_node: m.from_node,
    from_agent: m.from_agent,
    to_node: m.to_node,
    act: m.act,
    content: String(m.content ?? '').slice(0, 600),
    plan: m.plan ? JSON.stringify(m.plan) : null,
    meta: JSON.stringify(m.meta ?? {}),
  };
}

const truncate = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
