import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALLOWED_COMPONENTS } from '../protocol/index.ts';

const rendererRoot = path.resolve(import.meta.dirname, '../reference/renderer');
const css = fs.readFileSync(path.join(rendererRoot, 'styles.css'), 'utf-8');

describe('Zero-Prop Strong Defaults Design System Contract', () => {
  it('defines matching CSS rules for IuiText weight/size classes and IuiAsyncResource', () => {
    const requiredSelectors = [
      '.iui-text--w-bold',
      '.iui-text--w-semibold',
      '.iui-text--w-medium',
      '.iui-text--s-sm',
      '.iui-text--s-md',
      '.iui-text--s-lg',
      '.iui-async',
      '.iui-async--ready',
      '.iui-async__badge',
      '.iui-async__skeleton',
      '.iui-stack--card .iui-metric',
      '.iui-stack--card .iui-table-card',
      '.iui-stack--card .iui-chart-card',
      '.iui-stack--card .iui-barchart',
    ];
    for (const sel of requiredSelectors) {
      expect(css, `Missing CSS rule for ${sel}`).toContain(sel);
    }
  });

  it('ships strong zero-prop card padding, responsive mobile defaults, and zero dashed borders', () => {
    // Extract .iui-stack--card { ... } block
    const cardBlock = /\.iui-stack--card\s*\{([^}]*)\}/.exec(css);
    expect(cardBlock).toBeTruthy();
    expect(cardBlock![1]).toMatch(/padding\s*:\s*20px\s+22px/);

    // No border-style: dashed in component CSS rules (strip comments first)
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssNoComments).not.toMatch(/border[^;]*\bdashed\b/i);

    // Every catalog component has a dedicated Vue primitive file
    for (const comp of ALLOWED_COMPONENTS) {
      const file = path.join(rendererRoot, 'primitives', `Iui${comp}.vue`);
      expect(fs.existsSync(file), `Missing primitive component ${file}`).toBe(true);
    }
  });
});
