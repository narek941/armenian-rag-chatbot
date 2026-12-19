/**
 * Runs the Vercel version of the product on your computer: the same pages (public/) and the same
 * serverless functions (src/vercel/*.ts) on one port, with the routes of scripts/build-vercel.mjs.
 * Use it with a local model (LLM_PROVIDER=ollama) and the local WhatsApp mock:
 *
 *   SUPABASE_URL=... SUPABASE_PUBLISHABLE_KEY=... WHATSAPP_SECRET=... LLM_PROVIDER=ollama npm run dev:web
 *   # then open http://localhost:3000 (landing), /admin, /<slug>
 *
 * The WhatsApp mock (ama4devs) delivers webhooks to http://localhost:3000/api/whatsapp
 * (from Docker: http://host.docker.internal:3000/api/whatsapp).
 */
import 'dotenv/config';
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
// @ts-ignore: plain ESM helper shared with the Vercel build
import { readBrand, renderHtml, resolve, robotsTxt, siteUrl } from './site.mjs';

// Local only: the WhatsApp mock (http://localhost:3010, unsigned webhooks) is allowed here. Never set these on Vercel.
process.env.WHATSAPP_ALLOW_CUSTOM_GRAPH ??= '1';
process.env.WHATSAPP_ALLOW_UNSIGNED ??= '1';

const PORT = Number(process.env.WEB_PORT ?? 3000);
const ROOT = join(process.cwd(), 'public');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
const FUNCTIONS = ['chat', 'admin', 'telegram', 'billing', 'whatsapp', 'tgbot', 'health'] as const;
type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>;
const handlers = new Map<string, Promise<Handler>>();
// Bundled with esbuild exactly like the Vercel build (CSV data inlined), into .dev-web/.
const load = (name: string) => {
  if (!handlers.has(name)) {
    const outfile = join(process.cwd(), '.dev-web', `${name}.mjs`);
    handlers.set(
      name,
      build({
        entryPoints: [`src/vercel/${name}.ts`], bundle: true, platform: 'node', target: 'node22', format: 'esm', outfile,
        loader: { '.csv': 'text' }, packages: 'external', logLevel: 'error',
      }).then(() => import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)).then((m) => m.default as Handler),
    );
  }
  return handlers.get(name)!;
};


async function serveStatic(path: string, res: http.ServerResponse, status = 200): Promise<boolean> {
  if (path === '/robots.txt') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(robotsTxt(siteUrl()));
    return true;
  }
  if (path === '/config.js') {
    const pub = { supabaseUrl: process.env.SUPABASE_URL ?? '', supabaseKey: process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_ANON_KEY ?? '' };
    res.writeHead(200, { 'content-type': TYPES['.js'] });
    res.end(`window.APP_CONFIG = ${JSON.stringify(pub)};\n`);
    return true;
  }
  const file = normalize(join(ROOT, decodeURIComponent(path)));
  if (!file.startsWith(ROOT)) return false;
  try {
    if (!(await stat(file)).isFile()) return false;
  } catch {
    return false;
  }
  res.writeHead(status, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  const data = await readFile(file);
  // Same %BRAND% / %SITE% filling as the Vercel build.
  res.end(extname(file) === '.html' ? renderHtml(data.toString('utf8'), { brand: readBrand(), site: siteUrl() }) : data);
  return true;
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      const fn = url.pathname.match(/^\/api\/([a-z]+)\/?$/)?.[1];
      if (fn && (FUNCTIONS as readonly string[]).includes(fn)) {
        req.headers['x-forwarded-host'] ??= req.headers.host;
        await (await load(fn))(req, res);
        return;
      }
      if (await serveStatic(url.pathname, res)) return;
      // Same redirects and rewrites as the Vercel build (scripts/site.mjs).
      const r = resolve(url.pathname);
      if (r.redirect) {
        res.writeHead(308, { location: r.redirect });
        res.end();
        return;
      }
      if (await serveStatic(r.path, res)) return;
      if (!url.pathname.startsWith('/api/') && (await serveStatic('/404.html', res, 404))) return;
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
  })
  .listen(PORT, () => console.log(`http://localhost:${PORT}  (landing /, admin /admin, bot /<slug>, WhatsApp webhook /api/whatsapp)`));
