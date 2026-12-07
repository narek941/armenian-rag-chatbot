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
