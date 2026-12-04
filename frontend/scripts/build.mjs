import { build } from 'vite';
import vue from '@vitejs/plugin-vue';
import { transform as esbuildTransform } from 'esbuild';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { files, normalizeGeneratedText, sourceFingerprint } from './build-files.mjs';
import { precompileTemplates } from './template-plugin.mjs';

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
  plugins: [vue(), precompileTemplates()],
  // 库模式不会自动替换 Vue 运行时的环境判断；显式固定为生产构建。
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir: out,
    emptyOutDir: true,
    minify: 'esbuild',
    lib: {
      entry: resolve(root, 'src/main.js'),
      name: 'CampusUI',
      formats: ['iife'],
      fileName: () => 'ui.bundle.js',
    },
  },
});
// 快照兼容离线浏览器验收；Spring 构建直接读取 out，源码仅在 frontend/src 编辑。
await cp(resolve(root, 'src'), resolve(out, 'src'), { recursive: true });
// 压缩交付态每个样式模块（保留 app.css 模块清单以兼容单运行时契约检查，并配合 preload 并行拉取消除串行瀑布）。
const stylesRoot = resolve(out, 'src/styles');
for (const entry of await readdir(stylesRoot)) {
  if (!entry.endsWith('.css') || entry === 'app.css') continue;
  const target = resolve(stylesRoot, entry);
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
