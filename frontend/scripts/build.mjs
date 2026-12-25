import { build } from 'vite';
import vue from '@vitejs/plugin-vue';
import { transform as esbuildTransform } from 'esbuild';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { files, normalizeGeneratedText, sourceFingerprint } from './build-files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const option = process.argv.find((arg) => arg.startsWith('--out='));
const out = resolve(option ? option.slice(6) : resolve(root, 'dist'));
const project = resolve(root, '..');
const within = (base, path) => {
  const rel = relative(base, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};
const managed = [
  resolve(root, 'dist'),
  resolve(project, 'campus-shopping-app/target/generated-ui'),
];
const isManaged = managed.some((directory) => relative(directory, out) === '');
if (within(out, project) || (within(project, out) && !isManaged)) {
  throw new Error('UI output must be a generated directory, outside project sources');
}
const existing = await readdir(out).catch((error) => {
  if (error.code === 'ENOENT') return [];
  throw error;
});
if (!isManaged && existing.length && !existing.includes('ui-build.json')) {
  throw new Error('Refusing to empty an unmanaged non-empty output directory');
}
await build({
  configFile: false,
  root,
  plugins: [vue()],
  resolve: {
    alias: [
      { find: '@iui/protocol', replacement: resolve(project, 'genui-engine/protocol') },
      { find: '@iui/runtime', replacement: resolve(project, 'genui-engine/runtime') },
      {
        find: /^quickjs-emscripten-core$/,
        replacement: resolve(root, 'node_modules/quickjs-emscripten-core/dist/index.mjs'),
      },
      {
        find: /^@jitl\/quickjs-ng-wasmfile-release-sync$/,
        replacement: resolve(
          root,
          'node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/index.mjs',
        ),
      },
    ],
  },
  // 原生 ES Module 按路由拆包：首屏消费端只拉取 ui.bundle.js，后台/导购/详情按需加载独立 chunk。
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  worker: {
    format: 'es',
  },
  build: {
    outDir: out,
    emptyOutDir: true,
    minify: 'esbuild',
    rollupOptions: {
      input: resolve(root, 'src/main.js'),
      output: {
        format: 'es',
        entryFileNames: 'ui.bundle.js',
        chunkFileNames: 'chunks/[name].js',
      },
    },
  },
});
// 仅拷贝并压缩样式模块，严禁把原始 .vue/.ts/.js 源码拷贝进构建产物或公网静态目录。
await mkdir(resolve(out, 'src/styles'), { recursive: true });
await cp(resolve(root, 'src/styles'), resolve(out, 'src/styles'), { recursive: true });
// 压缩交付态每个样式模块（保留 app.css 模块清单以兼容单运行时契约检查，并配合 preload 并行拉取消除串行瀑布）。
const stylesRoot = resolve(out, 'src/styles');
const mainManifestCss = resolve(stylesRoot, 'app.css');
for (const target of await files(stylesRoot)) {
  if (!target.endsWith('.css') || target === mainManifestCss) continue;
  const rawCss = await readFile(target, 'utf8');
  const minifiedCss = await esbuildTransform(rawCss, { loader: 'css', minify: true });
  await writeFile(target, minifiedCss.code, 'utf8');
}
await writeFile(resolve(out, 'index.html'), await readFile(resolve(root, 'offline.html')));
await normalizeGeneratedText(out);
const inputs = [
  resolve(root, 'package.json'),
  resolve(root, 'package-lock.json'),
  resolve(root, 'offline.html'),
  ...(await files(resolve(root, 'src'))),
  ...(await files(resolve(root, 'scripts'))),
  ...(await files(resolve(root, 'public'))),
  ...(await files(resolve(project, 'genui-engine/protocol'))),
  ...(await files(resolve(project, 'genui-engine/runtime'))),
];
const sourceSha256 = await sourceFingerprint(root, inputs);
await mkdir(out, { recursive: true });
await writeFile(
  resolve(out, 'ui-build.json'),
  JSON.stringify(
    {
      schemaVersion: 1,
      sourceSha256,
      nodeMajor: Number(process.versions.node.split('.')[0]),
    },
    null,
    2,
  ) + '\n',
);
