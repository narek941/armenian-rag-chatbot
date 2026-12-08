import { config } from '../config.js';
import { FakeChat, FakeEmbeddings } from './fake.js';
import { OllamaChat, OllamaEmbeddings } from './ollama.js';
import { OpenAiCompatChat, OpenAiCompatEmbeddings } from './openai.js';
import type { EmbeddingAdapter, LlmAdapter } from './types.js';

export function createLlm(): LlmAdapter {
  if (config.LLM_PROVIDER === 'fake') return new FakeChat();
  if (config.LLM_PROVIDER === 'openai') {
    if (!config.LLM_API_KEY) throw new Error('LLM_PROVIDER=openai needs LLM_API_KEY in .env');
    return new OpenAiCompatChat(
      config.LLM_API_BASE,
      config.LLM_API_KEY,
      config.LLM_MODEL,
      config.LLM_TEMPERATURE,
      config.LLM_TIMEOUT_MS,
      config.LLM_MERGE_SYSTEM,
    );
  }
  return new OllamaChat(config.OLLAMA_URL, config.LLM_MODEL, config.LLM_TEMPERATURE, config.LLM_TIMEOUT_MS);
}

export function createEmbedder(): EmbeddingAdapter {
  if (config.EMBED_PROVIDER === 'fake') return new FakeEmbeddings(config.EMBED_DIM);
  if (config.EMBED_PROVIDER === 'openai') {
    const key = config.EMBED_API_KEY || config.LLM_API_KEY;
    if (!key) throw new Error('EMBED_PROVIDER=openai needs EMBED_API_KEY or LLM_API_KEY in .env');
    return new OpenAiCompatEmbeddings(
      config.EMBED_API_BASE || config.LLM_API_BASE,
      key,
      config.EMBED_MODEL,
      config.EMBED_SEND_DIMENSIONS ? config.EMBED_DIM : undefined,
    );
  }
  return new OllamaEmbeddings(config.OLLAMA_URL, config.EMBED_MODEL);
}

export type { ChatMessage, EmbeddingAdapter, LlmAdapter } from './types.js';
