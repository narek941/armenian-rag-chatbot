import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseWebhook, toWhatsAppText, validSignature, waKey } from '../src/saas/whatsapp.js';

// Shape of the webhook the Cloud API (and the ama4devs mock) delivers.
const hook = (messages: unknown[], contacts = [{ profile: { name: 'Անի' }, wa_id: '37491112233' }]) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: '100000000000001', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '37499203040', phone_number_id: '1234567890' }, contacts, messages,
  } }] }],
});

describe('WhatsApp webhook', () => {
  it('reads text messages with the profile name and the company number', () => {
    const m = parseWebhook(hook([{ from: '37491112233', id: 'wamid.1', timestamp: '1797186903', type: 'text', text: { body: ' plomban inch arzhe? ' } }]));
    expect(m).toEqual([{ phoneNumberId: '1234567890', from: '37491112233', name: 'Անի', id: 'wamid.1', text: 'plomban inch arzhe?', timestamp: 1797186903 }]);
  });
  it('treats button and list replies as text, skips media and statuses', () => {
    const m = parseWebhook(hook([
      { from: '1', id: 'a', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'y', title: 'Այո' } } },
      { from: '1', id: 'b', type: 'button', button: { text: 'Գրանցվել' } },
      { from: '1', id: 'c', type: 'image', image: { id: 'x' } },
    ]));
    expect(m.map((x) => x.text)).toEqual(['Այո', 'Գրանցվել']);
    expect(parseWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: 'x', status: 'read' }] } }] }] })).toEqual([]);
    expect(parseWebhook({ object: 'page' })).toEqual([]);
  });
  it('checks x-hub-signature-256 with the app secret', () => {
    const raw = JSON.stringify(hook([]));
    const sig = 'sha256=' + createHmac('sha256', 's3cret').update(raw).digest('hex');
    expect(validSignature(raw, sig, 's3cret')).toBe(true);
    expect(validSignature(raw + ' ', sig, 's3cret')).toBe(false);
    expect(validSignature(raw, sig, 'other')).toBe(false);
    expect(validSignature(raw, undefined, 's3cret')).toBe(false);
  });
  it('sends the answer without the source footer, with WhatsApp bold', () => {
    expect(toWhatsAppText('Պլոմբը՝ **22 000 ֏**։\n\nԱղբյուր՝ Գնացուցակ')).toBe('Պլոմբը՝ *22 000 ֏*։');
    expect(toWhatsAppText('x'.repeat(5000))).toHaveLength(4096);
    expect(waKey('37491112233')).toBe('wa:37491112233');
  });
});
