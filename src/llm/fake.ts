import type { ChatMessage, EmbeddingAdapter, LlmAdapter } from './types.js';

/**
 * Offline adapters for tests and for trying the pipeline without Ollama.
 * The fake embedder hashes character trigrams, so texts that share words get similar vectors.
 * Good enough to test plumbing; useless for measuring real quality.
 */
export class FakeEmbeddings implements EmbeddingAdapter {
  readonly name = 'fake:trigram';
  constructor(private dim: number) {}
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => {
      const v = new Array<number>(this.dim).fill(0);
      const s = ` ${t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
      const chars = [...s];
      for (let i = 0; i < chars.length - 2; i++) {
        let h = 2166136261;
        for (const ch of chars.slice(i, i + 3)) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
        v[(h >>> 0) % this.dim] += 1;
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

/** Returns the answer (or price line) of context block [1] verbatim, so tests can check plumbing. */
export class FakeChat implements LlmAdapter {
  readonly name = 'fake:echo';
  async chat(messages: ChatMessage[]): Promise<string> {
    const user = messages.at(-1)?.content ?? '';
    const block = user.split(/\n\n(?=\[\d+\] )/).find((b) => b.includes('[1] '));
    if (!block) return '[[HANDOFF]]';
    const ans = block.match(/^(?:Answer|Price): (.*)$/m)?.[1];
    return ans ? `${ans}\nSOURCES: 1` : '[[HANDOFF]]';
  }
}
