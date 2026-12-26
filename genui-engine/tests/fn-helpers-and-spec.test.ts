import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_COMPONENTS,
  ALLOWED_FN_HELPER_NAMES,
  ALLOWED_FN_HELPERS,
  buildProtocolSpec,
  createStateIdentity,
} from '../protocol/index.ts';
import { ReferenceCompilerSession } from '../reference/compiler/index.ts';
import { staticVerifyCompiledProgram } from '../compiler/staticVerify.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ENGINE_ROOT = resolve(__dirname, '..');
const REPO_ROOT = resolve(ENGINE_ROOT, '..');

describe('Protocol SSOT (catalog.ts -> spec.json) & package.json hygiene', () => {
  it('keeps genui-engine/protocol/spec.json and ai-service/app/iui_protocol_spec.json byte-identical to catalog.ts', () => {
    const expected = `${JSON.stringify(buildProtocolSpec(), null, 2)}\n`;
    const engineSpecPath = resolve(ENGINE_ROOT, 'protocol/spec.json');
    const pythonSpecPath = resolve(REPO_ROOT, 'ai-service/app/iui_protocol_spec.json');

    expect(existsSync(engineSpecPath)).toBe(true);
    expect(existsSync(pythonSpecPath)).toBe(true);
    expect(readFileSync(engineSpecPath, 'utf8')).toBe(expected);
    expect(readFileSync(pythonSpecPath, 'utf8')).toBe(expected);

    const parsed = JSON.parse(expected);
    expect(parsed.components).toHaveLength(ALLOWED_COMPONENTS.length);
    expect(parsed.fnHelpers).toHaveLength(ALLOWED_FN_HELPERS.length);
    expect(parsed.fnHelpers.map((h: { name: string }) => h.name)).toEqual(ALLOWED_FN_HELPER_NAMES);
  });

  it('contains zero dead script paths (benchmarks/, e2e/, missing scripts/) in genui-engine/package.json', () => {
    const pkg = JSON.parse(readFileSync(resolve(ENGINE_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const scripts = Object.entries(pkg.scripts);
    expect(scripts.length).toBeGreaterThan(0);

    for (const [name, cmd] of scripts) {
      expect(cmd, `script "${name}" should not reference removed directories`).not.toMatch(
        /\b(?:benchmarks|e2e)\//,
      );
      const scriptFileMatch = cmd.match(/\b((?:scripts|server|tests)\/[^\s'"]+\.(?:ts|mjs|js|py))/);
      if (scriptFileMatch) {
        const target = resolve(ENGINE_ROOT, scriptFileMatch[1]);
        expect(existsSync(target), `script "${name}" references missing file ${scriptFileMatch[1]}`).toBe(true);
      }
    }
  });
});

describe('Curated pure helpers Fn.* (QuickJS runtime + static AST verify)', () => {
  it('executes all 8 curated Fn.* helpers safely on edge cases and frozen __CATALOG__.items', async () => {
    const identity = createStateIdentity({
      conversationId: 'conv-fn',
      messageId: 'msg-fn',
      instanceId: 'inst-fn',
    });
    const compiler = new ReferenceCompilerSession(identity);
    const source = [
      ':::js',
      'const c1 = Fn.clamp(150, 0, 100);',
      'const c2 = Fn.clamp(NaN, 5, 10);',
      'const c3 = Fn.clamp(50, 100, 0);',
      'const pOver = Fn.percent(2270, 1000);',
      'const pZero = Fn.percent(100, 0);',
      'const rFloat = Fn.round(0.1 + 0.2, 2);',
      'const yNeg = Fn.formatYuan(-350);',
      'const yPos = Fn.formatYuan(500, { signed: true });',
      'const yZero = Fn.formatYuan(0);',
      'const total = Fn.sum(__CATALOG__.items, "priceCent");',
      'const st = Fn.stats(__CATALOG__.items, "priceCent");',
      'const stEmpty = Fn.stats([]);',
      'const grouped = Fn.groupBy([{ k: "无糖", v: 1 }, { k: "__proto__", v: 2 }, { k: "无糖", v: 3 }], "k");',
      'const sorted = Fn.sortBy(__CATALOG__.items, "priceCent", "desc");',
      'const frozen = Object.isFrozen(Fn);',
      'const summary = JSON.stringify({',
      '  c1, c2, c3, pOver, pZero, rFloat, yNeg, yPos, yZero,',
      '  total, st, stEmpty,',
      '  groupKeys: Object.keys(grouped),',
      '  sugarGroupLen: (grouped["无糖"] || []).length,',
      '  sortedIds: sorted.map((x) => x.skuId),',
      '  origFirst: __CATALOG__.items[0].skuId,',
      '  frozen',
      '});',
      ':::',
      '<Text text={summary} />',
    ].join('\n');

    const update = compiler.pushChunk(source, true, 1);
    const verified = staticVerifyCompiledProgram(update.code);
    expect(verified.ok, verified.message).toBe(true);

    const host = await QuickJsSandboxHost.create();
    try {
      const authItems = [
        { skuId: 'sku-a', title: 'A', priceCent: 450, available: 10 },
        { skuId: 'sku-b', title: 'B', priceCent: 1200, available: 10 },
        { skuId: 'sku-c', title: 'C', priceCent: 600, available: 10 },
      ];
      update.authority = {
        items: authItems,
        itemsBySku: Object.fromEntries(authItems.map((it) => [it.skuId, it])),
      };
      const res = host.loadProgram(update);
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      const textNode = res.value.tree.children?.find((n) => n.component === 'Text');
      expect(textNode).toBeTruthy();
      const parsed = JSON.parse(String(textNode?.props.text ?? '{}'));

      expect(parsed.c1).toBe(100);
      expect(parsed.c2).toBe(5);
      expect(parsed.c3).toBe(50);
      expect(parsed.pOver).toBe(227);
      expect(parsed.pZero).toBe(0);
      expect(parsed.rFloat).toBe(0.3);
      expect(parsed.yNeg).toBe('-¥3.50');
      expect(parsed.yPos).toBe('+¥5.00');
      expect(parsed.yZero).toBe('¥0.00');
      expect(parsed.total).toBe(2250);
      expect(parsed.st).toEqual({ count: 3, sum: 2250, avg: 750, min: 450, max: 1200 });
      expect(parsed.stEmpty).toEqual({ count: 0, sum: 0, avg: 0, min: 0, max: 0 });
      expect(parsed.groupKeys).toEqual(['无糖']);
      expect(parsed.sugarGroupLen).toBe(2);
      expect(parsed.sortedIds).toEqual(['sku-b', 'sku-c', 'sku-a']);
      expect(parsed.origFirst).toBe('sku-a');
      expect(parsed.frozen).toBe(true);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects unknown Fn.* helpers in static AST verification with closest-match suggestion', () => {
    const identity = createStateIdentity({
      conversationId: 'conv-fn-bad',
      messageId: 'msg-fn-bad',
      instanceId: 'inst-fn-bad',
    });
    const compiler = new ReferenceCompilerSession(identity);
    const update = compiler.pushChunk(':::js\nconst x = Fn.clmp(10, 0, 5);\n:::\n<Text text={String(x)} />', true, 1);

    const verified = staticVerifyCompiledProgram(update.code);
    expect(verified.ok).toBe(false);
    expect(verified.errorCode).toBe('UNKNOWN_FN_HELPER');
    const issue = verified.issues.find((i) => i.code === 'UNKNOWN_FN_HELPER');
    expect(issue?.suggestion).toContain('Did you mean "Fn.clamp"?');
    expect(issue?.suggestion).toContain('formatYuan');
  });
});
