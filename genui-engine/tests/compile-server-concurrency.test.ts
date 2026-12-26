import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompileServer } from '../server/index.ts';

const MULTI_LAYOUT_SAMPLES = [
  // 1. Inline prose calculator (no heavy white card wrapper)
  `:::js
const [qty, setQty] = useState(2);
const item = __CATALOG__.items[0] || { skuId: "s1", title: "乌龙茶", priceCent: 450 };
const total = item.priceCent * qty;
syncProposalDraft([{ skuId: item.skuId, quantity: qty }]);
:::
<Stack gap={10}>
  <Prose>
    <Text inline={true} text="当前选择 " />
    <Text inline={true} weight="semibold" tabular={true} text={Fn.formatYuan(total)} />
  </Prose>
  <Stepper label="购买件数" value={qty} min={1} max={10} onChange={setQty} />
</Stack>`,
  // 2. Side-by-side editorial compare (Grid + Table, no budget donut)
  `:::js
const items = __CATALOG__.items.slice(0, 2);
const rows = items.map((it) => [it.title, it.specKey || "-", Fn.formatYuan(it.priceCent)]);
:::
<Stack gap={12}>
  <Grid columns={2} gap={12}>
    {items.map((it) => (
      <Box key={it.skuId} surface="subtle" radius="lg" p="md" gap="xs">
        <Text weight="semibold" text={it.title} />
        <Text tabular={true} text={Fn.formatYuan(it.priceCent)} />
      </Box>
    ))}
  </Grid>
  <Table title="核心参数横评" columns={["商品", "规格", "单价"]} rows={rows} />
</Stack>`,
  // 3. Chart-focus canvas
  `:::js
const items = __CATALOG__.items;
const chartItems = items.map((it) => ({ label: it.title, value: Fn.round(it.priceCent / 100, 2) }));
:::
<Box surface="card" border="hairline" radius="xl" p="lg" gap="md">
  <BarChart title="单价直观对比" items={chartItems} prefix="¥" />
</Box>`,
  // 4. Budget workbench card
  `:::js
const [budget, setBudget] = useState(5000);
const sumCent = Fn.sum(__CATALOG__.items, "priceCent");
const pct = Fn.percent(sumCent, budget);
:::
<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Slider label="本轮预算" min={1000} max={10000} step={500} value={budget} unit="分" onChange={setBudget} />
  <Progress label="预算占用" value={Fn.clamp(pct, 0, 100)} max={100} showPercent={true} />
</Box>`,
];

describe('4192 Compile Server concurrency stress & multi-layout verification', () => {
  const handle = createCompileServer({ serviceKey: 'test-conc-key' });
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      handle.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = handle.server.address();
    if (!addr || typeof addr === 'string') throw new Error('failed to bind ephemeral port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    handle.cleanupAll();
    await new Promise<void>((resolve) => handle.server.close(() => resolve()));
  });

  async function runSingleCompileSession(idx: number): Promise<{ ok: boolean; latencyMs: number; sessionId: string }> {
    const sessionId = `conc-sess-${idx}`;
    const source = MULTI_LAYOUT_SAMPLES[idx % MULTI_LAYOUT_SAMPLES.length];
    const t0 = performance.now();

    const pushResp = await fetch(`${baseUrl}/api/compile/session/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Key': 'test-conc-key',
      },
      body: JSON.stringify({
        sessionId,
        conversationId: `conv-${idx}`,
        messageId: `msg-${idx}`,
        chunk: source,
        isFinal: true,
      }),
    });
    expect(pushResp.status).toBe(200);
    const pushData = (await pushResp.json()) as { program?: { code?: string; programVersion?: number } };
    expect(typeof pushData.program?.code).toBe('string');
    expect((pushData.program?.programVersion ?? 0) >= 1).toBe(true);

    const verifyResp = await fetch(`${baseUrl}/api/compile/session/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Key': 'test-conc-key',
      },
      body: JSON.stringify({
        program: pushData.program,
      }),
    });
    expect(verifyResp.status).toBe(200);
    const verifyData = (await verifyResp.json()) as { ok: boolean; executesModelJs: boolean };
    expect(verifyData.ok).toBe(true);
    expect(verifyData.executesModelJs).toBe(false);

    const disposeResp = await fetch(`${baseUrl}/api/compile/session/dispose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Key': 'test-conc-key',
      },
      body: JSON.stringify({ sessionId }),
    });
    expect(disposeResp.status).toBe(200);

    return { ok: true, latencyMs: performance.now() - t0, sessionId };
  }

  it('handles 32 concurrent multi-layout compile+verify+dispose sessions with 100% pass rate, bounded P95 latency, and zero leaked sessions', async () => {
    const concurrency = 32;
    const results = await Promise.all(Array.from({ length: concurrency }, (_, i) => runSingleCompileSession(i)));

    expect(results).toHaveLength(concurrency);
    expect(results.every((r) => r.ok)).toBe(true);

    const sortedLatencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
    const p95 = sortedLatencies[Math.floor(sortedLatencies.length * 0.95)];
    expect(p95).toBeLessThan(2000);

    const stats = handle.getStats();
    expect(stats.activeSessions).toBe(0);
    expect(stats.inflightCompiles).toBe(0);
  });

  it('enforces 429 fail-closed rejection when active compile sessions exceed MAX_CONCURRENT_SESSIONS (64)', async () => {
    const sessionIds: string[] = [];
    try {
      // Create 64 active sessions without disposing
      const creates = await Promise.all(
        Array.from({ length: 64 }, async (_, i) => {
          const sid = `cap-sess-${i}`;
          sessionIds.push(sid);
          const resp = await fetch(`${baseUrl}/api/compile/session/push`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Service-Key': 'test-conc-key',
            },
            body: JSON.stringify({
              sessionId: sid,
              conversationId: `cap-conv-${i}`,
              messageId: `cap-msg-${i}`,
              chunk: '<Text text="ok" />',
              isFinal: false,
            }),
          });
          return resp.status;
        }),
      );
      expect(creates.every((s) => s === 200)).toBe(true);

      // 65th session must be rejected fail-closed with 429
      const overflowResp = await fetch(`${baseUrl}/api/compile/session/push`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Key': 'test-conc-key',
        },
        body: JSON.stringify({
          sessionId: 'cap-sess-overflow',
          conversationId: 'cap-conv-overflow',
          messageId: 'cap-msg-overflow',
          chunk: '<Text text="overflow" />',
          isFinal: false,
        }),
      });
      expect(overflowResp.status).toBe(429);
    } finally {
      await Promise.all(
        sessionIds.map((sid) =>
          fetch(`${baseUrl}/api/compile/session/dispose`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Service-Key': 'test-conc-key',
            },
            body: JSON.stringify({ sessionId: sid }),
          }),
        ),
      );
    }
    expect(handle.getStats().activeSessions).toBe(0);
  });
});
