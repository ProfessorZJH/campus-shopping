import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';

const javaTarget = process.env.EVAL_JAVA_BASE_URL || 'http://127.0.0.1:8091';

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@campus': path.resolve(__dirname, '../../frontend/src'),
      // Ensure single Vue 3.5.45 instance when importing ../../frontend/src/components/genui/*
      vue: path.resolve(__dirname, 'node_modules/vue'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 4175,
    fs: {
      allow: [path.resolve(__dirname, '../..')],
    },
    proxy: {
      '/api': { target: javaTarget, changeOrigin: false },
      '/media': { target: javaTarget, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
