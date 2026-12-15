import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [vue()],
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    chunkSizeWarningLimit: 800,
  },
  server: {
    // 本地开发时，把 /api 转给本机的后端
    proxy: { '/api': 'http://127.0.0.1:3000' },
  },
});
