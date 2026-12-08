import { describe, expect, it } from 'vitest';
import { detectLang } from '../src/rag/language.js';
import { buildMessages, parseOutput, unsupportedNumbers } from '../src/rag/prompt.js';
import type { Context } from '../src/rag/retrieve.js';
import { shouldAnswer, type MessageCreated } from '../src/chatwoot/webhook.js';
import { FakeChat, FakeEmbeddings } from '../src/llm/fake.js';

const ctx = (text: string): Context => ({ kind: 'kb', id: 'x', score: 0.9, vecScore: 0.9, lexScore: 0, text, source: 's', verifiedAt: null });

describe('detectLang', () => {
  it('detects scripts', () => {
    expect(detectLang('Քանիսի՞ն եք բացվում')).toBe('hy');
    expect(detectLang('Сколько стоит пломба?')).toBe('ru');
    expect(detectLang('Inchqan arzhe?')).toBe('hy-latn');
  });
});

describe('parseOutput', () => {
  it('splits SOURCES line', () => {
    expect(parseOutput('Բաց ենք 10:00-ից։\nSOURCES: 1, 3')).toEqual({ type: 'answer', text: 'Բաց ենք 10:00-ից։', used: [1, 3], handoff: false });
  });
  it('reads the TYPE line', () => {
    expect(parseOutput('TYPE: smalltalk\nԲարև ձեզ 😊\nSOURCES: -')).toEqual({ type: 'smalltalk', text: 'Բարև ձեզ 😊', used: [], handoff: false });
    expect(parseOutput('TYPE: handoff\n[[HANDOFF]]').handoff).toBe(true);
  });
  it('detects handoff', () => {
    expect(parseOutput('[[HANDOFF]]').handoff).toBe(true);
    expect(parseOutput('').handoff).toBe(true);
  });
});

describe('unsupportedNumbers', () => {
  const c = [ctx('Service: Լցանյութ\nPrice: 18 000 AMD (from)')];
  it('accepts numbers present in context in any format', () => {
    expect(unsupportedNumbers('Արժե 18 000 դրամ', c)).toEqual([]);
    expect(unsupportedNumbers('Стоит 18,000 драм', c)).toEqual([]);
    expect(unsupportedNumbers('18000 AMD', c)).toEqual([]);
  });
  it('flags invented prices', () => {
    expect(unsupportedNumbers('Արժե 25 000 դրամ', c)).toEqual(['25000']);
  });
});

describe('buildMessages', () => {
  it('numbers the context and asks for the customer language', () => {
    const m = buildMessages('Biz', 'Сколько?', 'ru', [ctx('Answer: A'), ctx('Answer: B')]);
    expect(m[0].content).toContain('Reply in Russian');
    expect(m[1].content).toContain('[1] (source: s)\nAnswer: A');
    expect(m[1].content).toContain('[2] (source: s)\nAnswer: B');
  });
});

describe('shouldAnswer', () => {
  const base: MessageCreated = {
    event: 'message_created',
    message_type: 'incoming',
    content: 'բարև',
    account: { id: 1 },
    conversation: { id: 2, status: 'pending' },
  };
  it('answers new customer messages while the bot owns the conversation', () => expect(shouldAnswer(base)).toBe(true));
  it('ignores outgoing messages', () => expect(shouldAnswer({ ...base, message_type: 'outgoing' })).toBe(false));
  it('stays quiet after hand-off', () =>
    expect(shouldAnswer({ ...base, conversation: { id: 2, status: 'open' } })).toBe(false));
  it('ignores empty content', () => expect(shouldAnswer({ ...base, content: '  ' })).toBe(false));
});

describe('fake adapters', () => {
  it('similar texts get closer vectors', async () => {
    const e = new FakeEmbeddings(256);
    const [a, b, c] = await e.embed(['ատամների մաքրում', 'ատամների մաքրումը', 'Сколько стоит пломба']);
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i], 0);
    expect(dot(a, b)).toBeGreaterThan(dot(a, c));
  });
  it('fake chat echoes block 1', async () => {
    const out = await new FakeChat().chat(buildMessages('B', 'q', 'hy', [ctx('Question: q\nAnswer: Պատասխան')]));
    expect(out).toBe('Պատասխան\nSOURCES: 1');
  });
});

import { stripThinking } from '../src/llm/types.js';
describe('stripThinking', () => {
  it('removes reasoning blocks', () => {
    expect(stripThinking('<thought>plan…</thought>\nԲարև')).toBe('Բարև');
    expect(stripThinking('<think>a</think>Ok')).toBe('Ok');
    expect(stripThinking('<thought>never closed')).toBe('');
    expect(stripThinking('Plain')).toBe('Plain');
  });
});

import { readFileSync } from 'node:fs';
import { MemoryRetriever } from '../src/rag/memory.js';
describe('MemoryRetriever', () => {
  it('finds the right entry from the demo CSVs', async () => {
    const e = new FakeEmbeddings(256);
    const m = await MemoryRetriever.fromCsv(readFileSync('data/kb.csv', 'utf8'), readFileSync('data/prices.csv', 'utf8'), e);
    const [q] = await e.embed(['Կիրակի աշխատու՞մ եք']);
    const res = await m.search({ texts: ['Կիրակի աշխատու՞մ եք'], vecs: [q] }, 4);
    expect(res[0].id).toBe('hours');
    expect(res.length).toBe(4);
  });
});

import { hasForeignScript } from '../src/rag/prompt.js';
describe('hasForeignScript', () => {
  it('flags letters of other alphabets', () => {
    expect(hasForeignScript('ул. Цिराни 14')).toBe(true);
    expect(hasForeignScript('Ծիրանի փ. 14, ул. Цирани, Tsirani — 90 000 AMD «ok» 👍')).toBe(false);
  });
});

import { detectSmallTalk } from '../src/rag/smalltalk.js';
describe('detectSmallTalk', () => {
  it('catches bare greetings / thanks / bye in all scripts', () => {
    expect(detectSmallTalk('barev')).toBe('greet');
    expect(detectSmallTalk('Բարև ձեզ!')).toBe('greet');
    expect(detectSmallTalk('Привет 👋')).toBe('greet');
    expect(detectSmallTalk('shnorhakalutyun')).toBe('thanks');
    expect(detectSmallTalk('Спасибо большое!')).toBe('thanks');
    expect(detectSmallTalk('ctesutyun')).toBe('bye');
  });
  it('leaves real questions to the model', () => {
    expect(detectSmallTalk('barev, inchqan e arzhe SPY grancely?')).toBeNull();
    expect(detectSmallTalk('Сколько стоит?')).toBeNull();
  });
});

import { latinToArmenian, lexScore, trigrams } from '../src/rag/lexical.js';
describe('lexical', () => {
  it('transliterates Latin-script Armenian', () => {
    expect(latinToArmenian('hashvapah')).toBe('հաշվապահ');
    expect(latinToArmenian('grancum')).toBe('գրանցում');
  });
  it('scores shared words, tolerant to endings', () => {
    const t = trigrams('Շենքի բակում կա անվճար կայանատեղի');
    expect(lexScore(trigrams('կայանատեղի կա՞'), t)).toBeGreaterThan(0.8);
    expect(lexScore(trigrams('աշխատավարձ'), t)).toBeLessThan(0.2);
  });
});
