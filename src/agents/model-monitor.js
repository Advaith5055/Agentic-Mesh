/**
 * Tracks the local model: whether Ollama is reachable, whether the configured tag is installed,
 * and latency/token statistics from recorded calls (model_calls table). Only real measurements
 * are reported; fields stay null until there is data.
 */
import { EventEmitter } from 'node:events';
import { nowIso } from '../db/database.js';

export class ModelMonitor extends EventEmitter {
  constructor({ db, client, enabled, intervalMs = 30_000, logger }) {
    super();
    Object.assign(this, { db, client, enabled, intervalMs, logger });
    this.status = {
      enabled,
      host: client.host,
      model: client.model,
      available: null,
      installed: null,
      version: null,
      installedModels: [],
      lastCheckedAt: null,
      error: enabled ? null : 'This node role does not run a model',
    };
    this.insertCall = db.prepare(`INSERT INTO model_calls (ts, model, purpose, task_id, attempt, ok, latency_ms, prompt_tokens, completion_tokens, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  }

  start() {
    if (!this.enabled) return;
    this.check();
    this.timer = setInterval(() => this.check(), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  async check() {
    const [{ available, models, error }, version] = await Promise.all([this.client.listModels(), this.client.version()]);
    const installed = available ? models.some((m) => m.name === this.client.model || m.name === `${this.client.model}:latest`) : null;
    const before = `${this.status.available}/${this.status.installed}`;
    Object.assign(this.status, {
      available,
      installed,
      version,
      installedModels: models.map((m) => m.name),
      modelDetails: models.find((m) => m.name === this.client.model) ?? null,
      lastCheckedAt: nowIso(),
      error: !available ? error : installed ? null : `Model "${this.client.model}" is not installed. Run: ollama pull ${this.client.model}`,
    });
    if (before !== `${available}/${installed}`) this.emit('status', this.snapshot());
    return this.snapshot();
  }

  recordCall({ purpose, taskId, attempt, ok, latencyMs, promptTokens = null, completionTokens = null, error = null, model }) {
    this.insertCall.run(nowIso(), model, purpose, taskId, attempt, ok ? 1 : 0, latencyMs, promptTokens, completionTokens, error);
    this.emit('call', { purpose, taskId, attempt, ok, latencyMs, promptTokens, completionTokens, error });
  }

  stats() {
    const rows = this.db
      .prepare('SELECT ok, latency_ms, prompt_tokens, completion_tokens FROM model_calls WHERE model = ? ORDER BY id DESC LIMIT 200')
      .all(this.client.model);
    const total = this.db.prepare('SELECT COUNT(*) AS n, SUM(ok) AS ok FROM model_calls WHERE model = ?').get(this.client.model);
    const okRows = rows.filter((r) => r.ok);
    const latencies = okRows.map((r) => r.latency_ms).sort((a, b) => a - b);
    const pct = (p) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] : null);
    const withTokens = okRows.filter((r) => r.completion_tokens && r.latency_ms);
    const recent = this.db
      .prepare('SELECT ts, purpose, task_id, attempt, ok, latency_ms, prompt_tokens, completion_tokens, error FROM model_calls ORDER BY id DESC LIMIT 20')
      .all()
      .map((r) => ({ ...r, ok: Boolean(r.ok) }));
    return {
      totalCalls: total.n,
      successfulCalls: total.ok ?? 0,
      successRate: total.n ? (total.ok ?? 0) / total.n : null,
      latencyMs: {
        mean: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
        p50: pct(50),
        p95: pct(95),
      },
      avgPromptTokens: avg(okRows.map((r) => r.prompt_tokens)),
      avgCompletionTokens: avg(okRows.map((r) => r.completion_tokens)),
      // End-to-end rate (includes prompt processing), not Ollama's pure generation speed.
      tokensPerSecond: withTokens.length
        ? Math.round((withTokens.reduce((s, r) => s + r.completion_tokens, 0) / withTokens.reduce((s, r) => s + r.latency_ms, 0)) * 1000 * 10) / 10
        : null,
      recent,
    };
  }

  snapshot() {
    return { ...this.status };
  }
}

function avg(values) {
  const v = values.filter((x) => typeof x === 'number');
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
}
