// Shared by the Vercel build (scripts/build-vercel.mjs) and the local server (scripts/dev-web.ts):
// the URL routes, the brand (from public/brand.js), page placeholders, robots.txt and sitemap.xml.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/** Pages that search engines may index (everything else is either private or per-company). */
export const PUBLIC_PAGES = ['/', '/start', '/demo', '/legal', '/legal/privacy', '/legal/terms', '/legal/retention', '/legal/cookies'];

/** Short addresses that redirect to the legal pages. Their names are reserved slugs in the database. */
export const REDIRECTS = [{ src: '^/(privacy|terms|cookies)/?$', location: '/legal/$1' }];

/** Rewrites after the filesystem check; order matters (the company slug catch-all is last). */
export const ROUTES = [
  { src: '^/admin(?:/[a-z0-9-]*)?/?$', dest: '/admin.html' },
  { src: '^/(start|demo)/?$', dest: '/$1.html' },
  { src: '^/billing(?:/[a-z0-9-]*)?/?$', dest: '/billing.html' },
  { src: '^/api/billing-cron/?$', dest: '/api/billing?cron=1' },
  { src: '^/legal/?$', dest: '/legal/index.html' },
  { src: '^/legal/(privacy|terms|retention|cookies)/?$', dest: '/legal/$1.html' },
  { src: '^/([a-z0-9][a-z0-9-]{1,39})/?$', dest: '/bot.html' },
];

/** Headers for every response (no framing rules: companies may embed their bot page). */
export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000',
};

/** Applies REDIRECTS + ROUTES to a path like the Vercel router does: {redirect} | {path}. */
export function resolve(path) {
  for (const r of REDIRECTS) {
    const m = path.match(new RegExp(r.src));
    if (m) return { redirect: r.location.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? '') };
  }
  if (path === '/') return { path: '/index.html' };
  for (const r of ROUTES) {
    const m = path.match(new RegExp(r.src));
    if (m) return { path: r.dest.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? '') };
  }
  return { path };
}

/** The BRAND object of public/brand.js (the one place where the product name lives). */
export function readBrand(file = 'public/brand.js') {
  const sandbox = { window: {}, document: { readyState: 'loading', addEventListener() {} } };
  vm.runInNewContext(readFileSync(file, 'utf8'), sandbox);
  return sandbox.window.BRAND;
}

/** Public address of the site: PUBLIC_URL, else Vercel's production domain, else '' (relative links). */
export function siteUrl(env = process.env) {
  const u = env.PUBLIC_URL || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : '');
  return u.replace(/\/+$/, '');
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Fills %BRAND% and %SITE% in a page, so titles and meta tags are right without JavaScript (crawlers, link previews). */
export function renderHtml(html, { brand, site }) {
  return html.replace(/%BRAND%/g, esc(brand.name)).replace(/%SITE%/g, esc(site));
}

export function robotsTxt(site) {
  return [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /billing',
    'Disallow: /api/',
    'Disallow: /staff.html',
    'Disallow: /test.html',
    site ? `Sitemap: ${site}/sitemap.xml` : '',
    '',
  ].join('\n');
}

export function sitemapXml(site, date = new Date().toISOString().slice(0, 10)) {
  const urls = PUBLIC_PAGES.map((p) => `  <url><loc>${esc(site + (p === '/' ? '/' : p))}</loc><lastmod>${date}</lastmod></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}
