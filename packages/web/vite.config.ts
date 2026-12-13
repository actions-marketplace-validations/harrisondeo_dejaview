import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the API runs separately (dejaview server `dev`, port 3000).
const api = process.env.DEJAVIEW_API_URL ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': api, '/auth': api, '/storybook/': api, '/storybooks/': api },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
