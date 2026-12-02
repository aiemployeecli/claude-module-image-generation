// Bundles src/index.ts into the single ESM file core loads: dist/index.js (no runtime dependencies;
// zod comes from core via ctx.z, and is only imported as a type).
import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  legalComments: 'none',
  banner: { js: '// Built from src/ by `npm run build`. Do not edit by hand.' },
  logLevel: 'warning',
});
