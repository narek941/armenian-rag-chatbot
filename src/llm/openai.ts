import { stripThinking, type ChatMessage, type EmbeddingAdapter, type LlmAdapter } from './types.js';

/**
 * Any OpenAI-compatible API: Google AI Studio (Gemma), DeepInfra, OpenRouter, Together, vLLM, ...
 * Used for testing with hosted open models before the local GPU / Ollama setup.
 */
async function post<T>(baseUrl: string, apiKey: string, path: string, body: unknown, timeoutMs: number, retries = 4): Promise<T> {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Free tiers rate-limit hard: back off and retry a few times.
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 2000 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`${url} -> ${res.status}: ${(await res.text()).slice(0, 500)}`);
    return (await res.json()) as T;
  }
}

export class OpenAiCompatChat implements LlmAdapter {
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private model: string,
    private temperature: number,
    private timeoutMs: number,
    /** Some hosted Gemma endpoints reject the "system" role: fold it into the first user message. */
    private mergeSystem: boolean,
    /** Extra request fields, e.g. { reasoning_effort: 'low' }. */
    private extra: Record<string, unknown> = {},
    /** Fail fast on rate limits instead of waiting (a fallback model is ready). */
    private noRetry = false,
  ) {}
  get name() {
    return `api:${this.model}`;
  }
  async chat(messages: ChatMessage[]): Promise<string> {
    let msgs = messages;
    if (this.mergeSystem) {
      const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
      const rest = messages.filter((m) => m.role !== 'system');
      msgs = sys && rest[0] ? [{ ...rest[0], content: `${sys}\n\n${rest[0].content}` }, ...rest.slice(1)] : rest;
    }
    const r = await post<{ choices: { message: { content: string | null } }[] }>(
      this.baseUrl,
      this.apiKey,
      '/chat/completions',
      { model: this.model, messages: msgs, temperature: this.temperature, ...this.extra },
      this.timeoutMs,
      this.noRetry ? 0 : 4,
    );
    return stripThinking(r.choices[0]?.message.content ?? '');
  }
}

export class OpenAiCompatEmbeddings implements EmbeddingAdapter {
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private model: string,
    /** Sent as `dimensions` when the model supports shortening (e.g. gemini-embedding-001). */
    private dimensions: number | undefined,
  ) {}
  get name() {
    return `api:${this.model}`;
  }
  async embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 50) {
      const r = await post<{ data: { index: number; embedding: number[] }[] }>(
        this.baseUrl,
        this.apiKey,
        '/embeddings',
        { model: this.model, input: texts.slice(i, i + 50), ...(this.dimensions ? { dimensions: this.dimensions } : {}) },
        120_000,
      );
      out.push(...r.data.sort((a, b) => a.index - b.index).map((d) => normalize(d.embedding)));
    }
    return out;
  }
}

// Shortened embeddings are not unit-length; cosine search does not care, but keep scores comparable.
function normalize(v: number[]): number[] {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}
