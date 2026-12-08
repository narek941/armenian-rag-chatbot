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
    expect(ctx[1].text).toContain('15 000 AMD (1 ժամ)');
  });

  it('accepts only safe slugs', () => {
    expect(SLUG_RE.test('hashvapah-pro')).toBe(true);
    expect(SLUG_RE.test('a')).toBe(false);
    expect(SLUG_RE.test('../etc')).toBe(false);
    expect(SLUG_RE.test('Bad')).toBe(false);
  });
});
