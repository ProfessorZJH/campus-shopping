/**
 * Build-time static CSS extractor, fail-closed runtime `<style>` neutralizer,
 * and unused transitive bloat trimmer for `@openuidev/{intelligent-ui-library,react-components,react-lang}`.
 *
 * Why this exists:
 * `SessionSecurityConfig.java` enforces strict `style-src 'self'` (zero `'unsafe-inline'`).
 * OpenUI packages inject `<style>` tags via `goober`, `defaults.mjs`, `ThemeProvider.mjs`,
 * and `@openuidev/react-lang`'s `ensureLoadingStyle`, which browsers block under `style-src 'self'`.
 *
 * This plugin:
 * 1. Evaluates 100% of deterministic `goober` rules + light/dark `--openui-*` &
 *    `--openui-intelligent-*` CSS variables + `@keyframes openui-spin` at build/dev time and
 *    serves them via external Vite CSS (`virtual:openui-static.css`, origin `'self'`).
 * 2. Fail-closed neutralizes `document.head` `<style>` insertion across all 5 OpenUI targets
 *    and aborts production builds if any required target misses or drifts.
 * 3. Stubs unused `katex` (`mathRenderer.mjs`) and `PrismRenderer.mjs` (~2 MB transitive bloat)
 *    and replaces `lucideDynamicImports.mjs` (~1.08 MB all-icon map) with a curated static icon catalog.
 */
import {
  CJK_SANS,
  buildCampusDarkThemeTokens,
  buildCampusLightThemeTokens,
} from '../src/genui/openui/themeTokens.js';

const VIRTUAL_ID = 'virtual:openui-static.css';
const RESOLVED_VIRTUAL_ID = '\0virtual:openui-static.css';

const REQUIRED_CSP_TARGETS = [
  'react-components/defaults.mjs',
  'react-components/css.mjs',
  'react-components/ThemeProvider.mjs',
  'intelligent-ui-library/ThemeProvider.mjs',
  'react-lang/index.mjs',
  'react-components/lucideDynamicImports.mjs',
  'react-components/dynamicIconImports.mjs',
];

const lucideDynamicImportsModule = await import('lucide-react/dynamicIconImports.mjs');
const ALL_LUCIDE_ICON_NAMES_CSV = Object.keys(
  lucideDynamicImportsModule.default || lucideDynamicImportsModule,
).join(',');

/**
 * Curated static Lucide icon catalog (~96 icons):
 * - Includes ALL 43 `categoryFallbacks.mjs` icons plus `circle` and `circle-dot`
 *   (required by `dynamicIconImports.mjs` `unwrapModuleDefault` check `typeof candidate["circle"] !== "function"`).
 * - Includes high-frequency campus shopping & UI icons.
 */
const CURATED_LUCIDE_ICONS = [
  // All 43 categoryFallbacks.mjs icons + circle-dot
  'accessibility',
  'user',
  'cat',
  'arrow-right',
  'box',
  'building',
  'chart-line',
  'message-square',
  'wifi',
  'mouse-pointer',
  'palette',
  'code',
  'smartphone',
  'smile',
  'file',
  'dollar-sign',
  'cooking-pot',
  'gamepad',
  'house',
  'layout',
  'mail',
  'calculator',
  'heart-pulse',
  'music',
  'tree-pine',
  'map-pin',
  'bell',
  'users',
  'camera',
  'microscope',
  'sun',
  'shield',
  'circle',
  'shopping-cart',
  'share-2',
  'trophy',
  'leaf',
  'type',
  'clock',
  'wrench',
  'car',
  'plane',
  'cloud',
  'circle-dot',
  // Campus shopping & UI icons
  'shopping-bag',
  'coffee',
  'cup-soda',
  'utensils',
  'apple',
  'cookie',
  'milk',
  'sandwich',
  'sparkles',
  'flame',
  'zap',
  'star',
  'heart',
  'moon',
  'book-open',
  'headphones',
  'store',
  'tag',
  'tags',
  'wallet',
  'coins',
  'credit-card',
  'gift',
  'percent',
  'badge-check',
  'circle-check',
  'circle-alert',
  'circle-x',
  'triangle-alert',
  'info',
  'check',
  'plus',
  'minus',
  'x',
  'refresh-cw',
  'rotate-ccw',
  'search',
  'filter',
  'sliders-horizontal',
  'copy',
  'trash-2',
  'navigation',
  'compass',
  'route',
  'truck',
  'package',
  'arrow-up-right',
  'chevron-right',
  'chevron-down',
  'chevron-up',
  'chevron-left',
  'circle-help',
];

function buildCuratedLucideDynamicImportsCode() {
  const imports = CURATED_LUCIDE_ICONS.map(
    (name, idx) => `import Icon${idx} from "lucide-react/dist/esm/icons/${name}.js";`,
  );
  const entries = CURATED_LUCIDE_ICONS.map(
    (name, idx) => `  "${name}": () => Promise.resolve({ default: Icon${idx} }),`,
  );
  return [
    ...imports,
    'const lucideDynamicImports = {',
    ...entries,
    '};',
    'export default lucideDynamicImports;',
    '',
  ].join('\n');
}

const CURATED_LUCIDE_DYNAMIC_IMPORTS_CODE = buildCuratedLucideDynamicImportsCode();

const NOOP_MATH_RENDERER_CODE = `export default function rehypeNoopMath() {\n  return (tree) => tree;\n}\n`;

const PLAIN_MATH_BLOCK_CODE = `import { jsx } from 'react/jsx-runtime';\nexport function MathBlock({ tex, inline }) {\n  return inline ? jsx('code', { children: tex }) : jsx('div', { children: jsx('code', { children: tex }) });\n}\n`;

const PLAIN_CODE_RENDERER_CODE = `import { createElement } from 'react';\nexport default function PlainCodeRenderer({ children, className }) {\n  return createElement('pre', { className }, createElement('code', null, children));\n}\n`;

function camelToKebab(str) {
  return str
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/([A-Z])([A-Z])/g, '$1-$2')
    .replace(/([a-z])(\d)/g, '$1-$2')
    .toLowerCase();
}

function toCssVarLines(themeObj) {
  return Object.entries(themeObj)
    .filter(([, value]) => typeof value === 'string')
    .map(([key, value]) => `  --openui-${camelToKebab(key)}: ${value};`)
    .join('\n');
}

function assertPatternReplaced(id, code, replaced) {
  if (replaced === code) {
    throw new Error('[openuiStaticCssPlugin] Expected CSP target pattern not found in ' + id);
  }
  return replaced;
}

let cachedStaticCssPromise = null;

async function extractOpenUiStaticCss() {
  if (!cachedStaticCssPromise) {
    cachedStaticCssPromise = (async () => {
      const rc = await import('@openuidev/react-components');
      await import('@openuidev/intelligent-ui-library');

      const store = globalThis[Symbol.for('@openuidev/react-components/styles')];
      const gooberRules = store?.rules || '';

      const lightTokens = {
        ...rc.defaultLightTheme,
        ...buildCampusLightThemeTokens({
          black: rc.black,
          white: rc.white,
          swatch: rc.swatch,
          withAlpha: rc.withAlpha,
        }),
      };
      const darkTokens = {
        ...rc.defaultDarkTheme,
        ...buildCampusDarkThemeTokens({
          white: rc.white,
          swatch: rc.swatch,
          withAlpha: rc.withAlpha,
        }),
      };

      const lightSelectors = [
        '.iui-openui-scope',
        '[data-openui-intelligent-mode="light"]',
        '[class*="openui-theme-portal-"]',
      ].join(',\n');

      const darkSelectors = [
        '[data-color-mode="dark"] .iui-openui-scope',
        '[data-openui-intelligent-mode="dark"]',
        '[data-color-mode="dark"] [class*="openui-theme-portal-"]',
      ].join(',\n');

      return [
        '/* Static pre-compiled OpenUI styles & theme tokens (strict CSP style-src self) */',
        '@keyframes openui-spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }',
        `${lightSelectors} {\n  color-scheme: light;\n  color: var(--openui-text-neutral-primary);\n  font-family: ${CJK_SANS};\n${toCssVarLines(lightTokens)}\n}`,
        `${darkSelectors} {\n  color-scheme: dark;\n  color: var(--openui-text-neutral-primary);\n  font-family: ${CJK_SANS};\n${toCssVarLines(darkTokens)}\n}`,
        gooberRules,
      ].join('\n\n');
    })();
  }
  return cachedStaticCssPromise;
}

export function openuiStaticCssPlugin() {
  let isBuild = false;
  let openUiHostSeen = false;
  const cspHits = Object.fromEntries(REQUIRED_CSP_TARGETS.map((key) => [key, 0]));

  return {
    name: 'campus-openui-static-css',
    enforce: 'pre',
    configResolved(config) {
      isBuild = config?.command === 'build';
    },
    buildStart() {
      openUiHostSeen = false;
      for (const key of REQUIRED_CSP_TARGETS) {
        cspHits[key] = 0;
      }
    },
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_VIRTUAL_ID;
      return null;
    },
    async load(id) {
      if (id === RESOLVED_VIRTUAL_ID) {
        return await extractOpenUiStaticCss();
      }
      return null;
    },
    transform(code, rawId) {
      const id = String(rawId || '')
        .split('?')[0]
        .replace(/\\/g, '/');

      if (id.endsWith('/OpenUiHost.vue') || id.endsWith('/reactIsland.ts')) {
        openUiHostSeen = true;
      }

      if (id.endsWith('@openuidev/react-components/dist/styles/defaults.mjs')) {
        if (!/(?:document\.head\.prepend\(|createStyleTag\()/.test(code)) {
          throw new Error('[openuiStaticCssPlugin] Expected CSP target pattern not found in ' + id);
        }
        cspHits['react-components/defaults.mjs'] += 1;
        return { code: 'export {};\n', map: null };
      }

      if (id.endsWith('@openuidev/react-components/dist/styles/css.mjs')) {
        const replaced = assertPatternReplaced(
          id,
          code,
          code.replace(
            'const inBrowser = () => typeof window === "object";',
            'const inBrowser = () => false;',
          ),
        );
        cspHits['react-components/css.mjs'] += 1;
        return { code: replaced, map: null };
      }

      if (
        id.endsWith('@openuidev/react-components/dist/components/ThemeProvider/ThemeProvider.mjs')
      ) {
        const replaced = assertPatternReplaced(
          id,
          code,
          code.replace(/document\.head\.appendChild\(style\);/g, 'void style;'),
        );
        cspHits['react-components/ThemeProvider.mjs'] += 1;
        return { code: replaced, map: null };
      }

      if (
        id.endsWith(
          '@openuidev/intelligent-ui-library/dist/components/ThemeProvider/ThemeProvider.mjs',
        )
      ) {
        const replaced = assertPatternReplaced(
          id,
          code,
          code.replace(/document\.head\.appendChild\(style\);/g, 'void style;'),
        );
        cspHits['intelligent-ui-library/ThemeProvider.mjs'] += 1;
        return { code: replaced, map: null };
      }

      if (id.endsWith('@openuidev/react-lang/dist/index.mjs')) {
        const replaced = assertPatternReplaced(
          id,
          code,
          code.replace(/document\.head\.appendChild\(style\);/g, 'void style;'),
        );
        cspHits['react-lang/index.mjs'] += 1;
        return { code: replaced, map: null };
      }

      if (
        id.endsWith(
          '@openuidev/react-components/dist/components/TextContentWrapper/mathRenderer.mjs',
        )
      ) {
        return { code: NOOP_MATH_RENDERER_CODE, map: null };
      }

      if (id.endsWith('@openuidev/intelligent-ui-library/dist/components/Math/Math.mjs')) {
        return { code: PLAIN_MATH_BLOCK_CODE, map: null };
      }

      if (id.endsWith('@openuidev/react-components/dist/components/CodeBlock/CodeBlock.mjs')) {
        const replaced = code.replace(
          'const SyntaxHighlighter = lazy(() => import("./PrismRenderer.mjs"));',
          'const SyntaxHighlighter = ({ children, className }) => jsx("pre", { className, children: jsx("code", { children }) });',
        );
        return { code: replaced, map: null };
      }

      if (id.endsWith('@openuidev/react-components/dist/components/CodeBlock/PrismRenderer.mjs')) {
        return { code: PLAIN_CODE_RENDERER_CODE, map: null };
      }

      if (
        id.endsWith(
          '@openuidev/react-components/dist/components/_shared/icons/lucide/lucideDynamicImports.mjs',
        )
      ) {
        if (!code.includes('lucide-react/dynamicIconImports.mjs')) {
          throw new Error(
            '[openuiStaticCssPlugin] Expected lucide dynamic import pattern not found in ' + id,
          );
        }
        cspHits['react-components/lucideDynamicImports.mjs'] += 1;
        return { code: CURATED_LUCIDE_DYNAMIC_IMPORTS_CODE, map: null };
      }

      if (
        id.endsWith(
          '@openuidev/react-components/dist/components/_shared/icons/dynamicIconImports.mjs',
        )
      ) {
        const targetPattern =
          'const isLucideIconName = (name) => Object.hasOwn(exactDynamicIconImports, name);';
        const replacement = [
          `const ALL_LUCIDE_NAMES = new Set(${JSON.stringify(ALL_LUCIDE_ICON_NAMES_CSV)}.split(","));`,
          'const isLucideIconName = (name) => ALL_LUCIDE_NAMES.has(name) || Object.hasOwn(exactDynamicIconImports, name);',
        ].join('\n');
        const replaced = assertPatternReplaced(id, code, code.replace(targetPattern, replacement));
        cspHits['react-components/dynamicIconImports.mjs'] += 1;
        return { code: replaced, map: null };
      }

      return null;
    },
    buildEnd(err) {
      if (err) return;
      if (isBuild && openUiHostSeen) {
        const missed = REQUIRED_CSP_TARGETS.filter((key) => cspHits[key] === 0);
        if (missed.length > 0) {
          throw new Error(
            '[openuiStaticCssPlugin] Fatal CSP neutralization check failed: 0 hits for ' +
              missed.join(', '),
          );
        }
      }
    },
  };
}
