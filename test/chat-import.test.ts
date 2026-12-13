import { describe, expect, it } from 'vitest';
// @ts-ignore plain browser module, no type declarations
import { fixMetaText, guessOwner, parseFile, scrub, toDocument } from '../public/chat-import.js';

const tgFull = {
  personal_information: { user_id: 1 },
  chats: { list: [
    { name: 'Anna Petrosyan', type: 'personal_chat', id: 2, messages: [
      { id: 1, type: 'message', date: '2026-11-01T10:00:00', from: 'Anna Petrosyan', from_id: 'user2', text: 'Barev, inch arzhe xorhrdatvutyun@? Im hamar@ +374 91 123456' },
      { id: 2, type: 'message', date: '2026-11-01T10:05:00', from: 'Hashvapah', from_id: 'user1', text: [{ type: 'bold', text: 'Բարև ձեզ' }, ', 15 000 դրամ։ Զանգեք +374 10 555555'] },
      { id: 3, type: 'service', date: '2026-11-01T10:06:00', actor: 'x', action: 'phone_call' },
    ] },
    { name: 'Gor', type: 'personal_chat', id: 3, messages: [
      { id: 1, type: 'message', date: '2026-11-02T10:00:00', from: 'Gor', from_id: 'user3', text: 'Привет, Анна сказала у вас скидка' },
      { id: 2, type: 'message', date: '2026-11-02T10:01:00', from: 'Hashvapah', from_id: 'user1', text: 'Да, 10% студентам' },
    ] },
    { name: 'Channel', type: 'public_channel', id: 4, messages: [{ id: 1, type: 'message', date: '2026-11-02T10:00:00', from: 'Hashvapah', text: 'post' }] },
  ] },
};

// Instagram stores UTF-8 as Latin-1 characters.
const mojibake = (s: string) => String.fromCharCode(...new TextEncoder().encode(s));
const insta = {
  participants: [{ name: mojibake('Արամ') }, { name: 'hashvapah.pro' }],
  title: mojibake('Արամ'),
  messages: [
    { sender_name: 'hashvapah.pro', timestamp_ms: 2000, content: mojibake('Այո, աշխատում ենք շաբաթ օրը') },
    { sender_name: mojibake('Արամ'), timestamp_ms: 1000, content: mojibake('Շաբաթ օրը աշխատու՞մ եք, Արամ եմ, aram@mail.am') },
    { sender_name: mojibake('Արամ'), timestamp_ms: 1500, content: 'Liked a message' },
  ],
};

const waAndroid = `12/31/25, 9:15 PM - Messages and calls are end-to-end encrypted.
12/31/25, 9:15 PM - Lilit: Barev, karox em gal vaxy?
mek el harc
12/31/25, 9:20 PM - Hashvapah Pro: Բարև, այո, 10:00-ին
12/31/25, 9:21 PM - Lilit: <Media omitted>`;
const waIphone = `[31.12.25, 21:15:03] Lilit: Здравствуйте, карта 4111 1111 1111 1111
[31.12.25, 21:16:00] Hashvapah Pro: Не присылайте номер карты, пожалуйста`;

describe('chat export parsers', () => {
  it('reads a full Telegram export, skipping channels and service messages', () => {
    const chats = parseFile('result.json', JSON.stringify(tgFull));
    expect(chats).toHaveLength(2);
    expect(chats[0].messages).toHaveLength(2);
    expect(chats[0].messages[1].text).toBe('Բարև ձեզ, 15 000 դրամ։ Զանգեք +374 10 555555');
  });
  it('reads Instagram threads, fixes the encoding and sorts oldest first', () => {
    expect(fixMetaText(mojibake('Բարև'))).toBe('Բարև');
    const [c] = parseFile('messages/inbox/aram_123/message_1.json', JSON.stringify(insta));
    expect(c.source).toBe('instagram');
    expect(c.messages.map((m: { sender: string }) => m.sender)).toEqual(['Արամ', 'hashvapah.pro']);
  });
  it('reads WhatsApp exports in Android and iPhone formats', () => {
    const [a] = parseFile('WhatsApp Chat with Lilit.txt', waAndroid);
    expect(a.title).toBe('Lilit');
    expect(a.messages).toHaveLength(2);
    expect(a.messages[0].text).toBe('Barev, karox em gal vaxy?\nmek el harc');
    const [b] = parseFile('chat.txt', waIphone);
    expect(b.messages.map((m: { sender: string }) => m.sender)).toEqual(['Lilit', 'Hashvapah Pro']);
  });
  it('ignores unrelated files', () => {
    expect(parseFile('photo.jpg', 'x')).toEqual([]);
    expect(parseFile('data.json', '{"a":1}')).toEqual([]);
    expect(parseFile('bad.json', '{')).toEqual([]);
  });
});

describe('company side and personal data', () => {
  it('guesses the company as the sender present in most chats', () => {
    expect(guessOwner(parseFile('result.json', JSON.stringify(tgFull)))).toBe('Hashvapah');
  });
  it('hides customer phones, e-mails, cards and names but keeps the company phone and prices', () => {
    const doc = toDocument(parseFile('result.json', JSON.stringify(tgFull)), 'Hashvapah');
    expect(doc.chats).toBe(2);
    expect(doc.text).toContain('Customer: Barev, inch arzhe xorhrdatvutyun@? Im hamar@ [телефон]');
    expect(doc.text).toContain('Company: Բարև ձեզ, 15 000 դրամ։ Զանգեք +374 10 555555');
    expect(doc.text).not.toContain('91 123456');
    expect(doc.text).not.toContain('Anna');
    expect(doc.text.indexOf('10% студентам')).toBeLessThan(doc.text.indexOf('15 000')); // newest first
  });
  it('scrubs card numbers everywhere and the customer contact the company repeats', () => {
    expect(scrub('карта 4111 1111 1111 1111', { isCompany: true })).toBe('карта [карта]');
    expect(scrub('Перезвоню на 091123456', { isCompany: true, customerDigits: new Set(['091123456']) })).toBe('Перезвоню на [телефон]');
    expect(scrub('Цена 15 000, дата 31.12.2025', { isCompany: false })).toBe('Цена 15 000, дата 31.12.2025');
    const doc = toDocument(parseFile('m/message_1.json', JSON.stringify(insta)), 'hashvapah.pro');
    expect(doc.text).toContain('[имя] եմ, [e-mail]');
  });
  it('skips chats where the company never answered and respects the size limit', () => {
    const chats = parseFile('result.json', JSON.stringify(tgFull));
    expect(toDocument(chats, 'Nobody').chats).toBe(0);
    expect(toDocument(chats, 'Hashvapah', { maxChars: 120 }).chats).toBe(1);
  });
});
