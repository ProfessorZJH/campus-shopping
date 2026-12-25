import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const rootDir = fileURLToPath(new URL('./', import.meta.url));

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@iui/protocol': resolve(rootDir, '../genui-engine/protocol'),
      '@iui/runtime': resolve(rootDir, '../genui-engine/runtime'),
    },
  },
  // 仅转发真实 API；演示数据必须通过 ?demo=1 显式开启。
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:8091', changeOrigin: false },
      '/media': { target: 'http://127.0.0.1:8091', changeOrigin: false }
    }
  },
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
})
