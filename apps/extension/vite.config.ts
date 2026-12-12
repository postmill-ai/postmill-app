import { resolve } from 'path';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import { baseManifest } from './vite.config.base';

// The published ZIP must use the env-derived manifest (backend + provider host
// permissions), not the static checked-in manifest.json. This keeps the plain
// background-only build while emitting the same manifest the dev CRX build uses.
function emitManifest(): Plugin {
  return {
    name: 'postmill-extension-manifest',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'manifest.json',
        source: `${JSON.stringify(baseManifest, null, 2)}\n`,
      });
    },
  };
}

export default defineConfig({
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    lib: {
      entry: resolve(__dirname, 'src/background.ts'),
      formats: ['es'],
      fileName: () => 'background.js',
    },
    rollupOptions: {
      output: {
        entryFileNames: 'background.js',
      },
    },
    target: 'esnext',
    minify: false,
    sourcemap: process.env.NODE_ENV === 'development',
  },
  plugins: [emitManifest()],
  publicDir: resolve(__dirname, 'public'),
});
