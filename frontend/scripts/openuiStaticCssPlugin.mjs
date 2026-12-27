/**
 * Build-time static CSS extractor & runtime `<style>` neutralizer for
 * `@openuidev/intelligent-ui-library` + `@openuidev/react-components`.
 *
 * Why this exists:
 * `SessionSecurityConfig.java` enforces strict `style-src 'self'` (zero `'unsafe-inline'`).
 * Both OpenUI packages use `goober` deterministic class hashes (`goXXXX`) and `ThemeProvider`
 * runtime `<style>` injection into `document.head`, which browsers block under `style-src 'self'`.
 *
 * This plugin:
 * 1. Evaluates 100% of deterministic `goober` rules + light/dark `--openui-*` &
 *    `--openui-intelligent-*` CSS variables in Node at build/dev time and serves them via
 *    external Vite CSS (`virtual:openui-static.css`, origin `'self'`).
 * 2. Neutralizes `document.head` `<style>` tag insertion in OpenUI's `defaults.mjs`, `css.mjs`,
 *    and `ThemeProvider.mjs` while keeping React `ThemeContext` 100% functional.
 */
import {
  CJK_SANS,
  buildCampusDarkThemeTokens,
  buildCampusLightThemeTokens,
} from '../src/genui/openui/themeTokens.js';

const VIRTUAL_ID = 'virtual:openui-static.css';
const RESOLVED_VIRTUAL_ID = '\0virtual:openui-static.css';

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
        `${lightSelectors} {\n  color-scheme: light;\n  color: var(--openui-text-neutral-primary);\n  font-family: ${CJK_SANS};\n${toCssVarLines(lightTokens)}\n}`,
        `${darkSelectors} {\n  color-scheme: dark;\n  color: var(--openui-text-neutral-primary);\n  font-family: ${CJK_SANS};\n${toCssVarLines(darkTokens)}\n}`,
        gooberRules,
      ].join('\n\n');
    })();
  }
  return cachedStaticCssPromise;
}

export function openuiStaticCssPlugin() {
  return {
    name: 'campus-openui-static-css',
    enforce: 'pre',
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
      const id = rawId.split('?')[0].replace(/\\/g, '/');
      if (id.endsWith('@openuidev/react-components/dist/styles/defaults.mjs')) {
        return { code: 'export {};\n', map: null };
      }
      if (id.endsWith('@openuidev/react-components/dist/styles/css.mjs')) {
        return {
          code: code.replace(
            'const inBrowser = () => typeof window === "object";',
            'const inBrowser = () => false;',
          ),
          map: null,
        };
      }
      if (
        id.endsWith(
          '@openuidev/react-components/dist/components/ThemeProvider/ThemeProvider.mjs',
        ) ||
        id.endsWith(
          '@openuidev/intelligent-ui-library/dist/components/ThemeProvider/ThemeProvider.mjs',
        )
      ) {
        return {
          code: code.replace(/document\.head\.appendChild\(style\);/g, 'void style;'),
          map: null,
        };
      }
      return null;
    },
  };
}
