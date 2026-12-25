import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

let installed = false;

function extractBlock(sfcSource, regex) {
  const match = regex.exec(sfcSource);
  return match ? match[1] : null;
}

function extractRootTemplate(sfcSource) {
  const openMatch = /^<template[^>]*>/im.exec(sfcSource);
  if (!openMatch) return null;
  const start = openMatch.index + openMatch[0].length;
  const end = sfcSource.lastIndexOf('</template>');
  if (end < start) return null;
  return sfcSource.slice(start, end);
}

/**
 * 为 Node 原生测试注册 `.ts` 与 `.vue` SFC 模块加载钩子：
 * - 支持无后缀相对路径按 `.ts/.js/.vue` 解析；
 * - `.vue` 提取非 setup `<script>` 块并附加 `<template>` 文本至 default export，供静态无障碍/结构断言使用；
 * - 若测试在 globalThis.Vue 注入轻量替身，则将 `import ... from 'vue'` 桥接至该替身以保持单测生命周期可控。
 */
export function registerSfcTestHooks() {
  if (installed) return;
  installed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'vue' && globalThis.Vue) {
        return { url: 'campus-test:vue-stub', shortCircuit: true };
      }
      if (specifier.startsWith('@iui/protocol/')) {
        const rel = specifier.slice('@iui/protocol/'.length);
        const targetUrl = new URL(`../../genui-engine/protocol/${rel}`, import.meta.url);
        return { url: targetUrl.href, shortCircuit: true };
      }
      if (specifier.startsWith('@iui/runtime/')) {
        const rel = specifier.slice('@iui/runtime/'.length);
        const targetUrl = new URL(`../../genui-engine/runtime/${rel}`, import.meta.url);
        return { url: targetUrl.href, shortCircuit: true };
      }
      if (specifier.endsWith('.css')) {
        return { url: 'campus-test:empty-css', shortCircuit: true };
      }
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        for (const ext of ['.ts', '.js', '.vue']) {
          const candidateUrl = new URL(specifier + ext, context.parentURL);
          if (candidateUrl.protocol === 'file:' && existsSync(fileURLToPath(candidateUrl))) {
            return { url: candidateUrl.href, shortCircuit: true };
          }
        }
      }
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          err?.code === 'ERR_MODULE_NOT_FOUND' &&
          !specifier.startsWith('.') &&
          !specifier.startsWith('/') &&
          !specifier.startsWith('file:') &&
          !specifier.startsWith('node:')
        ) {
          return nextResolve(specifier, { ...context, parentURL: import.meta.url });
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url === 'campus-test:empty-css') {
        return { format: 'module', shortCircuit: true, source: 'export default {};' };
      }
      if (url === 'campus-test:vue-stub') {
        const exportsList = [
          'ref',
          'reactive',
          'readonly',
          'computed',
          'watch',
          'watchEffect',
          'provide',
          'inject',
          'nextTick',
          'onMounted',
          'onUnmounted',
          'onBeforeUnmount',
          'h',
          'createApp',
        ];
        const lines = exportsList.map(
          (name) => `export const ${name} = (...args) => globalThis.Vue.${name}(...args);`,
        );
        lines.push('export default globalThis.Vue;');
        return { format: 'module', shortCircuit: true, source: lines.join('\n') };
      }
      if (url.endsWith('.ts')) {
        const filePath = fileURLToPath(url);
        const raw = readFileSync(filePath, 'utf8');
        const transpiled = ts.transpileModule(raw, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
          fileName: filePath,
        });
        return { format: 'module', shortCircuit: true, source: transpiled.outputText };
      }
      if (url.endsWith('.vue')) {
        const filePath = fileURLToPath(url);
        const raw = readFileSync(filePath, 'utf8');
        const scriptSource =
          extractBlock(raw, /<script(?![^>]*\bsetup\b)[^>]*>([\s\S]*?)<\/script>/i) || '';
        const templateSource = extractRootTemplate(raw);
        let code = ts.transpileModule(scriptSource, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
          fileName: filePath + '.ts',
        }).outputText;
        if (!/\bexport\s+default\b/.test(code)) {
          code = `${code}\nexport default {};\n`;
        }
        if (templateSource !== null && /\bexport\s+default\s+\{/.test(code)) {
          code = code.replace(
            /\bexport\s+default\s+\{/,
            `export default {\n  template: ${JSON.stringify(templateSource.trim())},`,
          );
        }
        return { format: 'module', shortCircuit: true, source: code };
      }
      return nextLoad(url, context);
    },
  });
}
