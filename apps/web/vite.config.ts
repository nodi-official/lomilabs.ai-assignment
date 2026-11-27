import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const API_TARGET = process.env.API_URL ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    // Consume the shared contracts as TypeScript source (the package's dist is CommonJS for Node).
    alias: {
      '@lomi/contracts': fileURLToPath(
        new URL('../../packages/contracts/src/index.ts', import.meta.url),
      ),
    },
  },
  server: {
    port: 5173,
    proxy: { '/api': { target: API_TARGET, rewrite: (p) => p.replace(/^\/api/, '') } },
  },
  test: { environment: 'node' },
});
