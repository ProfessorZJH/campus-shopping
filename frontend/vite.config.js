import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { openuiStaticCssPlugin } from './scripts/openuiStaticCssPlugin.mjs';

export default defineConfig({
  plugins: [openuiStaticCssPlugin(), vue()],
  worker: {
    format: 'es',
  },
  // 仅转发真实 API；演示数据必须通过 ?demo=1 显式开启。
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:8091', changeOrigin: false },
      '/media': { target: 'http://127.0.0.1:8091', changeOrigin: false },
    },
  },
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = String(id || '').replace(/\\/g, '/');
          if (norm.includes('/node_modules/lucide-react/')) {
            return 'lucide-icons';
          }
          return undefined;
        },
      },
    },
  },
});
