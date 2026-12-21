/**
 * Runs scripted demonstration scenarios and reports each step as it happens (WebSocket type
 * "scenario"). One scenario runs at a time per node. Runs are kept in memory only.
 *
 * A step is { index, title, status: running | ok | failed, detail, facts: [{ label, value }],
 * started_at, ended_at }, and optionally chat (the agents' messages, as stored by the comms layer)
 * and votes ([{ who, role, node, vote, basis }]). A scenario is told the truth by its own checks:
 * a step fails when the mesh does not behave as described, and the run reports that failure as it is.
 *
 * Expectations: a scenario may list what should happen and what must never happen
 * ({ id, kind: 'should' | 'never', text }). The run checks each one with ctx.expect(id, held,
 * evidence); an expectation that is never checked stays 'pending' (not reached).
 */
import { randomUUID } from 'node:crypto';
import { SCENARIOS } from './library.js';

const MAX_RUNS = 12;

export class ScenarioError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class ScenarioRunner {
  /**
   * @param {object} node   the mesh node (from createMeshNode)
   * @param {object} opts   { logger, pace: ms between steps, fetch }
   */
  constructor(node, { logger = null, pace = 650, fetch = globalThis.fetch } = {}) {
    Object.assign(this, { node, logger, pace, fetch });
    this.runs = [];
    this.active = null;
  }

  list() {
    return {
      scenarios: SCENARIOS.map(({ id, title, summary, where, shows, expect = [], modelOption = false }) => ({ id, title, summary, where, shows, expect, modelOption })),
      runs: this.runs.map(publicRun),
      active: this.active?.id ?? null,
    };
  }

  get(runId) {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) throw new ScenarioError(404, 'NOT_FOUND', 'No scenario run with that id');
    return publicRun(run);
  }

  /** options.model: word the sandbox agents' messages with this node's model (scenarios with modelOption). */
  start(id, { actor = 'operator', options = {} } = {}) {
    const scenario = SCENARIOS.find((s) => s.id === id);
    if (!scenario) throw new ScenarioError(404, 'UNKNOWN_SCENARIO', `No scenario "${id}"`);
    if (this.active) throw new ScenarioError(409, 'SCENARIO_RUNNING', `"${this.active.title}" is still running; wait for it to finish`);
    const run = {
      id: randomUUID(),
      scenario: scenario.id,
      title: scenario.title,
      where: scenario.where,
      actor,
      status: 'running',
      started_at: new Date().toISOString(),
      ended_at: null,
      error: null,
      outcome: null,
      options: { model: Boolean(options.model && scenario.modelOption) },
      expectations: (scenario.expect ?? []).map((e) => ({ ...e, status: 'pending', evidence: null })),
      steps: [],
    };
    this.active = run;
    this.runs = [run, ...this.runs].slice(0, MAX_RUNS);
    this.node.audit.append({ actor, action: 'SCENARIO_STARTED', details: { scenario: scenario.id, run: run.id } });
    this.#emit(run);
    this.done = this.#execute(scenario, run);
    return publicRun(run);
  }

  async #execute(scenario, run) {
    const cleanups = [];
    const ctx = {
      node: this.node,
      run,
      options: run.options,
      /** Ollama settings for the sandbox when the run asked for the real model, else null. */
      model: run.options.model && this.node.config?.ollama ? this.node.config.ollama : null,
      expect: (id, held, evidence = null) => {
        const e = run.expectations.find((x) => x.id === id);
        if (!e) throw new Error(`Unknown expectation "${id}"`);
        // "should": held = it happened. "never": held = it did not happen. Broken stays broken.
        if (e.status !== 'broken') e.status = held ? 'held' : 'broken';
        if (evidence) e.evidence = String(evidence).slice(0, 400);
        this.#emit(run);
        return held;
      },
      fetch: this.fetch,
      pause: (ms = this.pace) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()),
      onCleanup: (fn) => cleanups.unshift(fn),
      step: async (title, fn) => {
        if (run.steps.length) await ctx.pause();
        const step = { index: run.steps.length, title, status: 'running', detail: '', facts: [], started_at: new Date().toISOString(), ended_at: null };
        run.steps.push(step);
        this.#emit(run);
        const s = {
          set: (detail) => { step.detail = detail; },
          fact: (label, value) => step.facts.push({ label, value: String(value) }),
          chat: (messages) => {
            step.chat = messages;
          },
          votes: (votes) => {
            step.votes = votes;
          },
          update: () => this.#emit(run),
        };
        try {
          const result = await fn(s);
          step.status = 'ok';
          return result;
        } catch (error) {
          step.status = 'failed';
          step.detail = step.detail ? `${step.detail} ${error.message}` : error.message;
          throw error;
        } finally {
          step.ended_at = new Date().toISOString();
          this.#emit(run);
        }
      },
      outcome: (text) => { run.outcome = text; },
    };
    try {
      await scenario.run(ctx);
      run.status = 'completed';
    } catch (error) {
      run.status = 'failed';
      run.error = error.message;
      this.logger?.warn?.(`Scenario ${scenario.id} failed: ${error.message}`);
    } finally {
      for (const fn of cleanups) {
        try {
          await fn();
        } catch (error) {
          this.logger?.warn?.(`Scenario clean-up failed: ${error.message}`);
        }
      }
      run.ended_at = new Date().toISOString();
      this.active = null;
      this.node.audit.append({ actor: run.actor, action: 'SCENARIO_FINISHED', details: { scenario: scenario.id, run: run.id, status: run.status } });
      this.#emit(run);
    }
  }

  #emit(run) {
    this.node.events.emit('broadcast', 'scenario', publicRun(run));
  }
}

const publicRun = (run) => ({
  ...run,
  expectations: run.expectations.map((e) => ({ ...e })),
  steps: run.steps.map((s) => ({ ...s, facts: [...s.facts], ...(s.chat ? { chat: [...s.chat] } : {}), ...(s.votes ? { votes: s.votes.map((v) => ({ ...v })) } : {}) })),
});
