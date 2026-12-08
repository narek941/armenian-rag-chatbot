import { describe, expect, it } from 'vitest';
import { findContact, webhookSecret } from '../src/saas/telegram.js';

describe('findContact', () => {
  it('finds Armenian phone numbers and emails', () => {
    expect(findContact('zangeq 093 12 34 56')).toBe('093 12 34 56');
    expect(findContact('Мой номер +374 91 123456, спасибо')).toContain('+374 91 123456');
    expect(findContact('grek info@acc.am')).toBe('info@acc.am');
  });
  it('ignores ordinary numbers', () => {
    expect(findContact('Ինչքա՞ն արժե 50 գործարքի համար')).toBe('');
    expect(findContact('ԱԱՀ 20%')).toBe('');
    expect(findContact('от 60 000 - 90 000 драм')).toBe('');
  });
});

describe('webhookSecret', () => {
  it('is stable and token-specific', () => {
    expect(webhookSecret('a')).toBe(webhookSecret('a'));
    expect(webhookSecret('a')).not.toBe(webhookSecret('b'));
    expect(webhookSecret('a')).toMatch(/^[a-f0-9]{48}$/);
  });
});
