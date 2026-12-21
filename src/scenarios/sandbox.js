/**
 * A throwaway mesh for demonstrations: real node code (validation, replication, hold-back,
 * agents) on an in-memory network with in-memory databases. Nothing touches the running nodes'
 * data, and everything disappears when the scenario ends.
 *
 * Plans always come from a script, so a scenario can show a particular mistake. The agents word
 * their messages with their rules, or, when the scenario is run with the real model, with that
 * model (a separate client, so the running node's model statistics are not touched). An agent's
 * model replies can also be scripted (spec.dialogue), to show a mistake the guardrails catch.
 */
import { randomBytes } from 'node:crypto';
import { createMeshNode } from '../node.js';
import { openDatabase } from '../db/database.js';
import { loadConfig } from '../config.js';
import { MemoryNetwork, MemoryTransport } from '../p2p/transport.js';
import { resolveIntent } from '../db/resolver.js';
import { ModelError, OllamaClient } from '../agents/ollama.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(check, { timeout = 10_000, interval = 40, what = 'the sandbox' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return Date.now() - started;
    await wait(interval);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const scripted = (json) => ({ json, text: JSON.stringify(json), latencyMs: 0, promptTokens: null, completionTokens: null, attempts: 1, scripted: true });

/**
 * Plans come from the plan queue. Agent dialogue comes from the dialogue queue first, then from
 * the real model if there is one; otherwise the call fails and the agent uses its rules.
 */
function sandboxClient(planReplies = [], dialogueReplies = [], model = null) {
  const plans = [...planReplies];
  const dialogue = [...dialogueReplies];
  return {
    model: model ? model.model : 'scripted (sandbox)',
    host: 'sandbox',
    async chatJson(request) {
      const { purpose } = request;
      if (purpose === 'plan' || purpose === 'plan-repair') {
        const next = plans.shift();
        if (!next) throw new ModelError('SANDBOX', 'The planner found no other way to carry out the request');
        return scripted(next);
      }
      if (purpose === 'dialogue' && dialogue.length) return scripted(dialogue.shift());
      if (purpose === 'dialogue' && model) return model.chatJson(request);
      throw new ModelError('SANDBOX', 'The sandbox has no model; agents use their rules');
    },
    async listModels() {
      return { available: true, models: [{ name: 'scripted (sandbox)' }], error: null };
    },
    async version() {
      return 'sandbox';
    },
  };
}

/**
 * specs: [{ id, name, role, plans?, dialogue?, policy? }].
 * options.model: Ollama settings ({ host, model, … }) to word agent messages with the real model.
 * Returns { network, nodes, usesModel, modelName, peer(id), commit(id, intents), stop() }.
 */
export async function createSandbox(specs, { model = null, replyTimeoutMs = null } = {}) {
  const realModel = model ? new OllamaClient({ ...model, maxRetries: 0 }) : null;
  const network = new MemoryNetwork();
  const secret = randomBytes(24).toString('hex');
  const nodes = {};
  for (const spec of specs) {
    const config = loadConfig(
      {
        NODE_ID: spec.id,
        NODE_NAME: spec.name,
        NODE_ROLE: spec.role,
        MESH_SECRET: secret,
        MESH_API_KEY: '',
        EXECUTOR_NODE_ID: '',
        PUBLIC_API_URL: '',
        HEARTBEAT_MS: '150',
        SYNC_INTERVAL_MS: '600',
        PEER_ONLINE_MS: '1200',
        PEER_OFFLINE_MS: '2500',
        OLLAMA_HEALTH_INTERVAL_MS: '600000',
        OLLAMA_HOST: 'http://127.0.0.1:9',
        AUTO_APPROVE_LOW_RISK: 'false',
        AUTO_EXECUTE_ON_APPROVE: 'true',
        AGENT_DIALOGUE: 'true',
        AGENT_POLICY: spec.policy ?? 'grounded',
        AGENT_MAX_TURNS: '6',
        AGENT_REPLY_TIMEOUT_MS: String(replyTimeoutMs ?? (realModel ? 120_000 : 8000)),
        AGENT_NAME: '',
        AGENT_PERSONA: '',
        VALIDATOR_AUDIT_INTERVAL_MS: '0',
      },
      { readEnvFiles: false },
    );
    nodes[spec.id] = createMeshNode(config, {
      transport: new MemoryTransport(network, `peer-${spec.id}`),
      modelClient: sandboxClient(spec.plans, spec.dialogue, realModel),
      db: openDatabase(':memory:'),
    });
  }
  for (const node of Object.values(nodes)) await node.start();
  await waitUntil(() => Object.values(nodes).every((n) => n.presence.online().length === specs.length - 1), { what: 'the sandbox nodes to see each other' });

  return {
    network,
    nodes,
    usesModel: Boolean(realModel),
    modelName: realModel?.model ?? null,
    peer: (id) => `peer-${id}`,
    /** Resolve and commit intents on one node (the sandbox's own fast path, no approval). */
    commit(id, intents) {
      const node = nodes[id];
      const envelopes = [];
      for (const intent of intents) envelopes.push(...node.replicator.commitLocal(resolveIntent(node.db, intent).map((r) => r.op)));
      return envelopes;
    },
    async stop() {
      network.delayFor = () => 0;
      await Promise.all(Object.values(nodes).map((n) => n.stop().catch(() => {})));
    },
  };
}
