import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const rootDir = fileURLToPath(new URL('./', import.meta.url));

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: [
      { find: '@iui/protocol', replacement: resolve(rootDir, '../genui-engine/protocol') },
      { find: '@iui/runtime', replacement: resolve(rootDir, '../genui-engine/runtime') },
      {
        find: /^quickjs-emscripten-core$/,
        replacement: resolve(rootDir, 'node_modules/quickjs-emscripten-core/dist/index.mjs'),
      },
      {
        find: /^@jitl\/quickjs-ng-wasmfile-release-sync$/,
        replacement: resolve(
          rootDir,
          'node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/index.mjs',
        ),
      },
    ],
  },
  worker: {
    format: 'es',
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
