import { afterEach, describe, expect, it, vi } from 'vitest';
import { OllamaChat } from '../src/llm/ollama.js';

function ndjson(lines: object[], split = 7) {
  const s = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  const bytes = new TextEncoder().encode(s);
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += split) c.enqueue(bytes.slice(i, i + split));
      c.close();
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OLLAMA_THINK;
});

describe('OllamaChat streaming', () => {
  it('joins streamed chunks split mid-line and sends no think flag by default', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(ndjson([{ message: { content: 'Բարև ' } }, { message: { content: 'ձեզ' } }, { done: true }])),
    );
    vi.stubGlobal('fetch', fetchMock);
    const out = await new OllamaChat('http://x', 'm', 0, 5000).chat([{ role: 'user', content: 'hi' }]);
    expect(out).toBe('Բարև ձեզ');
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.stream).toBe(true);
    expect('think' in body).toBe(false);
  });

  it('passes OLLAMA_THINK=false and surfaces stream errors', async () => {
    process.env.OLLAMA_THINK = 'false';
    const fetchMock = vi.fn(async () => new Response(ndjson([{ message: { content: 'a' } }, { error: 'runner died' }])));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new OllamaChat('http://x', 'm', 0, 5000).chat([{ role: 'user', content: 'hi' }])).rejects.toThrow('runner died');
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.think).toBe(false);
  });
});
