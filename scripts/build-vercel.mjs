// Builds the public demo in Vercel's Build Output API format (.vercel/output):
//   static/            <- public/ (demo site, widget.js, test chat)
//   functions/api/chat.func  <- src/vercel/chat.ts bundled with esbuild (CSV data inlined)
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

const out = '.vercel/output';
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/functions/api/chat.func`, { recursive: true });
cpSync('public', `${out}/static`, { recursive: true });

await build({
  entryPoints: ['src/vercel/chat.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: `${out}/functions/api/chat.func/index.mjs`,
  loader: { '.csv': 'text' },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
writeFileSync(
  `${out}/functions/api/chat.func/.vc-config.json`,
  JSON.stringify({ runtime: 'nodejs22.x', handler: 'index.mjs', launcherType: 'Nodejs', maxDuration: 60 }, null, 2),
);
writeFileSync(`${out}/config.json`, JSON.stringify({ version: 3, routes: [{ handle: 'filesystem' }] }, null, 2));
console.log('built .vercel/output');
