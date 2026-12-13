// Messenger chat exports -> scrubbed dialogs for the «Библия» teacher. Runs in the browser (admin),
// so big export files never leave the computer: only the cleaned text is saved as a document.
//
// Supported exports:
//   Telegram Desktop  Settings → Advanced → Export Telegram data (JSON) → result.json,
//                     or one chat: ⋮ → Export chat history → JSON
//   Instagram / Facebook Messenger  Accounts Center → Download your information → Messages, JSON
//                     (the .zip, or the message_1.json files from it)
//   WhatsApp          chat → Export chat → Without media → .txt (Android and iPhone formats)
//
// A chat becomes "Customer:" / "Company:" lines. The company side is the participant who writes
// in the most chats (the account owner); the admin can pick another one.

/** @typedef {{ sender: string, text: string, at?: number }} Msg */
/** @typedef {{ title: string, source: string, messages: Msg[] }} Chat */

// Instagram/Facebook exports store UTF-8 bytes as Latin-1 characters ("Ð\u009f…"): undo that.
export function fixMetaText(s) {
  if (!s || !/[\u0080-ÿ]/.test(s)) return s || '';
  try {
    const bytes = Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 0xff));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return s;
  }
}

const tgText = (t) => (typeof t === 'string' ? t : Array.isArray(t) ? t.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('') : '');

/** Telegram result.json: a full export (chats.list) or a single chat. */
export function parseTelegram(json) {
  const list = json?.chats?.list ?? (Array.isArray(json?.messages) ? [json] : []);
  return list
    .filter((c) => !c.type || /personal_chat|private_group|private_supergroup/.test(c.type))
    .map((c) => ({
      title: c.name || 'Telegram',
      source: 'telegram',
      messages: (c.messages || [])
        .filter((m) => m.type === 'message' && (m.from || m.from_id))
        .map((m) => ({ sender: m.from || String(m.from_id), text: tgText(m.text).trim(), at: Date.parse(m.date) || undefined }))
        .filter((m) => m.text),
    }))
    .filter((c) => c.messages.length);
}

/** One Instagram / Messenger thread file (message_N.json). */
export function parseMeta(json, source = 'instagram') {
  if (!Array.isArray(json?.messages) || !Array.isArray(json?.participants)) return [];
  const messages = json.messages
    .filter((m) => m.sender_name && typeof m.content === 'string')
    .map((m) => ({ sender: fixMetaText(m.sender_name), text: fixMetaText(m.content).trim(), at: m.timestamp_ms }))
    .filter((m) => m.text && !/^(Liked a message|Reacted .* to your message|.* sent an attachment\.)$/.test(m.text))
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0)); // the export is newest first
  return messages.length ? [{ title: fixMetaText(json.title) || source, source, messages }] : [];
}

// "12/31/23, 9:15 PM - Name: text"  (Android)   "[31.12.23, 21:15:03] Name: text"  (iPhone)
const WA_LINE = /^‎?\[?(\d{1,4}[./-]\d{1,2}[./-]\d{1,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp]\.?[Mm]\.?)?)\]?\s*(?:-|–)?\s*([^:]{1,80}?):\s([\s\S]*)$/;
const WA_SKIP = /^‎?(<Media omitted>|<Без медиафайлов>|<Медиа отсутствуют>|image omitted|video omitted|audio omitted|sticker omitted|document omitted|GIF omitted|This message was deleted|Это сообщение удалено|Messages and calls are end-to-end encrypted)/i;

/** WhatsApp "Export chat" .txt. */
export function parseWhatsApp(text, title = 'WhatsApp') {
  const messages = [];
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const m = raw.match(WA_LINE);
    if (m) messages.push({ sender: m[3].trim(), text: m[4].trim() });
    else if (messages.length && raw.trim()) messages[messages.length - 1].text += '\n' + raw.trim();
  }
  const clean = messages.filter((m) => m.text && !WA_SKIP.test(m.text));
  return clean.length ? [{ title: title.replace(/\.txt$/i, '').replace(/^WhatsApp Chat with |^Чат WhatsApp с /i, ''), source: 'whatsapp', messages: clean }] : [];
}

/** Picks the parser by file name and content. Returns [] for files that are not chats. */
export function parseFile(name, text) {
  if (/\.txt$/i.test(name)) return parseWhatsApp(text, name.split('/').pop());
  if (!/\.json$/i.test(name)) return [];
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  if (json?.chats?.list || (Array.isArray(json?.messages) && json.messages[0] && 'from' in json.messages[0]) || json?.type === 'personal_chat') return parseTelegram(json);
  if (Array.isArray(json?.participants)) return parseMeta(json, /facebook|messenger/i.test(name) ? 'messenger' : 'instagram');
  return [];
}

/** The sender who appears in the most chats (ties: more messages) is most likely the company account. */
export function guessOwner(chats) {
  const inChats = new Map(), count = new Map();
  for (const c of chats) {
    for (const s of new Set(c.messages.map((m) => m.sender))) inChats.set(s, (inChats.get(s) || 0) + 1);
    for (const m of c.messages) count.set(m.sender, (count.get(m.sender) || 0) + 1);
  }
  return [...inChats.keys()].sort((a, b) => inChats.get(b) - inChats.get(a) || count.get(b) - count.get(a))[0] || '';
}

/** Senders ordered by how many chats they are in (for the "who is the company" picker). */
export function senders(chats) {
  const n = new Map();
  for (const c of chats) for (const s of new Set(c.messages.map((m) => m.sender))) n.set(s, (n.get(s) || 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([name, chats]) => ({ name, chats }));
}

// ---------- personal data ----------
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const CARD = /\b(?:\d[ -]?){13,19}\b/g;
const PHONE = /(?:\+|\b00)?\d[\d\s().-]{6,16}\d/g;
const digits = (s) => s.replace(/\D/g, '');

/**
 * Removes contact data. Customer messages lose every phone, e-mail and card number; company messages
 * keep their own phone/e-mail (useful facts like the office number) but lose any that the customer
 * wrote, and all card numbers. Participant names are replaced everywhere.
 */
export function scrub(text, { isCompany, customerDigits = new Set(), names = [] } = {}) {
  let t = text.replace(CARD, (m) => (digits(m).length >= 13 ? '[карта]' : m));
  t = t.replace(EMAIL, (m) => (isCompany && !customerDigits.has(m.toLowerCase()) ? m : '[e-mail]'));
  t = t.replace(PHONE, (m) => {
    const d = digits(m);
    if (d.length < 8 || d.length > 15) return m; // prices, dates, short numbers stay
    if (/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(m.trim())) return m; // a date
    return isCompany && !customerDigits.has(d) ? m : '[телефон]';
  });
  for (const n of names) {
    for (const part of n.split(/\s+/).filter((p) => p.length >= 3)) {
      t = t.replace(new RegExp(`(?<![\\p{L}])${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}])`, 'giu'), '[имя]');
    }
  }
  return t;
}

/**
 * Builds the teacher document: chats where the company answered, newest first, scrubbed, each message
 * cut to 500 characters, at most maxChars in total.
 */
export function toDocument(chats, owner, { maxChars = 150_000 } = {}) {
  const useful = chats
    .filter((c) => c.messages.some((m) => m.sender === owner) && c.messages.some((m) => m.sender !== owner))
    .sort((a, b) => (b.messages.at(-1)?.at ?? 0) - (a.messages.at(-1)?.at ?? 0));
  const parts = [];
  let used = 0, kept = 0, messages = 0;
  for (const c of useful) {
    const customerNames = [...new Set(c.messages.filter((m) => m.sender !== owner).map((m) => m.sender))];
    const customerDigits = new Set();
    for (const m of c.messages) if (m.sender !== owner) {
      for (const p of m.text.match(PHONE) || []) customerDigits.add(digits(p));
      for (const e of m.text.match(EMAIL) || []) customerDigits.add(e.toLowerCase());
    }
    const lines = [];
    let prev = '';
    for (const m of c.messages) {
      const isCompany = m.sender === owner;
      const who = isCompany ? 'Company' : 'Customer';
      const body = scrub(m.text, { isCompany, customerDigits, names: customerNames }).replace(/\s+/g, ' ').slice(0, 500);
      // Consecutive messages of one side are merged into one line.
      if (who === prev) lines[lines.length - 1] += ' ' + body;
      else lines.push(`${who}: ${body}`);
      prev = who;
    }
    const block = `-- ${c.source} dialog ${kept + 1}\n${lines.join('\n')}`;
    if (used + block.length > maxChars) break;
    parts.push(block);
    used += block.length + 2;
    kept++;
    messages += c.messages.length;
  }
  return { text: parts.join('\n\n'), chats: kept, skipped: chats.length - kept, messages };
}
