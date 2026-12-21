import { build } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const entryDir = path.join(root, 'dist', '_entries');
fs.mkdirSync(entryDir, { recursive: true });

const targets = {
  routeA: '../src/engines/routeA/RouteARenderer.vue',
  routeB: '../src/engines/routeB/RouteBRenderer.vue',
  routeC: '../src/engines/routeC/RouteCRenderer.vue',
  routeD: '../src/engines/routeD/RouteDRenderer.vue',
  routeE: '../src/engines/routeE/RouteERenderer.vue',
};

const results = {};

for (const [name, relTarget] of Object.entries(targets)) {
  const entryPath = path.join(entryDir, `${name}.ts`);
  fs.writeFileSync(
    entryPath,
    `export { default } from '${path.resolve(root, 'src', relTarget.replace(/^\.\.\/src\//, '')).replace(/\\/g, '/')}';\n`
  );
  const outDir = path.join(root, 'dist', `bundle-${name}`);
  await build({
    configFile: false,
    root,
    logLevel: 'silent',
    plugins: [vue()],
    resolve: {
      alias: {
        '@campus': path.resolve(root, '../../frontend/src'),
        vue: path.resolve(root, 'node_modules/vue'),
      },
    },
    build: {
      outDir,
      emptyOutDir: true,
      minify: 'esbuild',
      lib: {
        entry: entryPath,
        formats: ['es'],
        fileName: () => `${name}.js`,
      },
      rollupOptions: {
        external: ['vue'],
      },
    },
  });

  const jsFiles = fs.readdirSync(outDir).filter((f) => f.endsWith('.js'));
  let rawBytes = 0;
  let gzipBytes = 0;
  for (const f of jsFiles) {
    const buf = fs.readFileSync(path.join(outDir, f));
    rawBytes += buf.length;
    gzipBytes += zlib.gzipSync(buf, { level: 9 }).length;
  }
  results[name] = {
    rawBytes,
    rawKb: Number((rawBytes / 1024).toFixed(2)),
    gzipBytes,
    gzipKb: Number((gzipBytes / 1024).toFixed(2)),
  };
}

const baselineRaw = results.routeA.rawBytes;
const baselineGzip = results.routeA.gzipBytes;
for (const [name, stat] of Object.entries(results)) {
  stat.deltaRawKbVsA = Number(((stat.rawBytes - baselineRaw) / 1024).toFixed(2));
  stat.deltaGzipKbVsA = Number(((stat.gzipBytes - baselineGzip) / 1024).toFixed(2));
}

console.log(JSON.stringify(results, null, 2));
