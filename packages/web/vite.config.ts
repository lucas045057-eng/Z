import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': { target: 'http://127.0.0.1:' + (process.env.PORT || 4310), timeout: 0, proxyTimeout: 0 },
    },
  },
  test: { environment: 'jsdom', setupFiles: ['./test/setup.ts'] },
});
