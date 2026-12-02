import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

export default defineConfig({
  base: './',
  plugins: [preact()],
  build: { target: 'es2022', outDir: 'dist', assetsInlineLimit: 0, chunkSizeWarningLimit: 900 },
  server: { port: 5193, proxy: { '/ws': { target: 'ws://127.0.0.1:8470', ws: true }, '/api': 'http://127.0.0.1:8470' } },
});
