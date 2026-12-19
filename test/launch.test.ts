import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatAlert, reportError, shouldSend } from '../src/ops/alert.js';
import { configStatus } from '../src/vercel/health.js';
// @ts-ignore: plain ESM helper shared by the build and the local server
import { PUBLIC_PAGES, readBrand, renderHtml, resolve, robotsTxt, sitemapXml, siteUrl } from '../scripts/site.mjs';

describe('routes (Vercel build and local server)', () => {
  it('serves the legal pages and keeps company slugs', () => {
    expect(resolve('/legal')).toEqual({ path: '/legal/index.html' });
    expect(resolve('/legal/privacy')).toEqual({ path: '/legal/privacy.html' });
    expect(resolve('/legal/terms/')).toEqual({ path: '/legal/terms.html' });
    expect(resolve('/privacy')).toEqual({ redirect: '/legal/privacy' });
    expect(resolve('/terms')).toEqual({ redirect: '/legal/terms' });
    expect(resolve('/admin/acme')).toEqual({ path: '/admin.html' });
    expect(resolve('/zhpit')).toEqual({ path: '/bot.html' });
    expect(resolve('/legal/unknown')).toEqual({ path: '/legal/unknown' }); // -> 404 page
  });

  it('reserves every single-segment public address in the database', () => {
    const sql = readFileSync('supabase/migrations/20261218_009_launch.sql', 'utf8');
    for (const name of ['legal', 'privacy', 'terms', 'cookies', 'start', 'demo', 'admin', 'billing']) expect(sql).toContain(`'${name}'`);
  });

  it('has a page for every public URL', () => {
    for (const p of PUBLIC_PAGES) {
      const r = resolve(p);
      expect(readFileSync(`public${r.path}`, 'utf8')).toContain('<html lang="hy">');
    }
  });
});

describe('brand and page placeholders', () => {
  it('reads the brand from public/brand.js', () => {
    const b = readBrand();
    expect(b.name).toBeTruthy();
    expect(b.legalVersion).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('fills %BRAND% and %SITE% and escapes them', () => {
    expect(renderHtml('<title>%BRAND%</title><link href="%SITE%/x">', { brand: { name: 'A "B" <C>' }, site: 'https://x.am' }))
      .toBe('<title>A &quot;B&quot; &lt;C></title><link href="https://x.am/x">');
  });

  it('leaves no hard-coded product name in pages and texts', () => {
    const files = readdirSync('public').filter((f) => /\.(html|js)$/.test(f) && f !== 'brand.js');
    for (const f of files) {
      const text = readFileSync(`public/${f}`, 'utf8')
        .replace(/<span data-brand="name">Zruyc AI<\/span>/g, '') // fallback text, replaced by brand.js
        .replace(/\|\| 'Zruyc AI'/g, ''); // fallback when brand.js is missing
      expect(text, f).not.toContain('Zruyc AI');
    }
  });

  it('builds robots.txt and sitemap.xml for the public pages', () => {
    expect(robotsTxt('https://x.am')).toContain('Sitemap: https://x.am/sitemap.xml');
    expect(robotsTxt('https://x.am')).toContain('Disallow: /admin');
    const xml = sitemapXml('https://x.am', '2026-12-18');
    expect(xml).toContain('<loc>https://x.am/</loc>');
    expect(xml).toContain('<loc>https://x.am/legal/privacy</loc>');
    expect(siteUrl({ PUBLIC_URL: 'https://x.am/' })).toBe('https://x.am');
    expect(siteUrl({ VERCEL_PROJECT_PRODUCTION_URL: 'p.vercel.app' })).toBe('https://p.vercel.app');
  });
});

describe('legal pages', () => {
  it('are in Armenian, marked as draft and link each other', () => {
    for (const f of ['privacy', 'terms', 'retention', 'cookies']) {
      const html = readFileSync(`public/legal/${f}.html`, 'utf8');
      expect(html).toContain('id="draft"');
      expect(html).toContain('href="/legal/privacy"');
      expect(html).toContain('ՀՕ-49-Ն');
    }
  });

  it('promise the same retention as the database job', () => {
    const page = readFileSync('public/legal/retention.html', 'utf8');
    const sql = readFileSync('supabase/migrations/20261218_009_launch.sql', 'utf8');
    expect(page).toContain('12 ամիս');
    expect(sql).toContain('retention_months integer not null default 12');
    // the widget keeps the dialog in the visitor's browser for 3 days
    expect(page).toContain('3 օր');
    expect(readFileSync('public/widget.js', 'utf8')).toContain('3 * 864e5');
  });
});

describe('alerts', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('formats the message without secrets', () => {
    const t = formatAlert('chat', new Error('boom'), { slug: 'acme', apiKey: 'sk-123', token: 'x' });
    expect(t).toContain('chat');
    expect(t).toContain('boom');
    expect(t).toContain('acme');
    expect(t).not.toContain('sk-123');
  });

  it('sends the same error once per window', () => {
    const now = 1_000_000;
    expect(shouldSend('k1', now)).toBe(true);
    expect(shouldSend('k1', now + 1000)).toBe(false);
    expect(shouldSend('k1', now + 11 * 60_000)).toBe(true);
  });

  it('posts to the webhook and Telegram when configured, and never throws', async () => {
    vi.stubEnv('ALERT_WEBHOOK_URL', 'https://hooks.example/x');
    vi.stubEnv('ALERT_TELEGRAM_CHAT_ID', '-100');
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'T');
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(reportError('test-unique-' + Math.random(), new Error('db down'))).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls).toContain('https://hooks.example/x');
    expect(urls.some((u) => u.includes('api.telegram.org/botT/sendMessage'))).toBe(true);
  });

  it('only logs when no channel is configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await reportError('quiet', 'x');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('health', () => {
  it('reports which settings are present, never their values', () => {
    const s = configStatus({ SUPABASE_URL: 'u', SUPABASE_PUBLISHABLE_KEY: 'k', LLM_API_KEY: 'secret', TELEGRAM_BOT_TOKEN: 't' } as any);
    expect(s).toMatchObject({ supabase: true, llm: true, telegram: true, billing: false, alerts: false });
    expect(JSON.stringify(s)).not.toContain('secret');
  });
});
