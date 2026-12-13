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
    const r = await post<{ message: { content: string } }>(
      `${this.baseUrl}/api/chat`,
      // No `think` flag: Ollama rejects it for models without a thinking mode.
      { model: this.model, messages, stream: false, options: { temperature: this.temperature, ...(this.numCtx ? { num_ctx: this.numCtx } : {}) } },
      this.timeoutMs,
    );
    return stripThinking(r.message.content);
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
