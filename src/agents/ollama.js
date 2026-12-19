/**
 * Minimal Ollama client over its HTTP API (no SDK). The model tag and host come from config.
 *
 * - Structured output: requests pass a JSON schema in `format`, so even a 1.5B model returns
 *   parseable JSON most of the time; we still parse defensively.
 * - Errors are classified so the UI can say what to do (start Ollama, pull the model, ...).
 * - Bounded retries: connection errors and 5xx are retried up to maxRetries; timeouts are not
 *   (a slow CPU would just time out again and double the wait).
 * - Every attempt is reported to `onCall` with latency and token counts.
 */

export class ModelError extends Error {
  constructor(code, message, { retryable = false, cause } = {}) {
    super(message, { cause });
    this.code = code;
    this.retryable = retryable;
  }
}

export class OllamaClient {
  constructor({ host, model, timeoutMs = 90_000, maxRetries = 1, numPredict = 512, numCtx = 4096, keepAlive = '10m', onCall = null, fetchImpl = fetch }) {
    Object.assign(this, { host, model, timeoutMs, maxRetries, numPredict, numCtx, keepAlive, onCall, fetchImpl });
  }

  /** Lists installed models. Never throws; returns { available, models, error }. */
  async listModels({ timeoutMs = 3000 } = {}) {
    try {
      const res = await this.fetchImpl(`${this.host}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { available: false, models: [], error: `Ollama answered HTTP ${res.status}` };
      const body = await res.json();
      const models = (body.models ?? []).map((m) => ({
        name: m.name,
        size: m.size,
        family: m.details?.family ?? null,
        parameterSize: m.details?.parameter_size ?? null,
        quantization: m.details?.quantization_level ?? null,
        modifiedAt: m.modified_at ?? null,
      }));
      return { available: true, models, error: null };
    } catch (error) {
      return { available: false, models: [], error: describeFetchError(error, this.host) };
    }
  }

  async version({ timeoutMs = 3000 } = {}) {
    try {
      const res = await this.fetchImpl(`${this.host}/api/version`, { signal: AbortSignal.timeout(timeoutMs) });
      return res.ok ? (await res.json()).version ?? null : null;
    } catch {
      return null;
    }
  }

  /**
   * Chat completion that must return a JSON object.
   * @returns {Promise<{ json: object, text: string, latencyMs: number, promptTokens: number|null, completionTokens: number|null, attempts: number }>}
   */
  async chatJson({ messages, schema, purpose = 'plan', taskId = null, temperature = 0 }) {
    let lastError;
    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
      const started = performance.now();
      try {
        // At temperature 0 an identical retry returns the identical bad reply, so retries
        // after a malformed answer sample slightly more freely.
        const t = attempt > 1 && lastError?.code === 'MALFORMED_RESPONSE' ? Math.max(temperature, 0.3) : temperature;
        const result = await this.#chatOnce({ messages, schema, temperature: t });
        const latencyMs = Math.round(performance.now() - started);
        this.onCall?.({ purpose, taskId, attempt, ok: true, latencyMs, promptTokens: result.promptTokens, completionTokens: result.completionTokens, model: this.model });
        return { ...result, latencyMs, attempts: attempt };
      } catch (error) {
        const latencyMs = Math.round(performance.now() - started);
        lastError = error instanceof ModelError ? error : new ModelError('MODEL_ERROR', error.message, { cause: error });
        this.onCall?.({ purpose, taskId, attempt, ok: false, latencyMs, error: `${lastError.code}: ${lastError.message}`, model: this.model });
        if (!lastError.retryable || attempt > this.maxRetries) break;
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
    throw lastError;
  }

  async #chatOnce({ messages, schema, temperature }) {
    let res;
    try {
      res = await this.fetchImpl(`${this.host}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({
          model: this.model,
          messages,
          stream: false,
          format: schema ?? 'json',
          keep_alive: this.keepAlive,
          options: { temperature, num_predict: this.numPredict, num_ctx: this.numCtx },
        }),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new ModelError('MODEL_TIMEOUT', `The model did not answer within ${Math.round(this.timeoutMs / 1000)} s`, { cause: error });
      }
      throw new ModelError('MODEL_UNAVAILABLE', describeFetchError(error, this.host), { retryable: true, cause: error });
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      if (res.status === 404 && /not found/i.test(detail)) {
        throw new ModelError('MODEL_NOT_INSTALLED', `Model "${this.model}" is not installed. Run: ollama pull ${this.model}`);
      }
      throw new ModelError('MODEL_HTTP', `Ollama answered HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`, {
        retryable: res.status >= 500,
      });
    }

    let body;
    try {
      body = await res.json();
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new ModelError('MODEL_TIMEOUT', `The model did not answer within ${Math.round(this.timeoutMs / 1000)} s`, { cause: error });
      }
      throw new ModelError('MALFORMED_RESPONSE', 'Ollama sent a response that is not JSON', { retryable: true });
    }
    const text = body?.message?.content ?? '';
    const json = extractJson(text);
    if (!json && body?.done_reason === 'length') {
      throw new ModelError(
        'MODEL_TRUNCATED',
        `The model's answer was cut off at ${this.numPredict} tokens (it may have been repeating itself). Try a shorter or simpler request.`,
      );
    }
    if (!json) {
      throw new ModelError('MALFORMED_RESPONSE', 'The model reply did not contain a JSON object', { retryable: true });
    }
    return {
      json,
      text,
      promptTokens: body.prompt_eval_count ?? null,
      completionTokens: body.eval_count ?? null,
      evalDurationMs: body.eval_duration ? body.eval_duration / 1e6 : null,
    };
  }
}

/** Pulls the first JSON object out of a model reply (tolerates ``` fences and chatter). */
export function extractJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    /* fall through */
  }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : trimmed;
  const start = candidate.search(/[[{]/);
  if (start < 0) return null;
  for (let end = candidate.length; end > start; end--) {
    const ch = candidate[end - 1];
    if (ch !== '}' && ch !== ']') continue;
    try {
      const parsed = JSON.parse(candidate.slice(start, end));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* keep shrinking */
    }
  }
  return null;
}

function describeFetchError(error, host) {
  const code = error?.cause?.code ?? error?.code;
  if (code === 'ECONNREFUSED') return `Ollama is not running at ${host}. Start the Ollama app or run "ollama serve".`;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `Cannot resolve the Ollama host in ${host}. Check OLLAMA_HOST.`;
  if (error?.name === 'TimeoutError') return `Ollama at ${host} did not respond in time.`;
  return `Cannot reach Ollama at ${host}: ${error?.message ?? error}`;
}
