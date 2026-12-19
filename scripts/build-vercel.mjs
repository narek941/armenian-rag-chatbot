// Builds the Vercel deployment in the Build Output API format (.vercel/output):
//   static/                    <- public/ (demo site, admin, company bot page, widget.js) + config.js
//   functions/api/<name>.func  <- src/vercel/<name>.ts bundled with esbuild (CSV data inlined)
// Cron: /api/billing-cron (-> /api/billing?cron=1) daily (billing lifecycle).
// Routes: / landing, /start signup wizard, /demo demo site, /billing/<slug> plan & payment,
// /admin, /admin/<slug> -> admin.html; /<slug> -> bot.html (the company's bot page).
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

const out = '.vercel/output';
rmSync(out, { recursive: true, force: true });
cpSync('public', `${out}/static`, { recursive: true });

// Public Supabase settings for the browser (URL + publishable key are meant to be public).
const pub = {
  supabaseUrl: process.env.SUPABASE_URL ?? '',
  supabaseKey: process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_ANON_KEY ?? '',
};
writeFileSync(`${out}/static/config.js`, `window.APP_CONFIG = ${JSON.stringify(pub)};\n`);

for (const name of ['chat', 'admin', 'telegram', 'billing', 'whatsapp', 'tgbot']) {
  const dir = `${out}/functions/api/${name}.func`;
  mkdirSync(dir, { recursive: true });
  await build({
    entryPoints: [`src/vercel/${name}.ts`],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outfile: `${dir}/index.mjs`,
    loader: { '.csv': 'text' },
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
  writeFileSync(
    `${dir}/.vc-config.json`,
    // The admin function runs the teacher model (a long generation): 300 s (Vercel maximum with Fluid compute;
    // set ADMIN_MAX_DURATION=60 if the project has Fluid compute off).
    JSON.stringify({ runtime: 'nodejs22.x', handler: 'index.mjs', launcherType: 'Nodejs', maxDuration: name === 'admin' ? Number(process.env.ADMIN_MAX_DURATION ?? 300) : 60 }, null, 2),
  );
}

writeFileSync(
  `${out}/config.json`,
  JSON.stringify(
    {
      version: 3,
      routes: [
        // Security headers on every response; pages with a login or payment cannot be framed (clickjacking).
        {
          src: '^/(.*)$',
          headers: {
            'Strict-Transport-Security': 'max-age=31536000',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'strict-origin-when-cross-origin',
            'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
          },
          continue: true,
        },
        {
          src: '^/(admin|billing|start)(?:/.*)?$|^/(admin|billing|start)\\.html$',
          headers: { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" },
          continue: true,
        },
        { handle: 'filesystem' },
        { src: '^/admin(?:/[a-z0-9-]*)?/?$', dest: '/admin.html' },
        { src: '^/(start|demo)/?$', dest: '/$1.html' },
        { src: '^/billing(?:/[a-z0-9-]*)?/?$', dest: '/billing.html' },
        { src: '^/api/billing-cron/?$', dest: '/api/billing?cron=1' },
        { src: '^/([a-z0-9][a-z0-9-]{1,39})/?$', dest: '/bot.html' },
      ],
      // Daily billing run at 06:00 UTC (10:00 Yerevan): trial end, grace, suspension, auto-renew,
      // renewal invoices, reminders. Vercel calls it with Authorization: Bearer $CRON_SECRET.
      crons: [{ path: '/api/billing-cron', schedule: '0 6 * * *' }],
    },
    null,
    2,
  ),
);
console.log('built .vercel/output', pub.supabaseUrl ? '(Supabase configured)' : '(no SUPABASE_URL: company pages disabled)');
