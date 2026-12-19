import { stripThinking, type ChatMessage, type EmbeddingAdapter, type LlmAdapter } from './types.js';

async function post<T>(url: string, body: unknown, timeoutMs: number): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Ollama ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** OLLAMA_REPEAT_PENALTY / OLLAMA_NUM_PREDICT: small local models can loop on one line until the
 * context fills (gemma4:12b does on long guide prompts); a repeat penalty and an output cap stop it. */
function extraOptions(): Record<string, number> {
  const o: Record<string, number> = {};
  const rp = Number(process.env.OLLAMA_REPEAT_PENALTY);
  if (rp > 0) Object.assign(o, { repeat_penalty: rp, repeat_last_n: 256 });
  const np = Number(process.env.OLLAMA_NUM_PREDICT);
  if (np > 0) o.num_predict = np;
  return o;
}

function thinkFlag(): { think?: boolean } {
  const v = process.env.OLLAMA_THINK?.trim().toLowerCase();
  return v ? { think: v === 'true' || v === '1' } : {};
}

export class OllamaChat implements LlmAdapter {
  constructor(
    private baseUrl: string,
    private model: string,
    private temperature: number,
    private timeoutMs: number,
    // Ollama's default context (a few thousand tokens) cuts long prompts silently: the teacher's
    // sources need far more. 0 = Ollama's default.
    private numCtx = 0,
  ) {}
  get name() {
    return `ollama:${this.model}`;
  }
  async chat(messages: ChatMessage[]): Promise<string> {
    // Streamed: with stream=false Ollama sends no headers until the whole answer is ready, and
    // Node's fetch gives up after 5 minutes without headers — long teacher prompts take longer.
    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // `think` only when OLLAMA_THINK is set: Ollama rejects it for models without a thinking mode.
      body: JSON.stringify({ model: this.model, messages, stream: true, ...thinkFlag(), options: { temperature: this.temperature, ...(this.numCtx ? { num_ctx: this.numCtx } : {}), ...extraOptions() } }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok || !res.body) throw new Error(`Ollama ${this.baseUrl}/api/chat -> ${res.status}: ${await res.text()}`);
    let text = '';
    let buf = '';
    const decoder = new TextDecoder();
    const take = (line: string) => {
      if (!line.trim()) return;
      const j = JSON.parse(line) as { message?: { content?: string }; error?: string };
      if (j.error) throw new Error(`Ollama /api/chat: ${j.error}`);
      text += j.message?.content ?? '';
    };
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        take(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    }
    take(buf + decoder.decode());
    return stripThinking(text);
  }
}

export class OllamaEmbeddings implements EmbeddingAdapter {
  constructor(private baseUrl: string, private model: string) {}
  get name() {
    return `ollama:${this.model}`;
  }
  async embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 32) {
      const r = await post<{ embeddings: number[][] }>(
        `${this.baseUrl}/api/embed`,
        { model: this.model, input: texts.slice(i, i + 32) },
        120_000,
      );
      out.push(...r.embeddings);
    }
    return out;
  }
}
