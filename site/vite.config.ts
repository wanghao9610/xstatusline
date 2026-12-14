import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootPkgPath = path.resolve(__dirname, '../package.json');
const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8')) as { version: string };

const shim = (file: string) => path.resolve(__dirname, 'src/shims', file);

export default defineConfig({
  base: process.env.VITE_BASE_PATH || '/',
  plugins: [react()],
  define: {
    __XSL_VERSION__: JSON.stringify(rootPkg.version),
  },
  resolve: {
    alias: {
      '@xsl': path.resolve(__dirname, '../src'),
      // Ensure external packages imported by ../src/ always resolve from site/node_modules
      // even when root node_modules is not installed (e.g. GitHub Pages CI).
      zod: path.resolve(__dirname, 'node_modules/zod'),
      'string-width': path.resolve(__dirname, 'node_modules/string-width'),
      'strip-ansi': path.resolve(__dirname, 'node_modules/strip-ansi'),
      // Node built-in browser shims
      'node:os': shim('os.ts'),
      os: shim('os.ts'),
      'node:path': shim('path.ts'),
      path: shim('path.ts'),
      'node:fs': shim('fs.ts'),
      fs: shim('fs.ts'),
      'node:child_process': shim('child_process.ts'),
      child_process: shim('child_process.ts'),
      'node:tty': shim('tty.ts'),
      tty: shim('tty.ts'),
      'node:crypto': shim('crypto.ts'),
      crypto: shim('crypto.ts'),
    },
    dedupe: ['react', 'react-dom'],
  },
  server: {
    fs: {
      allow: ['..'],
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
