import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenAiCompatChat, OpenAiCompatEmbeddings } from '../src/llm/openai.js';

const seen: { url: string; auth: string; body: any }[] = [];
let calls429 = 0;
let base = '';
const server = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => {
    const body = JSON.parse(b);
    seen.push({ url: req.url!, auth: String(req.headers.authorization), body });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/chat/completions' && body.model === 'flaky' && calls429++ === 0) {
      res.statusCode = 429;
      res.setHeader('retry-after', '0.01');
      return res.end('{}');
    }
    if (req.url === '/v1/chat/completions') return res.end(JSON.stringify({ choices: [{ message: { content: ' Պատասխան ' } }] }));
    res.end(JSON.stringify({ data: body.input.map((_: string, i: number) => ({ index: i, embedding: [3, 4] })).reverse() }));
  });
});

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
});
afterAll(() => server.close());

describe('OpenAI-compatible adapters', () => {
  it('sends bearer key, folds system prompt when asked', async () => {
    const chat = new OpenAiCompatChat(base, 'k1', 'gemma-4-31b-it', 0.1, 5000, true);
    const out = await chat.chat([
      { role: 'system', content: 'RULES' },
      { role: 'user', content: 'Q' },
    ]);
    expect(out).toBe('Պատասխան');
    const last = seen.at(-1)!;
    expect(last.auth).toBe('Bearer k1');
    expect(last.body.messages).toEqual([{ role: 'user', content: 'RULES\n\nQ' }]);
  });
  it('retries after 429', async () => {
    const chat = new OpenAiCompatChat(base, 'k1', 'flaky', 0.1, 5000, false);
    expect(await chat.chat([{ role: 'user', content: 'Q' }])).toBe('Պատասխան');
  });
  it('embeds in order, normalizes and passes dimensions', async () => {
    const e = new OpenAiCompatEmbeddings(base, 'k2', 'gemini-embedding-001', 768);
    expect(await e.embed(['a', 'b'])).toEqual([[0.6, 0.8], [0.6, 0.8]]);
    expect(seen.at(-1)!.body.dimensions).toBe(768);
  });
});
