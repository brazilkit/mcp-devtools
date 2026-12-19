import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The panel serves the built assets from dist/web (see src/panel/static.ts).
// `npm run dev:ui` runs this config with a dev server that proxies /api to a
// running panel on the default port.
export default defineConfig({
  root: 'web',
  publicDir: false,
  plugins: [react()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 9224,
    strictPort: false,
    // The UI imports shared helpers from src/ (outside the web/ root).
    fs: { allow: ['..'] },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:9223',
        changeOrigin: false,
      },
    },
  },
});
