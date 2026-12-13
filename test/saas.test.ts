import { describe, expect, it } from 'vitest';
import { toCandidate, SLUG_RE } from '../src/saas/company.js';
import { rank } from '../src/rag/retrieve.js';

describe('multi-tenant retrieval', () => {
  it('turns Supabase rows into ranked contexts', () => {
    const rows = [
      { kind: 'kb' as const, item_id: 'a', match_text: 'Ո՞ր ժամերին եք աշխատում', vec: 0.8, question: 'Ժամեր', answer: '09:30–18:30', item: null, price_amd: null, price_note: null, source: '', verified_at: '2026-12-01' },
      { kind: 'kb' as const, item_id: 'a', match_text: 'Какой у вас график?', vec: 0.9, question: 'Ժամեր', answer: '09:30–18:30', item: null, price_amd: null, price_note: null, source: '', verified_at: '2026-12-01' },
      { kind: 'price' as const, item_id: 'p', match_text: 'Խորհրդատվություն konsultacia', vec: 0.4, question: null, answer: null, item: 'Խորհրդատվություն', price_amd: 15000, price_note: '1 ժամ', source: 'Գնացուցակ', verified_at: null },
    ];
    const ctx = rank(rows.map((r) => toCandidate(r, 'Acme')), { texts: ['какой график'], vecs: [[1]] }, 6);
    expect(ctx.map((c) => c.id)).toEqual(['a', 'price:p']);
    expect(ctx[0].vecScore).toBe(0.9);
    expect(ctx[0].source).toBe('Acme'); // empty source falls back to the company name
    expect(ctx[1].text).toContain('15 000 ֏ (1 ժամ)');
  });

  it('accepts only safe slugs', () => {
    expect(SLUG_RE.test('hashvapah-pro')).toBe(true);
    expect(SLUG_RE.test('a')).toBe(false);
    expect(SLUG_RE.test('../etc')).toBe(false);
    expect(SLUG_RE.test('Bad')).toBe(false);
  });
});

import { directAnswer } from '../src/rag/answer.js';
import { detectSmallTalk, wantsHuman } from '../src/rag/smalltalk.js';
describe('fast paths', () => {
  const kb = (id: string, vec: number, score = vec) => ({ kind: 'kb' as const, id, score, vecScore: vec, lexScore: 0, text: `Question: q\nAnswer: Աշխատում ենք 09:30–18:30`, source: 'site', verifiedAt: null });
  it('quotes a clear Armenian match without the model', () => {
    expect(directAnswer('jamy qanisin eq bacvum', 'hy-latn', [kb('hours', 0.95), kb('x', 0.7)])?.id).toBe('hours');
  });
  it('leaves close calls, Russian and weak matches to the model', () => {
    expect(directAnswer('q', 'hy', [kb('a', 0.95), kb('b', 0.94)])).toBeNull();
    expect(directAnswer('Какой график?', 'ru', [kb('hours', 0.97)])).toBeNull();
    expect(directAnswer('q', 'hy', [kb('hours', 0.8)])).toBeNull();
    expect(directAnswer('իսկ ՍՊԸ-ի՞ համար', 'hy', [kb('hours', 0.97)], [{ role: 'user', content: 'x' }])).toBeNull();
  });
  it('answers "how are you" instantly', () => {
    expect(detectSmallTalk('vonc eq?')).toBe('howareyou');
    expect(detectSmallTalk('Как дела?')).toBe('howareyou');
  });
});

import { answerQuestion } from '../src/rag/answer.js';
describe('model router', () => {
  const ctx = { kind: 'kb' as const, id: 'pay', score: 0.8, vecScore: 0.8, lexScore: 0, text: 'Question: payment\nAnswer: Կարող եք վճարել քարտով', source: 'site', verifiedAt: null };
  const deps = (fast: string | Error, main: string) => ({
    retriever: { search: async () => [ctx] },
    embedder: { name: 'e', embed: async (t: string[]) => t.map(() => [1]) },
    llm: { name: 'main', chat: async () => main },
    fastLlm: { name: 'fast', chat: async () => { if (fast instanceof Error) throw fast; return fast; } },
  });
  const good = 'TYPE: answer\nԿարող եք վճարել քարտով։\nSOURCES: 1';
  it('uses the fast model when it answers', async () => {
    const r = await answerQuestion(deps(good, 'TYPE: handoff\n[[HANDOFF]]'), 'Ինչպե՞ս վճարել');
    expect([r.model, r.handoff]).toEqual(['fast', false]);
  });
  it('falls back to the main model when the fast one gives up or fails', async () => {
    expect((await answerQuestion(deps('TYPE: handoff\n[[HANDOFF]]', good), 'Ինչպե՞ս վճարել')).model).toBe('main');
    expect((await answerQuestion(deps(new Error('429'), good), 'Ինչպե՞ս վճարել')).model).toBe('main');
  });
});

describe('router hand-off', () => {
  it('keeps the fast hand-off when nothing strongly matches (no slow second call)', async () => {
    const weak = { kind: 'kb' as const, id: 'x', score: 0.62, vecScore: 0.62, lexScore: 0, text: 'Question: q\nAnswer: Ա', source: 's', verifiedAt: null };
    let mainCalls = 0;
    const r = await answerQuestion({
      retriever: { search: async () => [weak] },
      embedder: { name: 'e', embed: async (t: string[]) => t.map(() => [1]) },
      llm: { name: 'main', chat: async () => { mainCalls++; return 'TYPE: answer\nԱ\nSOURCES: 1'; } },
      fastLlm: { name: 'fast', chat: async () => 'TYPE: handoff\n[[HANDOFF]]' },
    }, 'Ինչ-որ բան');
    expect([r.handoff, r.model, mainCalls]).toEqual([true, 'fast', 0]);
  });
});

describe('human request', () => {
  it('detects requests for a person in three languages', () => {
    for (const q of ['Ուզում եմ խոսել մարդու հետ', 'Can I talk to a real person?', 'Соедините с оператором', 'karox em xosel mardu het?']) expect(wantsHuman(q)).toBe(true);
    expect(wantsHuman('Ինչքա՞ն արժե ՍՊԸ գրանցումը')).toBe(false);
    for (const q of ['Օպերատոր', 'operator', 'Կարո՞ղ եմ խոսել օպերատորի հետ', 'позовите оператора']) expect(wantsHuman(q)).toBe(true);
    for (const q of ['Քանի՞ օպերատոր կարելի է ավելացնել', 'operatorner qani hat kareli e?', 'Сколько операторов в тарифе?']) expect(wantsHuman(q)).toBe(false);
  });
});
