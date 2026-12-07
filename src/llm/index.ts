import { config } from '../config.js';
import { FakeChat, FakeEmbeddings } from './fake.js';
import { OllamaChat, OllamaEmbeddings } from './ollama.js';
import type { EmbeddingAdapter, LlmAdapter } from './types.js';

export function createLlm(): LlmAdapter {
  if (config.LLM_PROVIDER === 'fake') return new FakeChat();
  return new OllamaChat(config.OLLAMA_URL, config.LLM_MODEL, config.LLM_TEMPERATURE, config.LLM_TIMEOUT_MS);
}

export function createEmbedder(): EmbeddingAdapter {
  if (config.EMBED_PROVIDER === 'fake') return new FakeEmbeddings(config.EMBED_DIM);
  return new OllamaEmbeddings(config.OLLAMA_URL, config.EMBED_MODEL);
}

export type { ChatMessage, EmbeddingAdapter, LlmAdapter } from './types.js';
