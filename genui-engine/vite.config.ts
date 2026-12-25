import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('quickjs') || id.includes('@jitl/')) return 'sandbox-wasm';
          if (id.includes('node_modules/vue')) return 'vue-vendor';
          return undefined;
        },
      },
    },
  },
  worker: {
    format: 'es',
  },
  server: {
    host: '127.0.0.1',
    port: 5190,
    proxy: {
      '/api': 'http://127.0.0.1:4192',
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4190,
  },
});
