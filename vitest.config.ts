import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// The serverless functions import data/*.csv as text (esbuild loader in scripts/build-vercel.mjs); do the same in tests.
export default defineConfig({
  plugins: [
    {
      name: 'csv-as-text',
      enforce: 'pre',
      load(id) {
        if (id.endsWith('.csv')) return `export default ${JSON.stringify(readFileSync(id, 'utf8'))};`;
      },
    },
  ],
});
