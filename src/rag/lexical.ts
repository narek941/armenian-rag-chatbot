/**
 * Keyword side of the hybrid search. Character trigrams work the same for Armenian script,
 * Latin-script Armenian and Russian, need no stemmer, and survive typos ("grancvel" ~ "grancum").
 */

export function normalizeText(s: string): string {
  return s.toLowerCase().replace(/@/g, 'y').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Trigrams of each word of 3+ characters, padded like pg_trgm ("  w", " wo", "wor", ...). */
export function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of normalizeText(s).split(' ')) {
    const chars = [...w];
    if (chars.length < 3) continue;
    const p = ['␣', '␣', ...chars, '␣'];
    for (let i = 0; i < p.length - 2; i++) out.add(p[i] + p[i + 1] + p[i + 2]);
  }
  return out;
}

/** Share of the query's trigrams found in the text (0..1): "how much of the question is in there". */
export function lexScore(query: Set<string>, text: Set<string>): number {
  if (query.size === 0) return 0;
  let hit = 0;
  for (const t of query) if (text.has(t)) hit++;
  return hit / query.size;
}

// Latin-script Armenian -> Armenian script. Rough on purpose: it only has to put the words
// close enough for trigrams and embeddings ("hashvapah" -> "հաշվապահ", "grancum" -> "գրանցում").
const DIGRAPHS: [string, string][] = [
  ['sh', 'շ'], ['ch', 'չ'], ['zh', 'ժ'], ['kh', 'խ'], ['gh', 'ղ'], ['ts', 'ց'], ['dz', 'ձ'],
  ['th', 'թ'], ['ph', 'փ'], ['ou', 'ու'], ['yo', 'յո'],
];
const SINGLE: Record<string, string> = {
  a: 'ա', b: 'բ', g: 'գ', d: 'դ', e: 'ե', z: 'զ', y: 'ը', t: 'տ', i: 'ի', l: 'լ', x: 'խ', c: 'ց',
  k: 'կ', h: 'հ', j: 'ջ', m: 'մ', n: 'ն', o: 'ո', p: 'պ', r: 'ր', s: 'ս', v: 'վ', w: 'վ', f: 'ֆ',
  q: 'ք', u: 'ու', '@': 'ը',
};

export function latinToArmenian(text: string): string {
  return text.toLowerCase().replace(/[a-z@]+/g, (word) => {
    let out = '';
    for (let i = 0; i < word.length; ) {
      const two = word.slice(i, i + 2);
      const d = DIGRAPHS.find(([l]) => l === two);
      if (d) {
        out += d[1];
        i += 2;
        continue;
      }
      const ch = word[i];
      if (i === 0 && ch === 'o') out += 'օ';
      else if (i === 0 && ch === 'y') out += 'յ';
      else out += SINGLE[ch] ?? ch;
      i++;
    }
    return out;
  });
}
