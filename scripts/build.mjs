import { build } from 'esbuild';
const base = { bundle: true, target: 'es2022', legalComments: 'eof', logLevel: 'info' };
await Promise.all([
  build({
    ...base,
    entryPoints: ['src/extension.ts'],
    platform: 'node',
    external: ['vscode'],
    outfile: 'dist/extension.js',
  }),
  build({
    ...base,
    entryPoints: ['src/view.ts'],
    platform: 'browser',
    minify: true,
    outfile: 'dist/view.js',
  }),
]);
