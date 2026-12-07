export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

/** Any chat model: Gemma via Ollama today, vLLM / an API tomorrow. */
export interface LlmAdapter {
  readonly name: string;
  chat(messages: ChatMessage[]): Promise<string>;
}

/** Any embedding model. Vectors must have config.EMBED_DIM dimensions. */
export interface EmbeddingAdapter {
  readonly name: string;
  embed(texts: string[]): Promise<number[][]>;
}

/** Removes reasoning blocks some models (Gemma 4, Qwen ...) put before the answer. */
export function stripThinking(text: string): string {
  let t = text.replace(/<(thought|think|thinking)>[\s\S]*?<\/\1>/gi, '');
  // Unclosed opening tag = the model never finished thinking: nothing usable.
  if (/<(thought|think|thinking)>/i.test(t)) t = '';
  return t.trim();
}
