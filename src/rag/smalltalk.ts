import type { Lang } from './language.js';

/**
 * Instant replies to messages that are ONLY a greeting / thanks / goodbye, so "barev" never waits
 * 15 seconds for the model or reaches the hand-off. Anything longer goes through the model.
 */
type Kind = 'greet' | 'thanks' | 'bye' | 'howareyou';

const PATTERNS: Record<Kind, string[]> = {
  greet: [
    'բարև', 'բարեւ', 'բարև ձեզ', 'բարեւ ձեզ', 'բարի օր', 'բարի երեկո', 'ողջույն', 'ողջույն ձեզ',
    'barev', 'barev dzez', 'barew', 'bari or', 'bari ereko', 'voxjuyn', 'vogjuyn', 'voghjuyn',
    'привет', 'здравствуйте', 'здраствуйте', 'добрый день', 'добрый вечер', 'доброе утро', 'салют',
    'hello', 'hi', 'hey', 'good morning', 'good afternoon', 'good evening',
  ],
  thanks: [
    'շնորհակալություն', 'շնորհակալ եմ', 'մերսի', 'շատ շնորհակալ եմ', 'մեծ մերսի',
    'shnorhakalutyun', 'shnorakalutyun', 'shnorhakal em', 'merci', 'mersi', 'mec merci', 'mets mersi',
    'спасибо', 'спасибо большое', 'благодарю', 'thanks', 'thank you', 'thx',
  ],
  howareyou: [
    'ինչպես եք', 'ինչպե՞ս եք', 'ոնց եք', 'ինչ կա', 'ոնց ես', 'ինչպես ես',
    'vonc eq', 'vonts eq', 'inchpes eq', 'inch ka', 'vonc es', 'inchpes es', 'barev vonc eq', 'barev inchpes eq',
    'как дела', 'как вы', 'как ты', 'привет как дела', 'how are you',
  ],
  bye: [
    'ցտեսություն', 'հաջող', 'հաջողություն', 'ctesutyun', 'tstesutyun', 'hajox', 'hajogh', 'hajoxutyun',
    'пока', 'до свидания', 'всего доброго', 'bye', 'goodbye', 'see you',
  ],
};

export function normalize(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

export function detectSmallTalk(text: string): Kind | null {
  const n = normalize(text);
  if (!n || n.split(' ').length > 4) return null;
  for (const kind of Object.keys(PATTERNS) as Kind[]) {
    if (PATTERNS[kind].includes(n)) return kind;
  }
  return null;
}

export function smallTalkReply(kind: Kind, lang: Lang, business: string): string {
  const ru = lang === 'ru';
  switch (kind) {
    case 'greet':
      return ru
        ? `Здравствуйте 😊 Я виртуальный помощник ${business}. Подскажу по услугам, ценам, графику работы и адресу. Чем могу помочь?`
        : `Բարև ձեզ 😊 Ես ${business}-ի վիրտուալ օգնականն եմ։ Կարող եմ պատմել մեր ծառայությունների, գների, աշխատանքային ժամերի և հասցեի մասին։ Ինչո՞վ կարող եմ օգնել։`;
    case 'howareyou':
      return ru
        ? `Спасибо, всё хорошо 😊 Я виртуальный помощник ${business}. Чем могу помочь?`
        : `Շնորհակալություն, լավ եմ 😊 Ես ${business}-ի վիրտուալ օգնականն եմ։ Ինչո՞վ կարող եմ օգնել։`;
    case 'thanks':
      return ru ? 'Пожалуйста 😊 Если появятся вопросы, пишите.' : 'Խնդրեմ 😊 Եթե այլ հարցեր ունենաք, գրեք։';
    case 'bye':
      return ru ? 'До свидания, хорошего дня 👋' : 'Ցտեսություն, լավ օր եմ մաղթում 👋';
  }
}

/** "I want to talk to a person": hand off at once, without searching or asking a model. */
const HUMAN = [
  /մարդու\s+հետ/u, /աշխատակցի\s+հետ/u, /mardu\s+het/, /ashxatakci\s+het/,
  // "operator" only as a request ("talk to an operator", a bare "operator"), not "how many operators can I add".
  /^\s*(օպերատոր|operator|оператор)\S{0,2}[\s?!.։]*$/u, /օպերատորի\s+հետ/u, /օպերատոր(ին)?\s+(եմ\s+)?(ուզ|կանչ|միաց|տվեք)/u,
  /operatori\s+het/, /operator(in)?\s+(em\s+)?(uz|kanch|miac|tveq)/, /с\s+оператором/, /(позовите|позови|дайте|нужен|хочу)\s+оператор/, /оператора\s*(пожалуйста|,|$)/, /(живым|живой|реальным)\s+(человек|сотрудник)/, /с\s+человеком/, /с\s+менеджером/,
  /real\s+person/, /human\s+(agent|being)?/, /talk\s+to\s+(a\s+)?(person|someone|agent)/,
];
export function wantsHuman(text: string): boolean {
  const n = text.toLowerCase();
  return n.length <= 120 && HUMAN.some((re) => re.test(n));
}
