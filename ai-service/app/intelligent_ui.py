"""OpenAI Intelligent UI–parity prompt contract, 6 elevated editorial Golden Exemplars,
pure static AST preflight verifier (`executesModelJs: false`), and incremental compile bridge.

Core invariants:
- Follows OpenAI Intelligent UI's exact 5-layer editorial composition:
  1) Crisp 1-sentence lead-in
  2) Elevated white interactive workbench card (`surface="card" border="hairline" radius="xl" p="xl"`)
     with quiet header + status word, centered Hero visual, clean rounded settings row,
     borderless tabular-nums metric strip, and hairline-divided table/list
  3) Post-card bare Markdown comparison/combo table
  4) Warm personalized closing recommendation
- All prices, unit prices (`unitPriceLabel`), sugar/caffeine levels, stock, and images come
  strictly from Java/MySQL precomputed `__CATALOG__.items`.
- Every generated `ProgramUpdate` is statically verified via Babel AST & lexical scope analysis
  (`/api/compile/session/verify`, `executesModelJs: false`, zero server JS execution) BEFORE
  reaching the browser so typos like `x is not defined` trigger bounded 1-shot Self-Repair.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import os
import re
import threading
import time
from typing import Any, Callable
from urllib import request as urllib_request
from urllib.error import URLError

_DEFAULT_COMPILER_URL = "http://127.0.0.1:4192"
_UNIT_PRICE_NUM_RE = re.compile(r"(\d+(?:\.\d+)?)")
_JSX_OR_JS_MARKER_RE = re.compile(
    r"(?:^|\n)\s*:::js\b|<(?:Box|Prose|Svg|Media|Segmented|Stepper|Slider|Switch|Checkbox|Tabs|Button|Pill|Grid|Row|Stack|Table|BarChart|LineChart|DonutChart|Metric|Divider|Alert|Timer|SegmentedProgress|box|prose|svg|media|segmented|stepper|slider|switch|checkbox|button|pill)\b",
    re.MULTILINE,
)


def is_intelligent_ui_enabled() -> bool:
    raw = os.getenv("INTELLIGENT_UI_ENABLED", "true").strip().lower()
    return raw not in ("0", "false", "no", "off")


def compiler_base_url() -> str:
    return (os.getenv("IUI_COMPILER_URL", _DEFAULT_COMPILER_URL) or _DEFAULT_COMPILER_URL).rstrip("/")


def compiler_service_key(explicit: str | None = None, *, fallback: str | None = None) -> str:
    if explicit and explicit.strip():
        return explicit.strip()
    return (
        os.getenv("IUI_COMPILER_SERVICE_KEY")
        or os.getenv("GENUI_SERVICE_KEY")
        or (fallback or "")
        or os.getenv("AI_SERVICE_KEY")
        or ""
    ).strip()


def compiler_available(timeout_sec: float = 0.6) -> bool:
    if not is_intelligent_ui_enabled():
        return False
    url = f"{compiler_base_url()}/api/health"
    try:
        req = urllib_request.Request(url, method="GET")
        with urllib_request.urlopen(req, timeout=timeout_sec) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def has_interactive_markup(text: str) -> bool:
    return bool(text and _JSX_OR_JS_MARKER_RE.search(text))


def verify_program_in_quickjs(
    program: dict[str, Any],
    authority: dict[str, Any] | None = None,
    *,
    base_url: str | None = None,
    service_key: str | None = None,
    timeout_sec: float = 4.0,
) -> dict[str, Any]:
    """Static AST & lexical scope verification on 4192 (`executesModelJs: false`, zero server JS exec)."""
    url = f"{(base_url or compiler_base_url()).rstrip('/')}/api/compile/session/verify"
    payload: dict[str, Any] = {"program": program}
    if authority is not None:
        payload["authority"] = authority
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    sk = compiler_service_key(service_key)
    if sk:
        headers["X-Service-Key"] = sk
    req = urllib_request.Request(
        url,
        data=body,
        headers=headers,
        method="POST",
    )
    try:
        with urllib_request.urlopen(req, timeout=timeout_sec) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        return {"ok": False, "errorCode": "VERIFY_UNREACHABLE", "message": str(exc)}


@dataclass(frozen=True)
class GoldenExemplar:
    id: str
    archetype: str
    tags: tuple[str, ...]
    description: str
    snippet: str


GOLDEN_EXEMPLARS: tuple[GoldenExemplar, ...] = (
    GoldenExemplar(
        id="budget_bundle_optimizer",
        archetype="OpenAI 级多约束预算工作台",
        tags=("预算", "凑单", "元", "买", "搭配", "不要辣", "同店", "自提", "零食", "饮料", "看球", "宿舍"),
        description="单张 elevated 白底工作台：静默顶栏 → 居中预算圆环 Hero（真实未截断占比 + 明确预算上限）→ 紧凑滑杆/控件 → 2 格无框 Metric（人均花费 + 预算余量，超预算全链路转 danger）→ 极细横线商品清单。",
        snippet="""给你搭了一个可直接调参的宿舍采购工作台，预算上限、人数、同店筛选和每件数量都会实时联动底部加购栏。

:::js
const allItems = (__CATALOG__.items || []).filter((it) => it && it.tradable);
const defaultIds = (__CATALOG__.defaultSkuIds && __CATALOG__.defaultSkuIds.length)
  ? __CATALOG__.defaultSkuIds
  : allItems.map((it) => it.skuId);
const defaultQtyMap = __CATALOG__.proposalQuantities || {};
const initBudget = __CATALOG__.budgetMaxCent ? Math.max(10, Math.round(__CATALOG__.budgetMaxCent / 100)) : 50;
const maxSliderBudget = Math.max(initBudget + 40, 120);
const [budget, setBudget] = useState(initBudget);
const [people, setPeople] = useState(2);
const [sameStore, setSameStore] = useState(false);
const [qtyBySku, setQtyBySku] = useState(() => {
  const m = {};
  for (const it of allItems) {
    m[it.skuId] = defaultIds.includes(it.skuId) ? (defaultQtyMap[it.skuId] ?? 1) : 0;
  }
  return m;
});
const topStore = (allItems[0] && allItems[0].merchantId) || "";
const selectableSet = new Set(__CATALOG__.selectableSkuIds || allItems.map((it) => it.skuId));
const visible = (sameStore && topStore ? allItems.filter((it) => it.merchantId === topStore) : allItems).filter((it) => selectableSet.has(it.skuId));
const chosen = visible.filter((it) => (qtyBySku[it.skuId] ?? 0) > 0).map((it) => ({ skuId: it.skuId, quantity: qtyBySku[it.skuId], it }));
const totalCent = chosen.reduce((s, r) => s + r.it.priceCent * r.quantity, 0);
const budgetCent = budget * 100;
const rawPct = budgetCent > 0 ? Math.round((totalCent / budgetCent) * 100) : 0;
const arcPct = Math.min(100, rawPct);
const over = budgetCent > 0 && totalCent > budgetCent;
const remainYuan = ((budgetCent - totalCent) / 100).toFixed(2);
const perPerson = (totalCent / 100 / Math.max(1, people)).toFixed(2);
const ringR = 58;
const ringC = 2 * Math.PI * ringR;
const ringDash = Math.round((arcPct / 100) * ringC);
const setItemQty = (skuId, q) => {
  setQtyBySku((prev) => ({ ...prev, [skuId]: Math.max(0, Math.min(20, q)) }));
};
syncProposalDraft(chosen.map((r) => ({ skuId: r.skuId, quantity: r.quantity })), { budgetCent });
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Box direction="row" align="center" justify="between">
    <Text size="md" weight="semibold">校园采购工作台</Text>
    <Text size="xs" tone={over ? "danger" : "tertiary"}>{over ? `本轮预算 ¥${budget} · 超支 ${rawPct}%` : `本轮预算 ¥${budget} · 预算内`}</Text>
  </Box>

  <Box align="center" gap="xs" py="xs">
    <Svg viewBox="0 0 168 168" maxW={144} ariaLabel="预算使用圆环">
      <Circle cx="84" cy="84" r={ringR} fill="none" stroke="rgba(15,23,42,0.08)" strokeWidth="8.5" />
      <Circle cx="84" cy="84" r={ringR} fill="none" stroke={over ? "#dc2626" : "var(--g-accent)"} strokeWidth="8.5" strokeLinecap="round" strokeDasharray={`${ringDash} ${Math.round(ringC)}`} transform="rotate(-90 84 84)" />
      <SvgText x="84" y="64" textAnchor="middle" fontSize="9.5" fill={over ? "#dc2626" : "var(--g-muted)"}>预算已用</SvgText>
      <SvgText x="84" y="89" textAnchor="middle" fontSize="21" fontWeight="700" fill={over ? "#dc2626" : "var(--g-ink)"}>¥{(totalCent / 100).toFixed(2)}</SvgText>
      <SvgText x="84" y="108" textAnchor="middle" fontSize="10" fill={over ? "#dc2626" : "var(--g-muted)"}>占用 {rawPct}%</SvgText>
    </Svg>
  </Box>

  <Slider label="本轮预算上限" min={10} max={maxSliderBudget} step={5} value={budget} unit="元" onChange={setBudget} />

  <Box display="grid" columns={2} gap="md" border="top" py="md">
    <Select label="同行人数" value={String(people)} onChange={(v) => setPeople(Number(v) || 2)} options={[{ label: "1 人", value: "1" }, { label: "2 人", value: "2" }, { label: "4 人", value: "4" }, { label: "6 人", value: "6" }]} />
    <Switch label="仅同店自提" checked={sameStore} onChange={setSameStore} />
  </Box>

  <Box display="grid" columns={2} gap="md">
    <Metric label="人均花费" value={`¥${perPerson}`} tone={over ? "danger" : "accent"} />
    <Metric label="预算余量" value={over ? `-¥${Math.abs(Number(remainYuan)).toFixed(2)}` : `¥${remainYuan}`} tone={over ? "danger" : "default"} />
  </Box>

  <Box border="top">
    {visible.slice(0, 8).map((it) => {
      const q = qtyBySku[it.skuId] || 0;
      return (
        <Box key={it.skuId} direction="row" align="center" justify="between" py="sm" border="bottom" gap="sm">
          <Box direction="row" align="center" gap="sm" flex="1">
            <Media skuId={it.skuId} size="sm" radius="md" />
            <Box gap="none" flex="1">
              <Text size="sm" weight={q > 0 ? "semibold" : "medium"} clamp={1}>{it.title}</Text>
              <Text size="xs" tone="tertiary">{it.storeName}{it.specKey ? ` · ${it.specKey}` : ""}{it.unitPriceLabel ? ` · ${it.unitPriceLabel}` : ""} · 库存 {it.available}</Text>
            </Box>
          </Box>
          <Box direction="row" align="center" gap="md">
            <Box align="end" gap="none">
              <Text size="sm" weight="semibold" tabular>¥{((q > 1 ? it.priceCent * q : it.priceCent) / 100).toFixed(2)}</Text>
              {q > 1 && (
                <Text size="xs" tone="tertiary" tabular>¥{(it.priceCent / 100).toFixed(2)} × {q}</Text>
              )}
            </Box>
            <Stepper size="sm" value={q} min={0} max={Math.min(20, it.available ?? 10)} onChange={(val) => setItemQty(it.skuId, val)} />
          </Box>
        </Box>
      );
    })}
  </Box>

  <Text size="xs" tone="tertiary">价格与库存均来自校内实时报价，确认后仅加入购物车，不会自动下单。</Text>
</Box>""",
    ),
    GoldenExemplar(
        id="side_by_side_compare",
        archetype="OpenAI 级并排视觉裁决工作台",
        tags=("对比", "比较", "区别", "哪个", "提神", "低糖", "熬夜", "性价比", "饮品", "咖啡", "奶茶"),
        description="elevated 白底对比工作台：初始保留全部锁定条目与件数，支持步进器调量与透明事实排序（折合单价优先/单价优先/低咖啡因优先）；表格仅列真实属性与库存，零黑盒综合分。",
        snippet="""已基于校内现货的真实报价与糖度/咖啡因属性整理好并排对比，切换排序维度可实时重排，并可直接调整每款件数。

:::js
const items = (__CATALOG__.items || []).filter((it) => it && it.tradable).slice(0, 6);
const defaultIds = (__CATALOG__.defaultSkuIds && __CATALOG__.defaultSkuIds.length)
  ? __CATALOG__.defaultSkuIds
  : items.map((it) => it.skuId);
const defaultQtyMap = __CATALOG__.proposalQuantities || {};
const budgetCent = __CATALOG__.budgetMaxCent || 0;
const hasUnitPrice = items.some((it) => Boolean(it.unitPriceLabel));
const [priority, setPriority] = useState(hasUnitPrice ? "unit_price" : "price");
const [qtyBySku, setQtyBySku] = useState(() => {
  const m = {};
  for (const it of items) {
    m[it.skuId] = defaultIds.includes(it.skuId) ? (defaultQtyMap[it.skuId] ?? 1) : 0;
  }
  return m;
});
const setItemQty = (skuId, q) => {
  setQtyBySku((prev) => ({ ...prev, [skuId]: Math.max(0, Math.min(20, q)) }));
};
const ranked = items.map((it) => {
  const yuan = it.priceCent / 100;
  return {
    it,
    yuan,
    priceLabel: it.priceLabel || `¥${yuan.toFixed(2)}`,
    unitPriceCent: it.unitPriceCent ?? it.priceCent,
    caffeineScore: it.caffeineScore ?? 0,
    sugarScore: it.sugarScore ?? 50,
  };
}).sort((a, b) => {
  if (priority === "price") {
    return (a.it.priceCent - b.it.priceCent) || (a.unitPriceCent - b.unitPriceCent);
  }
  if (priority === "caffeine") {
    return (a.caffeineScore - b.caffeineScore) || (a.sugarScore - b.sugarScore) || (a.it.priceCent - b.it.priceCent);
  }
  return (a.unitPriceCent - b.unitPriceCent) || (a.it.priceCent - b.it.priceCent);
});
const chosen = items.filter((it) => (qtyBySku[it.skuId] ?? 0) > 0).map((it) => ({ skuId: it.skuId, quantity: qtyBySku[it.skuId], it }));
const totalCent = chosen.reduce((s, r) => s + r.it.priceCent * r.quantity, 0);
const over = budgetCent > 0 && totalCent > budgetCent;
const topPillLabel = priority === "caffeine" ? "咖啡因更低" : priority === "price" ? "单价更低" : "折合更划算";
const tableColumns = hasUnitPrice
  ? ["商品", "规格", "单价", "折合单价", "甜度", "咖啡因", "库存"]
  : ["商品", "规格", "单价", "甜度", "咖啡因", "库存"];
const tableRows = ranked.map((r) => (
  hasUnitPrice
    ? [r.it.title, r.it.specKey || "-", r.priceLabel, r.it.unitPriceLabel || "-", r.it.sugarLabel || "-", r.it.caffeineLabel || "-", `${r.it.available} 件`]
    : [r.it.title, r.it.specKey || "-", r.priceLabel, r.it.sugarLabel || "-", r.it.caffeineLabel || "-", `${r.it.available} 件`]
));
syncProposalDraft(chosen.map((r) => ({ skuId: r.skuId, quantity: r.quantity })), budgetCent > 0 ? { budgetCent } : undefined);
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Box direction="row" align="center" justify="between" wrap gap="sm">
    <Box gap="none">
      <Text size="md" weight="semibold">饮品权衡工作台</Text>
      {budgetCent > 0 && (
        <Text size="xs" tone={over ? "danger" : "tertiary"}>
          本轮预算 ¥{(budgetCent / 100).toFixed(2)} · 当前合计 ¥{(totalCent / 100).toFixed(2)}{over ? "（已超预算）" : ""}
        </Text>
      )}
    </Box>
    <Segmented size="sm" value={priority} onChange={setPriority} options={[{ label: "折合单价优先", value: "unit_price" }, { label: "单价优先", value: "price" }, { label: "低咖啡因优先", value: "caffeine" }]} />
  </Box>

  <Box display="grid" columns={2} gap="md">
    {ranked.slice(0, 2).map((row, idx) => {
      const q = qtyBySku[row.it.skuId] || 0;
      return (
        <Box key={row.it.skuId} surface={idx === 0 ? "accent-soft" : "subtle"} radius="lg" p="lg" gap="sm">
          <Box direction="row" align="center" gap="md">
            <Media skuId={row.it.skuId} size="md" radius="md" />
            <Box gap="xs" flex="1">
              <Box direction="row" align="center" justify="between" gap="xs">
                <Text size="sm" weight="semibold" clamp={1}>{row.it.title}</Text>
                {idx === 0 && <Pill tone="accent" label={topPillLabel} />}
              </Box>
              <Text size="xs" tone="tertiary">{row.it.specKey ? `${row.it.specKey} · ` : ""}库存 {row.it.available} 件</Text>
              <Box direction="row" align="baseline" gap="sm">
                <Text size="lg" weight="bold" tabular>{row.priceLabel}</Text>
                {row.it.unitPriceLabel && <Text size="xs" tone="secondary" tabular>{row.it.unitPriceLabel}</Text>}
              </Box>
            </Box>
          </Box>
          <Box direction="row" align="center" justify="between" gap="xs" wrap>
            <Box direction="row" align="center" gap="xs" wrap>
              <Pill label={row.it.sugarLabel || "常规"} />
              <Pill label={row.it.caffeineLabel || "无咖啡因"} />
            </Box>
            <Stepper size="sm" value={q} min={0} max={Math.min(20, row.it.available ?? 10)} onChange={(val) => setItemQty(row.it.skuId, val)} />
          </Box>
        </Box>
      );
    })}
  </Box>

  <Table title="全部候选参数一览" columns={tableColumns} rows={tableRows} />

  <Text size="xs" tone="tertiary">折合单价基于商品规格自动折算，确认加购时会再次核验实时库存与价格。</Text>
</Box>

### 选购小结

- **性价比优先**：大规格或整提装通常单位容量更划算，可直接用步进器微调件数。
- **控糖熬夜**：优先选标有“无糖/低糖”的款式，确认加入购物车前可随时调整数量。""",
    ),
    GoldenExemplar(
        id="svg_visual_explainer",
        archetype="OpenAI 级防重叠 SVG 象限示意图工作台",
        tags=("图", "示意", "比例", "分布", "坐标", "象限", "咖啡因", "糖度", "自提", "距离", "步行", "构成", "结构", "预算占比"),
        description="elevated 白底防碰撞象限图工作台：水平 Y 轴顶标（绝不旋转中文）→ 框外象限标签（虚线绝不穿字）→ 100% 真实 Y 轴坐标（绝不虚假上移圆点，仅对完全重合点做 ±7px 水平微调）→ 全网格避让扇形牵引线标签 → 初始同步全部锁定项。",
        snippet="""用二维价格 × 甜度象限把校内现货拉开，拖动上方任一滑杆即可实时框选理想区间，点击圆点可切换加购项。

:::js
const items = (__CATALOG__.items || []).filter((it) => it && it.tradable).slice(0, 8);
const defaultIds = (__CATALOG__.defaultSkuIds && __CATALOG__.defaultSkuIds.length)
  ? __CATALOG__.defaultSkuIds
  : items.map((it) => it.skuId);
const defaultQtyMap = __CATALOG__.proposalQuantities || {};
const budgetCent = __CATALOG__.budgetMaxCent || 0;
const maxPrice = Math.max(15, ...items.map((it) => Math.ceil(it.priceCent / 100)));
const [priceCap, setPriceCap] = useState(maxPrice);
const [sugarCap, setSugarCap] = useState(100);
const [qtyBySku, setQtyBySku] = useState(() => {
  const m = {};
  for (const it of items) {
    m[it.skuId] = defaultIds.includes(it.skuId) ? (defaultQtyMap[it.skuId] ?? 1) : 0;
  }
  return m;
});
const toggleSku = (skuId) => {
  setQtyBySku((prev) => ({ ...prev, [skuId]: (prev[skuId] ?? 0) > 0 ? 0 : 1 }));
};
const plotLeft = 60;
const plotRight = 360;
const plotTop = 56;
const plotBottom = 192;
const rawPts = items.map((it) => {
  const yuan = it.priceCent / 100;
  const sugar = it.sugarScore ?? 42;
  const rx = plotLeft + Math.round((yuan / maxPrice) * (plotRight - plotLeft));
  const ry = plotBottom - Math.round((sugar / 100) * (plotBottom - plotTop));
  return { it, yuan, sugar, rx, ry, matched: yuan <= priceCap && sugar <= sugarCap };
}).sort((a, b) => (a.rx - b.rx) || (a.ry - b.ry) || a.it.skuId.localeCompare(b.it.skuId));

const sameBucketCounts = {};
for (const p of rawPts) {
  const k = `${p.rx}_${p.ry}`;
  sameBucketCounts[k] = (sameBucketCounts[k] || 0) + 1;
}
const sameBucketIndex = {};
const placedPts = rawPts.map((p) => {
  const k = `${p.rx}_${p.ry}`;
  const count = sameBucketCounts[k] || 1;
  const idx = sameBucketIndex[k] || 0;
  sameBucketIndex[k] = idx + 1;
  const jitterX = count > 1 ? Math.round((idx - (count - 1) / 2) * 14) : 0;
  const x = Math.max(plotLeft + 4, Math.min(plotRight - 4, p.rx + jitterX));
  return { ...p, x, y: p.ry };
});

const sameSugarTier = new Set(items.map((it) => it.sugarScore ?? 42)).size <= 1;
const commonSugarLabel = (placedPts[0] && placedPts[0].it.sugarLabel) || "无糖";
const commonSugarScore = placedPts[0] ? placedPts[0].sugar : 0;

const titlePrefixCount = {};
for (const p of placedPts) {
  const k = p.it.title.slice(0, 4);
  titlePrefixCount[k] = (titlePrefixCount[k] || 0) + 1;
}
const labelBoxes = [];
const pts = placedPts.map((p) => {
  const prefix = p.it.title.slice(0, 4);
  const specShort = p.it.specKey ? String(p.it.specKey).trim().split(" ")[0].slice(0, 6) : "";
  const shortTitle = (titlePrefixCount[prefix] > 1 && specShort)
    ? `${prefix}·${specShort}`
    : (p.it.title.length > 5 ? `${p.it.title.slice(0, 5)}…` : p.it.title);
  const w = Math.max(48, shortTitle.length * 10.2 + 10);
  const cands = [];
  for (let ly = plotTop + 6; ly <= plotBottom - 12; ly += 18) {
    cands.push({ lx: p.x, ly, anchor: "middle" });
    cands.push({ lx: p.x + 14, ly, anchor: "start" });
    cands.push({ lx: p.x - 14, ly, anchor: "end" });
    cands.push({ lx: p.x + 42, ly, anchor: "start" });
    cands.push({ lx: p.x - 42, ly, anchor: "end" });
  }
  cands.sort((a, b) => Math.hypot(a.lx - p.x, a.ly - p.y) - Math.hypot(b.lx - p.x, b.ly - p.y));
  let best = { lx: p.x, ly: Math.max(plotTop + 6, p.y - 18), anchor: "middle", box: [p.x - w / 2, p.y - 29, p.x + w / 2, p.y - 14] };
  let bestPenalty = 1e9;
  for (const c of cands) {
    let lx = c.lx;
    const ly = c.ly;
    let x1 = c.anchor === "start" ? lx : (c.anchor === "end" ? lx - w : lx - w / 2);
    let x2 = x1 + w;
    if (x1 < 52) { x1 = 52; x2 = x1 + w; lx = c.anchor === "start" ? x1 : (c.anchor === "end" ? x2 : x1 + w / 2); }
    if (x2 > 368) { x2 = 368; x1 = x2 - w; lx = c.anchor === "start" ? x1 : (c.anchor === "end" ? x2 : x1 + w / 2); }
    const y1 = ly - 11;
    const y2 = ly + 4;
    let penalty = Math.hypot((x1 + x2) / 2 - p.x, (y1 + y2) / 2 - p.y) * 0.08;
    for (const b of labelBoxes) {
      const ox = Math.max(0, Math.min(x2 + 4, b[2]) - Math.max(x1 - 4, b[0]));
      const oy = Math.max(0, Math.min(y2 + 3, b[3]) - Math.max(y1 - 3, b[1]));
      if (ox > 0 && oy > 0) penalty += 600 + ox * oy;
    }
    for (const other of placedPts) {
      if (other.x >= x1 - 11 && other.x <= x2 + 11 && other.y >= y1 - 11 && other.y <= y2 + 11) {
        penalty += 500;
      }
    }
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = { lx, ly, anchor: c.anchor, box: [x1, y1, x2, y2] };
      if (penalty < 6) break;
    }
  }
  labelBoxes.push(best.box);
  const cxLabel = (best.box[0] + best.box[2]) / 2;
  const cyLabel = (best.box[1] + best.box[3]) / 2;
  const needLeader = Math.hypot(cxLabel - p.x, cyLabel - p.y) > 15;
  const leaderY2 = cyLabel < p.y ? best.box[3] + 1 : best.box[1] - 1;
  const selected = (qtyBySku[p.it.skuId] ?? 0) > 0;
  return { ...p, shortTitle, labelX: best.lx, labelY: best.ly, anchor: best.anchor, needLeader, leaderX2: cxLabel, leaderY2, selected };
});
const matchedCount = pts.filter((p) => p.matched).length;
const budgetLineX = Math.min(plotRight, Math.max(plotLeft, plotLeft + Math.round((priceCap / maxPrice) * (plotRight - plotLeft))));
const sugarLineY = Math.min(plotBottom, Math.max(plotTop, plotBottom - Math.round((sugarCap / 100) * (plotBottom - plotTop))));
const chosen = items.filter((it) => (qtyBySku[it.skuId] ?? 0) > 0).map((it) => ({ skuId: it.skuId, quantity: qtyBySku[it.skuId] }));
syncProposalDraft(chosen, budgetCent > 0 ? { budgetCent } : undefined);
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Box gap="xs">
    <Box direction="row" align="center" justify="between">
      <Text size="md" weight="semibold">价格 × 甜度分布象限</Text>
      <Text size="xs" tone="accent" tabular>命中 {matchedCount} / {pts.length} 款</Text>
    </Box>
    {sameSugarTier && pts.length > 0 && (
      <Text size="xs" tone="secondary">当前 {pts.length} 款均为{commonSugarLabel}（甜度 {commonSugarScore} 分），横轴按单价排布</Text>
    )}
  </Box>

  <Box display="grid" columns={2} gap="lg">
    <Slider label="单价上限" min={2} max={maxPrice} step={1} value={priceCap} unit="元" onChange={setPriceCap} />
    <Slider label="甜度上限" min={0} max={100} step={5} value={sugarCap} unit="分" onChange={setSugarCap} />
  </Box>

  <Svg viewBox="0 0 420 256" maxW={580} ariaLabel="商品价格与甜度二维分布象限">
    <SvgText x="48" y="18" fontSize="9.5" fill="var(--g-muted)">↑ 甜度指数（越低越清爽）</SvgText>
    <SvgText x="52" y="37" fontSize="8.5" fill="var(--g-muted)" opacity="0.76">实惠偏甜</SvgText>
    <SvgText x="368" y="37" textAnchor="end" fontSize="8.5" fill="var(--g-muted)" opacity="0.76">高价偏甜</SvgText>
    <Rect x="48" y="44" width="324" height="160" rx="10" fill="#fafbfa" stroke="rgba(15,23,42,0.08)" strokeWidth="1" />
    <Line x1="210" y1="44" x2="210" y2="204" stroke="rgba(15,23,42,0.08)" strokeWidth="1" strokeDasharray="3 3" />
    <Line x1="48" y1="124" x2="372" y2="124" stroke="rgba(15,23,42,0.08)" strokeWidth="1" strokeDasharray="3 3" />
    <Line x1={budgetLineX} y1="44" x2={budgetLineX} y2="204" stroke="var(--g-accent)" strokeWidth="1.5" strokeDasharray="4 4" />
    <Line x1="48" y1={sugarLineY} x2="372" y2={sugarLineY} stroke="#0d0d0d" strokeWidth="1" strokeDasharray="3 4" opacity="0.35" />
    <SvgText x="40" y="60" textAnchor="end" fontSize="9" fill="var(--g-muted)">高</SvgText>
    <SvgText x="40" y="195" textAnchor="end" fontSize="9" fill="var(--g-muted)">低</SvgText>
    <SvgText x="52" y="218" fontSize="8.5" fill="var(--g-muted)" opacity="0.76">实惠清爽</SvgText>
    <SvgText x="210" y="218" textAnchor="middle" fontSize="8.5" fill="var(--g-muted)">¥{Math.round(maxPrice / 2)}</SvgText>
    <SvgText x="368" y="218" textAnchor="end" fontSize="8.5" fill="var(--g-muted)" opacity="0.76">高价清爽</SvgText>
    <SvgText x="60" y="232" fontSize="8.5" fill="var(--g-muted)">¥0</SvgText>
    <SvgText x="360" y="232" textAnchor="end" fontSize="8.5" fill="var(--g-muted)">¥{maxPrice}</SvgText>
    <SvgText x="210" y="242" textAnchor="middle" fontSize="9.5" fill="var(--g-muted)">单价（元，越靠左越实惠）</SvgText>
    {pts.map((p) => (
      <G key={p.it.skuId} onClick={() => toggleSku(p.it.skuId)}>
        {p.needLeader && (
          <Line x1={p.x} y1={p.y} x2={p.leaderX2} y2={p.leaderY2} stroke="rgba(15,23,42,0.24)" strokeWidth="0.9" strokeDasharray="2 2" />
        )}
        <Circle cx={p.x} cy={p.y} r={p.selected ? 7.5 : 5.5} fill={p.matched ? "var(--g-accent)" : "#cbd5e1"} stroke={p.selected ? "var(--g-ink)" : "none"} strokeWidth={p.selected ? "1.5" : "0"} opacity={p.matched ? 0.94 : 0.45} />
        <SvgText x={p.labelX} y={p.labelY} textAnchor={p.anchor} fontSize="9" fontWeight={p.selected ? "600" : "400"} fill={p.matched ? "var(--g-ink)" : "var(--g-muted)"}>{p.shortTitle}</SvgText>
      </G>
    ))}
  </Svg>

  <Text size="xs" tone="tertiary">点击图中圆点可切换选中状态并同步加购栏；价格来自校内实时报价，甜度基于商品属性展示。</Text>
</Box>""",
    ),
    GoldenExemplar(
        id="prose_inline_scaler",
        archetype="散文行内参数缩放型",
        tags=("人数", "聚会", "人均", "AA", "几个人", "缩放", "清单", "份量", "食谱"),
        description="初始件数严格对齐锁定清单；拖动人数滑块时件数、总价、预算占用与人均金额实时缩放，超预算时整卡状态与人均花费均诚实切为 danger。",
        snippet=""":::js
const allItems = (__CATALOG__.items || []).filter((it) => it && it.tradable);
const defaultIds = (__CATALOG__.defaultSkuIds && __CATALOG__.defaultSkuIds.length)
  ? __CATALOG__.defaultSkuIds
  : allItems.map((it) => it.skuId);
const defaultQtyMap = __CATALOG__.proposalQuantities || {};
const budgetCent = __CATALOG__.budgetMaxCent || 0;
const baseItems = allItems.filter((it) => defaultIds.includes(it.skuId));
const activeList = (baseItems.length ? baseItems : allItems).slice(0, 6);
const initPeople = 4;
const [people, setPeople] = useState(initPeople);
const scaled = activeList.map((it) => {
  const baseQty = defaultQtyMap[it.skuId] ?? 1;
  const qty = people === initPeople
    ? baseQty
    : Math.min(it.available ?? 20, Math.max(1, Math.round((baseQty * people) / initPeople)));
  return { it, qty };
});
const totalCent = scaled.reduce((s, r) => s + r.it.priceCent * r.qty, 0);
const rawPct = budgetCent > 0 ? Math.round((totalCent / budgetCent) * 100) : 0;
const over = budgetCent > 0 && totalCent > budgetCent;
const remainYuan = budgetCent > 0 ? ((budgetCent - totalCent) / 100).toFixed(2) : "0.00";
const perPerson = (totalCent / 100 / Math.max(1, people)).toFixed(2);
syncProposalDraft(scaled.map((r) => ({ skuId: r.it.skuId, quantity: r.qty })), budgetCent > 0 ? { budgetCent } : undefined);
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Box direction="row" align="center" justify="between">
    <Text size="md" weight="semibold">多人聚会份量工作台</Text>
    {budgetCent > 0 && (
      <Text size="xs" tone={over ? "danger" : "tertiary"}>
        {over ? `已超预算 · 占用 ${rawPct}%` : `本轮预算 ¥${(budgetCent / 100).toFixed(2)} · 占用 ${rawPct}%`}
      </Text>
    )}
  </Box>
  <Slider label="同行人数" min={2} max={12} step={1} value={people} unit="人" onChange={setPeople} />
  <Prose>
    按 <Text inline weight="semibold">{people} 人</Text> 估算，当前清单合计 <Text inline weight="bold" tone={over ? "danger" : "default"} tabular>¥{(totalCent / 100).toFixed(2)}</Text>，折合每人 <Text inline tone={over ? "danger" : "accent"} weight="bold" tabular>¥{perPerson}</Text>
    {budgetCent > 0 && (
      <Text inline tone={over ? "danger" : "secondary"}>
        {over ? `（超出本轮预算 ¥${Math.abs(Number(remainYuan)).toFixed(2)}）` : `（预算余量 ¥${remainYuan}）`}
      </Text>
    )}。
  </Prose>
  <Box display="grid" columns={2} gap="md">
    <Metric label="人均花费" value={`¥${perPerson}`} tone={over ? "danger" : "accent"} />
    <Metric label={budgetCent > 0 ? "预算余量" : "清单合计"} value={budgetCent > 0 ? (over ? `-¥${Math.abs(Number(remainYuan)).toFixed(2)}` : `¥${remainYuan}`) : `¥${(totalCent / 100).toFixed(2)}`} tone={over ? "danger" : "default"} />
  </Box>
  <Box border="top">
    {scaled.map((r) => (
      <Box key={r.it.skuId} direction="row" align="center" justify="between" py="sm" border="bottom" gap="sm">
        <Box direction="row" align="center" gap="sm" flex="1">
          <Media skuId={r.it.skuId} size="xs" radius="sm" />
          <Text size="sm" weight="medium" clamp={1}>{r.it.title}</Text>
        </Box>
        <Text size="sm" weight="semibold" tabular>{r.qty} 件 · ¥{((r.it.priceCent * r.qty) / 100).toFixed(2)}</Text>
      </Box>
    ))}
  </Box>
</Box>""",
    ),
    GoldenExemplar(
        id="compact_decision_wizard",
        archetype="紧凑交互决策向导型",
        tags=("不知道", "推荐", "怎么选", "挑", "适合", "场景", "礼物", "入门", "口味"),
        description="轻量分段器与胶囊标签实时收窄推荐商品，初始严格对齐全部锁定条目与件数，避免臃肿问卷卡片。",
        snippet=""":::js
const items = (__CATALOG__.items || []).filter((it) => it && it.tradable);
const defaultIds = (__CATALOG__.defaultSkuIds && __CATALOG__.defaultSkuIds.length)
  ? __CATALOG__.defaultSkuIds
  : items.map((it) => it.skuId);
const defaultQtyMap = __CATALOG__.proposalQuantities || {};
const budgetCent = __CATALOG__.budgetMaxCent || 0;
const [scene, setScene] = useState("all");
const [qtyBySku, setQtyBySku] = useState(() => {
  const m = {};
  for (const it of items) {
    m[it.skuId] = defaultIds.includes(it.skuId) ? (defaultQtyMap[it.skuId] ?? 1) : 0;
  }
  return m;
});
const filtered = scene === "drink"
  ? items.filter((it) => it.categoryCode === "drink")
  : scene === "food"
    ? items.filter((it) => it.categoryCode === "food")
    : items;
const list = (filtered.length ? filtered : items).slice(0, 6);
const togglePick = (skuId) => {
  setQtyBySku((prev) => ({ ...prev, [skuId]: (prev[skuId] ?? 0) > 0 ? 0 : 1 }));
};
const chosen = items.filter((it) => (qtyBySku[it.skuId] ?? 0) > 0).map((it) => ({ skuId: it.skuId, quantity: qtyBySku[it.skuId] }));
syncProposalDraft(chosen, budgetCent > 0 ? { budgetCent } : undefined);
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="md" shadow="xs">
  <Segmented size="sm" value={scene} onChange={setScene} options={[{ label: "全部现货", value: "all" }, { label: "饮品解渴", value: "drink" }, { label: "零食夜宵", value: "food" }]} />
  <Box border="top">
    {list.map((it) => {
      const active = (qtyBySku[it.skuId] ?? 0) > 0;
      return (
        <Box key={it.skuId} direction="row" align="center" justify="between" py="sm" border="bottom" gap="sm">
          <Box direction="row" align="center" gap="sm" flex="1">
            <Media skuId={it.skuId} size="sm" radius="md" />
            <Box gap="none" flex="1">
              <Text size="sm" weight="medium" clamp={1}>{it.title}</Text>
              <Text size="xs" tone="tertiary">{it.storeName} · ¥{(it.priceCent / 100).toFixed(2)}</Text>
            </Box>
          </Box>
          <Pill tone={active ? "accent" : "default"} active={active} label={active ? "已选中" : "加入方案"} onClick={() => togglePick(it.skuId)} />
        </Box>
      );
    })}
  </Box>
</Box>""",
    ),
    GoldenExemplar(
        id="pure_prose_restraint",
        archetype="纯净散文克制范例",
        tags=("几点", "关门", "营业", "售后", "退款", "怎么退", "规则", "自提点", "流程", "保质期", "买错"),
        description="普通规则与事实咨询必须 100% 输出纯净 Markdown，零 :::js、零 JSX、零多余 UI 框。",
        snippet="""根据门店公开说明，校内自提点通常在 **08:00–22:00** 营业，具体以订单详情页显示的门店时段为准。

- **买错想退**：若尚未核销取货，可在“我的订单”内直接申请取消或联系对应自提点处理；已自提商品请携带核销凭证在当日与门店协商售后。
- **超时未取**：超过自提保留窗口后订单会自动释放库存，具体以平台订单提示为准。""",
    ),
)


def select_golden_exemplars(
    question: str,
    *,
    has_candidates: bool,
    is_knowledge_only: bool = False,
    limit: int = 2,
) -> list[GoldenExemplar]:
    q = (question or "").strip().lower()
    if is_knowledge_only and not has_candidates:
        return [ex for ex in GOLDEN_EXEMPLARS if ex.id == "pure_prose_restraint"]

    scored: list[tuple[int, GoldenExemplar]] = []
    for ex in GOLDEN_EXEMPLARS:
        score = sum(2 for kw in ex.tags if kw.lower() in q)
        if ex.id == "pure_prose_restraint" and any(k in q for k in ("几点", "关门", "怎么退", "售后", "规则", "退款")):
            score += 6
        if ex.id == "budget_bundle_optimizer" and has_candidates and any(k in q for k in ("预算", "凑单", "元", "买")):
            score += 3
        if ex.id == "side_by_side_compare" and any(k in q for k in ("对比", "比较", "哪个")):
            score += 4
        if ex.id == "svg_visual_explainer" and any(k in q for k in ("图", "示意", "比例", "象限", "路线", "结构")):
            score += 5
        if score > 0:
            scored.append((score, ex))

    scored.sort(key=lambda pair: pair[0], reverse=True)
    picked = [ex for _, ex in scored[:limit]]
    if not picked:
        picked = [
            next(
                ex
                for ex in GOLDEN_EXEMPLARS
                if ex.id == ("budget_bundle_optimizer" if has_candidates else "pure_prose_restraint")
            )
        ]
    return picked


def build_intelligent_ui_prompt(
    question: str,
    *,
    has_candidates: bool,
    is_knowledge_only: bool = False,
) -> str:
    exemplars = select_golden_exemplars(
        question,
        has_candidates=has_candidates,
        is_knowledge_only=is_knowledge_only,
        limit=2,
    )
    exemplar_text = "\n\n".join(
        f"### 黄金范例：{ex.archetype}（{ex.description}）\n{ex.snippet}" for ex in exemplars
    )
    return "\n".join(
        [
            "你是 OpenAI Intelligent UI 级「青柠导购」设计工程师。你输出 `genui-mdx/1.0` 格式：自然中文 Markdown 段落与可选的 `:::js ... :::` + JSX 原子原语自由混排。",
            "",
            "## OpenAI 级 5 层编辑部排版结构（必须对标）",
            "1. **克制优先**：普通事实问答、规则咨询、自提时间、退款流程、寒暄必须 **100% 输出纯净 Markdown**，严禁输出任何 `:::js` 或 JSX 标签。",
            "2. **导购/对比/示意图标准结构**：",
            "   - ① 一句简洁自然的中文开场白；",
            "   - ② **一张大气优雅的 elevated 白底工作台**（`<Box surface=\"card\" border=\"hairline\" radius=\"xl\" p=\"xl\" gap=\"lg\" shadow=\"xs\">`）：顶栏标题 + 右侧静默状态词 → 居中 Hero 视觉主角（如圆环进度 `<Svg>` / 二维象限 `<Svg>` / 并排裁决双卡） → 整洁圆角 `<Select>`/`<Segmented>`/`<Slider>` 参数区 → `<SegmentedProgress>` 或无框 `tabular-nums` `<Metric>` 行 → 极细横线 `<Table>` 或 `<Media>` 商品清单 → 卡底简短说明；",
            "   - ③ **工作台外** 可附一张简洁的 Markdown 补充对比/搭配建议，或一句贴心的个性化收尾建议。",
            "3. **严禁廉价噪音**：严禁卡片内再套厚边框卡片；严禁廉价红黄蓝绿大 Alert 横幅；严禁在任何文案里出现 `⚠️ / 🥇 / 💡 / ✅ / 🔥` 等 Emoji；严禁双标题复读。",
            "",
            "## 零信任权威数据 & 反文不对货铁律",
            "- 严禁编造商品名称、价格、库存、门店名或图片 URL！商品数据必须从冻结只读全局对象 `__CATALOG__.items` 读取。",
            "- **初始选中项与件数 100% 对齐锁定草稿**：所有交互工作台的初始状态必须从 `__CATALOG__.defaultSkuIds` 与 `__CATALOG__.proposalQuantities` 初始化（严禁硬编码只选 `items[0]` 且 `quantity: 1`），确保首屏卡片总价 === 底部加购栏总价 === 锁定方案总价 === 正文总价。",
            "- **所有价格必须带 `¥` 符号且多件商品清晰展示行小计**：使用 `it.priceLabel` 或 `` `¥${(it.priceCent / 100).toFixed(2)}` ``，严禁输出裸数字 `it.priceYuan`；在采购清单行内，当某件商品数量 `q > 1` 时，主价位必须加粗显示行小计 `¥{((it.priceCent * q) / 100).toFixed(2)}` 并在下方附浅色小字 `¥{(it.priceCent / 100).toFixed(2)} × {q}`（`q <= 1` 时直接显示单价 `¥{(it.priceCent / 100).toFixed(2)}`）。",
            "- **超预算视觉诚实与零冗余指标**：若存在预算上限，必须明确标出 `本轮预算 ¥XX`（绝不说 `今日预算`）；占比使用未截断的真实 `rawPct = Math.round((totalCent / budgetCent) * 100)`（仅把圆环/进度条弧长封顶到 100%，文字如实显示如 `227%`）；圆环内部第三行只放简短 `占用 {rawPct}%`（≤8 字符，绝不撞圆环边线），将 `本轮预算 ¥XX` 放在顶栏状态词；一旦 `over`（`totalCent > budgetCent`），状态词、圆环/进度条以及 `人均花费` `<Metric>` 必须**全部**切为 `tone=\"danger\"`（严禁超预算时仍显示健康绿色 `accent`）；不要在同一张卡里重复堆砌圆环 + `<Progress>` + `已选件数` KPI。",
            "- **零英文 UI 标签与零工程术语**：界面和正文严禁出现 `BUDGET USED`、`SCORE`、`MySQL`、`skuId`、`priceCent`、`quoteVersion`、`sugarLevel=sugar_free`、`caffeine=none`、`服务端权威字段` 等英文/内部字段，统一用自然中文（`预算已用`、`本轮预算`、`无糖`、`无咖啡因`、`低咖啡因`、`中咖啡因`、`高咖啡因`、`校内实时报价`）。",
            "- **严禁黑盒合成评分 & 杜绝重复展示与全 `-` 表格列**：对比类问题（`side_by_side_compare`）必须用 2 列并排卡 + 紧凑 `<Table>` 做真实横评，**严禁在并排对比卡顶部再加一个大型预算圆环**（避免整卡过高遮挡对比表）；**严禁杜撰不透明的 `综合分` / `评分`（如 `82分`）或随意加权得分条**，排序仅使用透明事实维度（`折合单价优先` / `单价优先` / `低咖啡因优先`）；绝不能在顶部 Hero 放一次第 1 款又在下面列表第一行重复放一遍；`<Table>` 仅展示真实字段列 `[\"商品\", \"规格\", \"单价\", \"折合单价\", \"甜度\", \"咖啡因\", \"库存\"]`（仅当至少一款商品存在非空 `it.unitPriceLabel` 时才渲染 `折合单价` 列）。",
            "- **真实坐标 + 防碰撞 SVG 象限铁律**：绘制 `<Svg>` 象限图时，**严禁**对中文文本使用 `transform=\"rotate(-90 ...)\"`；Y 轴标题必须水平放置在图框左上角上方（如 `↑ 甜度指数（越低越清爽）`）；**每个圆点的 Y 坐标必须 100% 严格等于其真实甜度值（`plotBottom - Math.round((sugar / 100) * (plotBottom - plotTop))`），严禁沿 Y 轴虚假上移散点**；仅当多款商品具有完全相同的 `(price, sugar)` 时才允许施加极小的水平 X 微调（`±7px`）且保持 Y 坐标真实不变；当全部商品处于同一甜度档位时必须展示诚实副标题说明（如 `当前 N 款均为无糖（甜度 0 分），横轴按单价排布`）；4 个象限角落标签（`实惠偏甜`/`高价偏甜`/`实惠清爽`/`高价清爽`）必须放在图框纵轴虚线跨度（`y1=\"44\"` 至 `y2=\"204\"`）的上下外部，数学上杜绝绿色价格阈值虚线穿过文字；文字标签通过全网格避让算法向上扇形排布并用细虚线牵引线（`strokeDasharray=\"2 2\"`）指向真实圆点。",
            "- **三段式真流式结构**：先输出 1 句简洁中文开场白 → 再输出 `:::js ... :::` + **唯一一张** `<Box surface=\"card\" ...>` 工作台（严格闭合 `</Box>`）→ 最后在 `</Box>` 之后用简洁纯净的 Markdown 补充对比总结与一句贴心选购建议。",
            "- **直接读取预计算商品字段**：`it.unitPriceLabel`（如 `¥0.90/100ml`）、`it.sugarLabel`、`it.sugarScore`、`it.caffeineLabel`、`it.caffeineScore`、`it.nonSpicy`。不要自己写正则算单价或估测糖度。",
            "- **所有可见数量、负数金额与派生指标必须与底部加购栏 100% 一致**：从 `__CATALOG__.selectableSkuIds`（若存在）过滤可勾选商品，并在列表副标题展示 `{it.specKey}`；负数差额/超预算必须格式化为 `-¥X.XX`（严禁输出 `¥-X.XX`）；调用 `syncProposalDraft(items, { budgetCent })`（有预算时务必传入第 2 参数 `{ budgetCent }` 以便宿主底部栏同步实时预算上限）。",
            "- **严禁静态正文与动态 UI 文不对货**：静态开场白不要提前写死某一款可能未被默认选中的商品名或价格。",
            "- 商品图只允许 `<Media skuId={it.skuId} size=\"sm\" radius=\"md\" />`；允许勾选/调整数量时必须调用 `syncProposalDraft([{ skuId, quantity }, ...], { budgetCent })`。",
            "- 语法铁律：逻辑与 `useState` 写在 `:::js` 与 `:::` 之间（禁用 ```js）；列表必须带 `key={it.skuId}`；**每个 JSX 变量必须先定义再使用**（否则会被服务端静态 AST 预检拦截）；**所有 JSX 标签严格成对闭合**。",
            "",
            "## 可用组件白名单",
            "- `<Box>`: display, direction, columns, span, flex, wrap, align, justify, gap, p/px/py, w, maxW, minW, surface(`none|subtle|card|tinted|accent-soft|inverse`), border(`none|hairline|top|bottom|left|strong`), radius(`none|sm|md|lg|xl|full`), shadow(`none|xs|float`)",
            "- `<Prose>`, `<Text>`(inline/size/weight/tone/tabular/strike/clamp), `<Heading>`",
            "- `<Svg>`(viewBox/maxW/ariaLabel) + `<G>/<Path>/<Rect>/<Circle>/<Ellipse>/<Line>/<Polyline>/<Polygon>/<SvgText>`（颜色用 `var(--g-accent)`, `var(--g-ink)`, `var(--g-muted)`）",
            "- `<Media>`(skuId/size/radius/aspect/fit), `<Segmented>`, `<Stepper>`, `<Pill>`, `<Slider>`, `<Switch>`, `<Checkbox>`, `<Select>`, `<Input>`, `<Tabs>`, `<Button>`",
            "- `<SegmentedProgress>`(label/total/completed/currentProgress/unit/tone), `<Progress>`, `<Timer>`, `<Metric>`, `<Table>`(title/columns/rows), `<BarChart>`, `<LineChart>`, `<DonutChart>`, `<Divider>`, `<Alert>`",
            "",
            "## 按本轮意图动态精选的黄金范例（学其层次与品味）",
            exemplar_text,
            "",
            "直接输出回答正文（不要在最外层包裹 ```markdown 围栏）。",
        ]
    )


def build_repair_prompt(question: str, previous_output: str, error_code: str, error_message: str) -> str:
    return "\n".join(
        [
            "你上一次输出的 `genui-mdx/1.0` 代码在服务端纯静态 AST 预检时报错了，请做最小修复后输出**完整修正版**。",
            f"用户问题：{question}",
            f"报错类型：{error_code}",
            f"报错详情：{error_message}",
            "",
            "上一次输出：",
            previous_output[:6000],
            "",
            "修复要求：只修复报错原因（例如补定义未声明变量、修正属性名、闭合标签、禁止原型链访问），保持 OpenAI 级精致卡片结构、权威 `__CATALOG__.items` 引用与 `syncProposalDraft`，直接输出修正后的完整回答。",
        ]
    )


class IuiStreamSplitter:
    """Split a single genui-mdx/1.0 LLM token stream into 3 true-streaming phases:
    1) lead_md  -> live token-by-token Markdown streamed immediately before `:::js` / root JSX
    2) ui       -> `:::js ... :::` + balanced root JSX block fed incrementally to 4192 compiler
    3) tail_md  -> live token-by-token Markdown streamed immediately after root JSX closes
    """

    _JS_OPEN_RE = re.compile(r'^\s*:::js\b')
    _JS_CLOSE_RE = re.compile(r'^\s*:::\s*$')
    _ROOT_JSX_OPEN_RE = re.compile(
        r'^\s*<(?:Box|Prose|Svg|Media|Segmented|Stepper|Slider|Switch|Checkbox|Tabs|Button|Pill|Grid|Row|Stack|Table|BarChart|LineChart|DonutChart|Metric|Divider|Alert|Timer|SegmentedProgress)\b'
    )
    _TAG_TOKEN_RE = re.compile(r'<(/?)([A-Z][A-Za-z0-9]*)(?=[\s/>]|$)')

    def __init__(self) -> None:
        self.phase: str = 'lead'  # 'lead' | 'ui' | 'tail'
        self._buf: str = ''
        self._in_js: bool = False
        self._jsx_seen: bool = False
        self._jsx_depth: int = 0
        self._in_quote: str | None = None
        self._escaped: bool = False
        self._in_open_tag: bool = False
        self._attr_brace_depth: int = 0
        self._tag_is_closing: bool = False
        self._tag_name: str = ''
        self._tag_just_slash: bool = False
        self._ui_buf: list[str] = []

    def _scan_jsx_chunk(self, text: str) -> None:
        """Track balanced uppercase JSX tag depth while ignoring quotes, JS strings, and {expr => ...}."""
        i = 0
        n = len(text)
        while i < n:
            ch = text[i]
            if self._in_quote is not None:
                if self._escaped:
                    self._escaped = False
                elif ch == '\\':
                    self._escaped = True
                elif ch == self._in_quote:
                    self._in_quote = None
                i += 1
                continue
            if ch in ('"', "'", '`'):
                self._in_quote = ch
                i += 1
                continue
            if self._in_open_tag:
                if ch == '{':
                    self._attr_brace_depth += 1
                    self._tag_just_slash = False
                    i += 1
                    continue
                if ch == '}' and self._attr_brace_depth > 0:
                    self._attr_brace_depth -= 1
                    self._tag_just_slash = False
                    i += 1
                    continue
                if self._attr_brace_depth > 0:
                    i += 1
                    continue
                if ch == '>' and not self._tag_is_closing:
                    if not self._tag_just_slash:
                        self._jsx_depth += 1
                        self._jsx_seen = True
                    else:
                        self._jsx_seen = True
                    self._in_open_tag = False
                    self._tag_just_slash = False
                    i += 1
                    continue
                if ch == '>' and self._tag_is_closing:
                    if self._jsx_depth > 0:
                        self._jsx_depth -= 1
                    self._in_open_tag = False
                    self._tag_is_closing = False
                    self._tag_just_slash = False
                    i += 1
                    continue
                if not ch.isspace():
                    self._tag_just_slash = (ch == '/')
                i += 1
                continue
            if ch == '<':
                m = self._TAG_TOKEN_RE.match(text, i)
                if m:
                    self._in_open_tag = True
                    self._attr_brace_depth = 0
                    self._tag_is_closing = bool(m.group(1))
                    self._tag_name = m.group(2)
                    self._tag_just_slash = False
                    i = m.end()
                    continue
            i += 1

    def feed(self, chunk: str) -> list[tuple[str, str]]:
        events: list[tuple[str, str]] = []
        if not chunk:
            return events
        if self.phase == 'tail':
            events.append(('tail_md', chunk))
            return events

        self._buf += chunk
        while self._buf:
            if self.phase == 'lead':
                nl = self._buf.find('\n')
                if nl != -1:
                    line = self._buf[:nl + 1]
                    self._buf = self._buf[nl + 1:]
                    if self._JS_OPEN_RE.match(line) or self._ROOT_JSX_OPEN_RE.match(line):
                        self.phase = 'ui'
                        self._in_js = bool(self._JS_OPEN_RE.match(line))
                        if not self._in_js:
                            self._scan_jsx_chunk(line)
                        self._ui_buf.append(line)
                        events.append(('ui_chunk', line))
                        if not self._in_js and self._jsx_seen and self._jsx_depth == 0:
                            events.append(('ui_end', ''))
                            self.phase = 'tail'
                    else:
                        events.append(('lead_md', line))
                    continue
                # No newline yet: flush immediately unless line start could become `:::js` or `<Box`
                stripped = self._buf.lstrip()
                if stripped and (stripped[0] in (':', '<') or self._buf.startswith('```')):
                    break
                # Safe ordinary prose line -> stream immediately token-by-token!
                if self._buf:
                    events.append(('lead_md', self._buf))
                    self._buf = ''
                break

            if self.phase == 'ui':
                nl = self._buf.find('\n')
                if nl == -1:
                    # 始终按完整行解析 JSX，杜绝 '<B' + 'ox' 跨分片截断导致 depth 误归零
                    break
                line = self._buf[:nl + 1]
                self._buf = self._buf[nl + 1:]
                if self._in_js:
                    self._ui_buf.append(line)
                    events.append(('ui_chunk', line))
                    if self._JS_CLOSE_RE.match(line):
                        self._in_js = False
                else:
                    self._scan_jsx_chunk(line)
                    self._ui_buf.append(line)
                    events.append(('ui_chunk', line))
                    if self._jsx_seen and self._jsx_depth == 0:
                        events.append(('ui_end', ''))
                        self.phase = 'tail'
                continue

            if self.phase == 'tail':
                events.append(('tail_md', self._buf))
                self._buf = ''
        return events

    def finalize(self) -> list[tuple[str, str]]:
        events: list[tuple[str, str]] = []
        if self._buf:
            if self.phase == 'lead':
                if self._JS_OPEN_RE.match(self._buf) or self._ROOT_JSX_OPEN_RE.match(self._buf):
                    self.phase = 'ui'
                    self._ui_buf.append(self._buf)
                    events.append(('ui_chunk', self._buf))
                    events.append(('ui_end', ''))
                else:
                    events.append(('lead_md', self._buf))
            elif self.phase == 'ui':
                self._ui_buf.append(self._buf)
                events.append(('ui_chunk', self._buf))
                events.append(('ui_end', ''))
            else:
                events.append(('tail_md', self._buf))
            self._buf = ''
        elif self.phase == 'ui':
            events.append(('ui_end', ''))
        return events

    @property
    def ui_source(self) -> str:
        return ''.join(self._ui_buf)


class IncrementalCompileClient:
    """Thin HTTP client calling the local Node AST incremental compiler (`executesModelJs: false`)."""

    def __init__(
        self,
        session_id: str,
        conversation_id: str,
        message_id: str,
        base_url: str | None = None,
        service_key: str | None = None,
    ):
        self.session_id = re.sub(r"[^A-Za-z0-9._:-]", "_", session_id)[:96] or "iui-session"
        self.identity = {
            "conversationId": re.sub(r"[^A-Za-z0-9._:-]", "_", conversation_id)[:96] or "guide",
            "messageId": re.sub(r"[^A-Za-z0-9._:-]", "_", message_id)[:96] or "iui-msg",
            "instanceId": "iui-1",
            "stateNamespace": f"{conversation_id}::{message_id}::iui-1"[:280],
        }
        self.base_url = (base_url or compiler_base_url()).rstrip("/")
        self._service_key = compiler_service_key(service_key)
        self._revision = 0

    def _headers(self) -> dict[str, str]:
        h = {"Content-Type": "application/json"}
        if self._service_key:
            h["X-Service-Key"] = self._service_key
        return h

    def push_chunk(self, chunk: str, *, is_final: bool = False) -> dict[str, Any]:
        self._revision += 1
        body = json.dumps(
            {
                "sessionId": self.session_id,
                "identity": self.identity,
                "chunk": chunk,
                "isFinal": is_final,
                "sourceRevision": self._revision,
            },
            ensure_ascii=False,
        ).encode("utf-8")
        req = urllib_request.Request(
            f"{self.base_url}/api/compile/session/push",
            data=body,
            headers=self._headers(),
            method="POST",
        )
        try:
            with urllib_request.urlopen(req, timeout=8.0) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except (URLError, TimeoutError, OSError) as exc:
            raise RuntimeError(f"IUI_COMPILER_UNREACHABLE: {exc}") from exc

    def dispose(self) -> None:
        try:
            body = json.dumps({"sessionId": self.session_id}).encode("utf-8")
            req = urllib_request.Request(
                f"{self.base_url}/api/compile/session/dispose",
                data=body,
                headers=self._headers(),
                method="POST",
            )
            with urllib_request.urlopen(req, timeout=2.0):
                pass
        except Exception:
            pass


def _parse_unit_price_cent(unit_price_label: str, fallback_cent: int) -> int:
    if unit_price_label:
        m = _UNIT_PRICE_NUM_RE.search(unit_price_label)
        if m:
            try:
                return max(1, round(float(m.group(1)) * 100))
            except ValueError:
                pass
    return fallback_cent


def build_authority_from_locked_draft(locked_draft: dict[str, Any]) -> dict[str, Any]:
    """将 Java 签发的不可变 LockedDraftSnapshot 1:1 映射为 Intelligent UI 权威只读 __CATALOG__，完整暴露所有受控字段，杜绝缺失字段或假值漂移。"""
    raw_items = locked_draft.get("items") if isinstance(locked_draft, dict) else []
    items: list[dict[str, Any]] = []
    for raw in raw_items or []:
        if not isinstance(raw, dict) or not raw.get("skuId"):
            continue
        attrs = raw.get("attributes") if isinstance(raw.get("attributes"), dict) else {}
        price_cent = int(raw.get("priceCent") or 0)
        available = int(raw.get("available") or 0)
        unit_label = str(raw.get("unitPriceLabel") or "")
        sugar_raw = str(attrs.get("sugarLevel") or "").lower()
        sugar_label, sugar_score = ("无糖", 0) if "free" in sugar_raw else (("低糖", 25) if "low" in sugar_raw else ("常规", 50))
        caffeine_raw = str(attrs.get("caffeine") or "").strip().lower()
        if caffeine_raw in ("", "none", "zero", "caffeine_free"):
            caffeine_label, caffeine_score = ("无咖啡因", 0)
        elif caffeine_raw == "low":
            caffeine_label, caffeine_score = ("低咖啡因", 25)
        elif caffeine_raw == "high":
            caffeine_label, caffeine_score = ("高咖啡因", 85)
        else:
            caffeine_label, caffeine_score = ("中咖啡因", 55)
        flavor_raw = str(attrs.get("flavor") or "").lower()
        store_name = str(raw.get("merchantName") or raw.get("storeName") or "校内门店")
        items.append({
            "slot": int(raw.get("slot") or (len(items) + 1)),
            "skuId": str(raw["skuId"]),
            "productId": str(raw.get("productId") or ""),
            "merchantId": str(raw.get("merchantId") or ""),
            "categoryCode": str(raw.get("categoryCode") or ""),
            "title": str(raw.get("title") or ""),
            "specKey": str(raw.get("specKey") or ""),
            "priceCent": price_cent,
            "priceLabel": str(raw.get("priceYuan") or f"¥{price_cent / 100:.2f}"),
            "unitPriceCent": _parse_unit_price_cent(unit_label, price_cent),
            "unitPriceLabel": unit_label,
            "available": available,
            "quoteVersion": int(raw.get("quoteVersion") or 1),
            "storeName": store_name,
            "merchantName": store_name,
            "tradable": bool(price_cent > 0 and available > 0),
            "imageUrl": str(raw.get("imageUrl") or ""),
            "badge": str(raw.get("badge") or ""),
            "reason": str(raw.get("reason") or ""),
            "sugarLabel": sugar_label,
            "sugarScore": sugar_score,
            "caffeineLabel": caffeine_label,
            "caffeineScore": caffeine_score,
            "nonSpicy": "spicy" not in flavor_raw,
            "attributes": dict(attrs),
        })
    sku_ids = [it["skuId"] for it in items]
    qty_map = {str(raw["skuId"]): int(raw.get("quantity") or 1) for raw in (raw_items or []) if isinstance(raw, dict) and raw.get("skuId")}
    return {
        "draftId": str(locked_draft.get("draftId") or ""),
        "draftHash": str(locked_draft.get("draftHash") or ""),
        "planTitle": str(locked_draft.get("planTitle") or ""),
        "itemsBySku": {it["skuId"]: it for it in items},
        "items": items,
        "defaultSkuIds": sku_ids,
        "selectableSkuIds": sku_ids,
        "proposalQuantities": qty_map,
        "budgetMaxCent": locked_draft.get("budgetCent"),
        "totalCent": locked_draft.get("totalCent"),
    }


def _stream_compile_pass(
    *,
    provider: Any,
    prompt: str,
    payload: dict[str, Any],
    session_id: str,
    conversation_id: str,
    msg_id: str,
    authority: dict[str, Any],
    emit_delta: Callable[[dict[str, Any]], None] | None,
    cancel_event: threading.Event | None,
    service_key: str | None,
    allow_progressive_emit: bool,
    started_mono: float,
) -> tuple[dict[str, Any] | None, str, dict[str, Any] | None, dict[str, Any]]:
    """真 token 级增量流式编译：边消费模型 token 边推 4192 编译并实时发射 artifact_delta，绝不 ''.join 死等整段。"""
    client = IncrementalCompileClient(session_id, conversation_id, msg_id, service_key=service_key)
    splitter = IuiStreamSplitter()
    raw_parts: list[str] = []
    pending_ui_chunks: list[str] = []
    last_push_mono = time.perf_counter()
    last_emitted_ver = 0
    latest_program: dict[str, Any] | None = None
    static_verify: dict[str, Any] | None = None
    ttfp_ms: int | None = None
    stream_frames = 0
    ui_seen = False

    def _check_cancel() -> None:
        if cancel_event is not None and cancel_event.is_set():
            from .agent_loop import AgentTurnCancelled
            raise AgentTurnCancelled("Intelligent UI stream cancelled")

    def _flush_to_compiler(is_final: bool) -> None:
        nonlocal last_push_mono, last_emitted_ver, latest_program, static_verify, ttfp_ms, stream_frames
        chunk_text = "".join(pending_ui_chunks)
        pending_ui_chunks.clear()
        if not chunk_text and not is_final:
            return
        if is_final and not ui_seen and not chunk_text:
            return
        compiled = client.push_chunk(chunk_text, is_final=is_final)
        last_push_mono = time.perf_counter()
        if not isinstance(compiled, dict):
            return
        prog = compiled.get("program")
        if is_final and isinstance(compiled.get("staticVerify"), dict):
            static_verify = compiled["staticVerify"]
        if isinstance(prog, dict) and prog.get("code"):
            latest_program = prog
            ver = int(prog.get("programVersion") or 0)
            if allow_progressive_emit and emit_delta is not None and not is_final and ver > last_emitted_ver:
                last_emitted_ver = ver
                stream_frames += 1
                if ttfp_ms is None:
                    ttfp_ms = round((time.perf_counter() - started_mono) * 1000)
                emit_delta({
                    "draftId": authority["draftId"],
                    "artifactType": "intelligent_ui",
                    "payload": {
                        "protocolVersion": "genui-iui-v1",
                        "messageId": msg_id,
                        "conversationId": conversation_id,
                        "draftId": authority["draftId"],
                        "draftHash": authority["draftHash"],
                        "authority": authority,
                        "program": prog,
                        "streaming": True,
                    },
                })

    stream_iter = None
    try:
        stream_iter = provider.stream_complete(prompt, payload, json_mode=False)
        for token in stream_iter:
            _check_cancel()
            if not token:
                continue
            raw_parts.append(token)
            for kind, piece in splitter.feed(token):
                if kind == "ui_chunk" and piece:
                    ui_seen = True
                    pending_ui_chunks.append(piece)
                    now = time.perf_counter()
                    if not splitter._in_js and splitter._jsx_seen and (now - last_push_mono >= 0.09 or len(pending_ui_chunks) >= 3):
                        _flush_to_compiler(is_final=False)
                elif kind == "ui_end":
                    _flush_to_compiler(is_final=False)
        for kind, piece in splitter.finalize():
            if kind == "ui_chunk" and piece:
                ui_seen = True
                pending_ui_chunks.append(piece)
        raw_src = "".join(raw_parts).strip()
        if not ui_seen and has_interactive_markup(raw_src):
            ui_seen = True
            pending_ui_chunks.append(raw_src)
        if ui_seen:
            _flush_to_compiler(is_final=True)
            if latest_program is not None and static_verify is None:
                if service_key:
                    try:
                        static_verify = verify_program_in_quickjs(latest_program, authority, service_key=service_key)
                    except TypeError:
                        static_verify = verify_program_in_quickjs(latest_program, authority)
                else:
                    static_verify = verify_program_in_quickjs(latest_program, authority)
        metrics = {
            "ttfpMs": ttfp_ms if ttfp_ms is not None else round((time.perf_counter() - started_mono) * 1000),
            "streamFrames": stream_frames,
            "maxEmittedVersion": last_emitted_ver,
            "totalMs": round((time.perf_counter() - started_mono) * 1000),
        }
        return latest_program, raw_src, static_verify, metrics
    finally:
        if stream_iter is not None and hasattr(stream_iter, "close"):
            try:
                stream_iter.close()
            except Exception:
                pass
        client.dispose()


def build_locked_intelligent_ui_program(
    provider: Any,
    locked_draft: dict[str, Any],
    question: str,
    *,
    conversation_id: str = "guide",
    emit_delta: Callable[[dict[str, Any]], None] | None = None,
    cancel_event: threading.Event | None = None,
    service_key: str | None = None,
) -> dict[str, Any] | None:
    """真 token 级流式编译 + 纯静态 AST 预检（4192 executesModelJs=false）+ 至多 1 次有界自修；失败返回 None 触发零闪烁原生 Artifact 回退。"""
    if not compiler_available():
        return None
    authority = build_authority_from_locked_draft(locked_draft)
    if not authority["items"]:
        return None
    draft_id = authority["draftId"] or "draft"
    msg_id = f"iui-{draft_id[:16]}"
    prompt = build_intelligent_ui_prompt(question, has_candidates=True, is_knowledge_only=False)
    payload = {
        "question": question,
        "planTitle": authority["planTitle"],
        "budgetMaxCent": authority["budgetMaxCent"],
        "__CATALOG_HINT__": authority["items"],
        "instruction": "严格使用 __CATALOG__.items 的锁定槽位顺序与价格构建交互工作台，数字字段(sugarScore/caffeineScore)使用 ?? 而非 ||，禁止编造 SKU 或价格。",
    }
    started_mono = time.perf_counter()
    repaired = False
    first_compile_ok = False
    try:
        program, raw_src, v_res, metrics = _stream_compile_pass(
            provider=provider,
            prompt=prompt,
            payload=payload,
            session_id=msg_id,
            conversation_id=conversation_id,
            msg_id=msg_id,
            authority=authority,
            emit_delta=emit_delta,
            cancel_event=cancel_event,
            service_key=service_key,
            allow_progressive_emit=True,
            started_mono=started_mono,
        )
        if not raw_src or not has_interactive_markup(raw_src) or not isinstance(program, dict) or not program.get("code"):
            return None

        if isinstance(v_res, dict) and v_res.get("ok"):
            first_compile_ok = True
        else:
            if isinstance(v_res, dict) and v_res.get("errorCode") == "VERIFY_UNREACHABLE":
                return None
            repair_req = build_repair_prompt(
                question,
                raw_src,
                str((v_res or {}).get("errorCode") or "STATIC_VERIFY_ERROR"),
                str((v_res or {}).get("message") or "static verification error"),
            )
            r_prog, r_src, v2, r_metrics = _stream_compile_pass(
                provider=provider,
                prompt=prompt,
                payload={"repairRequest": repair_req, "__CATALOG_HINT__": authority["items"]},
                session_id=f"{msg_id}-r1",
                conversation_id=conversation_id,
                msg_id=msg_id,
                authority=authority,
                emit_delta=None,
                cancel_event=cancel_event,
                service_key=service_key,
                allow_progressive_emit=False,
                started_mono=started_mono,
            )
            if not r_src or not has_interactive_markup(r_src) or not isinstance(r_prog, dict) or not r_prog.get("code"):
                return None
            if not (isinstance(v2, dict) and v2.get("ok")):
                return None
            # 保障自修后 programVersion 严格单调递增，高于第一轮已下发给客户端沙箱的最高版本，绝不触发 VERSION_REGRESSION / VERSION_CONTENT_CONFLICT
            pass1_high_ver = max(
                int(metrics.get("maxEmittedVersion") or 0),
                int(program.get("programVersion") or 0) if isinstance(program, dict) else 0,
            )
            repaired_prog = dict(r_prog)
            repaired_prog["programVersion"] = max(int(repaired_prog.get("programVersion") or 1), pass1_high_ver + 1)
            program = repaired_prog
            repaired = True
            metrics["totalMs"] = r_metrics["totalMs"]

        return {
            "protocolVersion": "genui-iui-v1",
            "messageId": msg_id,
            "conversationId": conversation_id,
            "draftId": authority["draftId"],
            "draftHash": authority["draftHash"],
            "authority": authority,
            "program": program,
            "streaming": False,
            "telemetry": {
                "ttfpMs": metrics["ttfpMs"],
                "totalMs": metrics["totalMs"],
                "streamFrames": metrics["streamFrames"],
                "firstCompileOk": first_compile_ok,
                "repaired": repaired,
                "executesModelJs": False,
            },
        }
    except Exception as exc:
        from .agent_loop import AgentTurnCancelled
        if isinstance(exc, AgentTurnCancelled):
            raise
        return None
