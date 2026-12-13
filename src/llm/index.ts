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
      {},
      // With a fast model in front, the main model is a fallback: don't sit in rate-limit back-off.
      !!config.LLM_FAST_MODEL,
    );
  }
  return new OllamaChat(config.OLLAMA_URL, config.LLM_MODEL, config.LLM_TEMPERATURE, config.LLM_TIMEOUT_MS, config.OLLAMA_NUM_CTX);
}

/**
 * The teacher model that compiles a company's bible. Today an API (e.g. Gemma 4 31B on Google AI
 * Studio), later a local Ollama / vLLM server: only the TEACHER_* environment variables change.
 */
export function createTeacher(): LlmAdapter {
  const provider = config.TEACHER_PROVIDER || config.LLM_PROVIDER;
  const model = config.TEACHER_MODEL || config.LLM_MODEL;
  if (provider === 'fake') return new FakeChat();
  if (provider === 'openai') {
    const base = config.TEACHER_API_BASE || config.LLM_API_BASE;
    // A local vLLM / Ollama endpoint needs no key; hosted APIs do.
    const key = config.TEACHER_API_KEY || config.LLM_API_KEY || 'local';
    return new OpenAiCompatChat(base, key, model, 0.2, config.TEACHER_TIMEOUT_MS, config.LLM_MERGE_SYSTEM, {}, false);
  }
  return new OllamaChat(config.OLLAMA_URL, model, 0.2, config.TEACHER_TIMEOUT_MS, config.TEACHER_NUM_CTX);
}

/** The fast first-try model, or null when LLM_FAST_MODEL is not set (only for the OpenAI-compatible API). */
export function createFastLlm(): LlmAdapter | null {
  if (!config.LLM_FAST_MODEL || config.LLM_PROVIDER !== 'openai' || !config.LLM_API_KEY) return null;
  return new OpenAiCompatChat(
    config.LLM_API_BASE,
    config.LLM_API_KEY,
    config.LLM_FAST_MODEL,
    config.LLM_TEMPERATURE,
    config.LLM_FAST_TIMEOUT_MS,
    false,
    config.LLM_FAST_REASONING ? { reasoning_effort: config.LLM_FAST_REASONING } : {},
    true,
  );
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
