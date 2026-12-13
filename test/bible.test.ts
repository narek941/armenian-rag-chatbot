import { describe, expect, it } from 'vitest';
import { botView, cleanBible, compileBible, missingSections, sourcesText, unknownNumbers, SECTIONS, type BibleSources } from '../src/bible/compile.js';
import { answerQuestion } from '../src/rag/answer.js';

const sources: BibleSources = {
  company: { name: 'Acme', phone: '+374 10 123456' },
  kb: [{ topic: 'Ժամեր', question: 'Երբ եք աշխատում', answer: 'Երկ–Ուրբ 09:30–18:30' }],
  prices: [{ item: 'Խորհրդատվություն', priceAmd: 15000, note: '1 ժամ' }, { item: 'Աուդիտ', priceAmd: null }],
  documents: [{ title: 'Rules', content: 'Prepayment 50%. Cancellation free 24 h before.' }],
  dialogs: [[{ role: 'customer', text: 'Barev, ka zexch?' }, { role: 'operator', text: 'Բարև ձեզ, ուսանողներին 10% զեղչ' }], null],
  unanswered: ['Do you work on Sunday?'],
};
const fullBible = SECTIONS.map((s) => `## ${s.mark} ${s.ru}\n- line`).join('\n\n');

describe('bible sources', () => {
  it('puts every source type into the prompt and counts them', () => {
    const { text, counts } = sourcesText(sources);
    expect(text).toContain('15 000 AMD (1 ժամ)');
    expect(text).toContain('after consultation');
    expect(text).toContain('Operator: Բարև ձեզ');
    expect(text).toContain('Do you work on Sunday?');
    expect(counts).toEqual({ kb: 1, prices: 2, documents: 1, dialogs: 1, unanswered: 1 });
  });
  it('cuts dialogs and documents to the size limit', () => {
    const big = { ...sources, documents: [{ title: 'Big', content: 'x'.repeat(10_000) }], dialogs: Array(50).fill([{ role: 'operator', text: 'y'.repeat(500) }]) };
    const { text, counts } = sourcesText(big, 6000);
    expect(text.length).toBeLessThan(7000);
    expect(counts.dialogs).toBeLessThan(50);
  });
});

describe('bible checks', () => {
  it('flags numbers the teacher invented', () => {
    const src = sourcesText(sources).text;
    expect(unknownNumbers('Խորհրդատվություն՝ 15 000 դրամ, աուդիտ՝ 90000', src)).toEqual(['90000']);
  });
  it('finds missing sections and strips preambles', () => {
    expect(missingSections(fullBible)).toEqual([]);
    expect(missingSections('## 🏢 About')).toContain('💰');
    expect(cleanBible('Here is the guide:\n\n## 🏢 About\n- x')).toBe('## 🏢 About\n- x');
    expect(cleanBible('```markdown\n## 🏢 About\n```')).toBe('## 🏢 About');
  });
  it('hides the internal gaps section from the customer-facing model', () => {
    const v = botView(fullBible + '\n- secret gap');
    expect(v).toContain('🚫');
    expect(v).not.toContain('🕳');
    expect(v).not.toContain('secret gap');
  });
});

describe('compileBible', () => {
  it('asks the teacher once and reports warnings', async () => {
    let prompt = '';
    const teacher = { name: 'teacher', chat: async (m: { content: string }[]) => { prompt = m.map((x) => x.content).join('\n'); return `Sure!\n${fullBible}\n- price 77777 AMD`; } };
    const b = await compileBible(teacher, sources, 'ru');
    expect(prompt).toContain('Write in Russian');
    expect(b.content.startsWith('## 🏢')).toBe(true);
    expect(b.notes).toContain('77777');
    expect(b.model).toBe('teacher');
  });
  it('refuses to run without any data', async () => {
    const empty = { company: { name: 'X' }, kb: [], prices: [], documents: [], dialogs: [], unanswered: [] };
    await expect(compileBible({ name: 't', chat: async () => fullBible }, empty)).rejects.toThrow('Տվյալներ չկան');
  });
});

describe('answering from the bible', () => {
  const deps = (seen: string[], bible: { version: number; text: string } | null) => ({
    retriever: { search: async () => [] },
    embedder: { name: 'e', embed: async (t: string[]) => t.map(() => [1]) },
    llm: { name: 'main', chat: async (m: { content: string }[]) => { seen.push(m.map((x) => x.content).join('\n')); return 'TYPE: answer\nԿիրակի օրը չենք աշխատում։\nSOURCES: 1'; } },
    bible,
  });
  it('answers from the guide when the knowledge base has nothing', async () => {
    const seen: string[] = [];
    const r = await answerQuestion(deps(seen, { version: 3, text: '## 🏢 About\nClosed on Sunday' }), 'Կիրակի օրը աշխատու՞մ եք');
    expect(r.handoff).toBe(false);
    expect(r.sources[0].id).toBe('bible:v3');
    expect(seen[0]).toContain('COMPANY GUIDE');
    expect(seen[0]).toContain('Closed on Sunday');
  });
  it('still hands off without a guide and without matches', async () => {
    const r = await answerQuestion(deps([], null), 'Կիրակի օրը աշխատու՞մ եք');
    expect(r.handoff).toBe(true);
  });
  it('blocks numbers that are neither in the base nor in the guide', async () => {
    const r = await answerQuestion({ ...deps([], { version: 1, text: 'Consultation 15 000 AMD' }),
      llm: { name: 'main', chat: async () => 'TYPE: answer\nԱրժե 20 000 դրամ\nSOURCES: 1' } }, 'Ինչքա՞ն արժե');
    expect([r.handoff, r.reason]).toEqual([true, 'unsupported_number']);
  });
});
