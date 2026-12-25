"""OpenAI Intelligent UI–parity prompt contract, 6 elevated editorial Golden Exemplars,
QuickJS dry-run preflight verifier, and incremental compile bridge.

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
- Every generated `ProgramUpdate` can be dry-run verified inside ephemeral QuickJS-NG WASM
  (`/api/compile/session/verify`) BEFORE reaching the browser so typos like `x is not defined`
  trigger bounded 1-shot Self-Repair instead of showing degraded errors to the user.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import os
import re
from typing import Any
from urllib import request as urllib_request
from urllib.error import URLError

_DEFAULT_COMPILER_URL = "http://127.0.0.1:4192"
_JSX_OR_JS_MARKER_RE = re.compile(
    r"(?:^|\n)\s*:::js\b|<(?:Box|Prose|Svg|Media|Segmented|Stepper|Slider|Switch|Checkbox|Tabs|Button|Pill|Grid|Row|Stack|Table|BarChart|LineChart|DonutChart|Metric|Divider|Alert|Timer|SegmentedProgress|box|prose|svg|media|segmented|stepper|slider|switch|checkbox|button|pill)\b",
    re.MULTILINE,
)


def is_intelligent_ui_enabled() -> bool:
    raw = os.getenv("INTELLIGENT_UI_ENABLED", "true").strip().lower()
    return raw not in ("0", "false", "no", "off")


def compiler_base_url() -> str:
    return (os.getenv("IUI_COMPILER_URL", _DEFAULT_COMPILER_URL) or _DEFAULT_COMPILER_URL).rstrip("/")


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
    timeout_sec: float = 4.0,
) -> dict[str, Any]:
    """Dry-run compiled ProgramUpdate inside an ephemeral QuickJS-NG WASM isolate on 4192."""
    url = f"{(base_url or compiler_base_url()).rstrip('/')}/api/compile/session/verify"
    payload = {"program": program}
    if authority is not None:
        payload["authority"] = authority
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib_request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json"},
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
        description="单张 elevated 白底工作台：顶栏标题+静默状态 → 居中预算进度圆环 Hero → 紧凑胶囊设置 → 分段计划条 + 无框 Metric → 极细表格商品清单 → 卡外推荐组合说明。",
        snippet="""给你搭了一个可直接调参的宿舍采购工作台，预算上限、人数、同店筛选和每件数量都会实时联动底部加购栏。

:::js
const allItems = (__CATALOG__.items || []).filter((it) => it && it.tradable);
const defaultIds = __CATALOG__.defaultSkuIds || [];
const defaultQtyMap = __CATALOG__.proposalQuantities || {};
const initBudget = __CATALOG__.budgetMaxCent ? Math.round(__CATALOG__.budgetMaxCent / 100) : 120;
const [budget, setBudget] = useState(initBudget);
const [people, setPeople] = useState(6);
const [sameStore, setSameStore] = useState(false);
const [qtyBySku, setQtyBySku] = useState(() => {
  const m = {};
  for (const it of allItems) {
    m[it.skuId] = defaultIds.includes(it.skuId) ? (defaultQtyMap[it.skuId] || 1) : 0;
  }
  return m;
});
  const topStore = (allItems[0] && allItems[0].merchantId) || "";
  const selectableSet = new Set(__CATALOG__.selectableSkuIds || allItems.map((it) => it.skuId));
  const visible = (sameStore && topStore ? allItems.filter((it) => it.merchantId === topStore) : allItems).filter((it) => selectableSet.has(it.skuId));
const chosen = visible.filter((it) => (qtyBySku[it.skuId] || 0) > 0).map((it) => ({ skuId: it.skuId, quantity: qtyBySku[it.skuId], it }));
const totalCent = chosen.reduce((s, r) => s + r.it.priceCent * r.quantity, 0);
const budgetCent = budget * 100;
const pct = budgetCent > 0 ? Math.min(100, Math.round((totalCent / budgetCent) * 100)) : 0;
const over = totalCent > budgetCent;
const remainYuan = ((budgetCent - totalCent) / 100).toFixed(2);
const perPerson = (totalCent / 100 / Math.max(1, people)).toFixed(2);
const totalQty = chosen.reduce((s, r) => s + r.quantity, 0);
const ringR = 56;
const ringC = 2 * Math.PI * ringR;
const ringDash = Math.round((Math.min(100, pct) / 100) * ringC);
const setItemQty = (skuId, q) => {
  setQtyBySku((prev) => ({ ...prev, [skuId]: Math.max(0, Math.min(20, q)) }));
};
syncProposalDraft(chosen.map((r) => ({ skuId: r.skuId, quantity: r.quantity })));
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Box direction="row" align="center" justify="between">
    <Text size="md" weight="semibold">宿舍采购工作台</Text>
    <Text size="xs" tone={over ? "danger" : "tertiary"}>{over ? "已超预算" : "预算内"}</Text>
  </Box>

  <Box align="center" gap="xs" py="sm">
    <Svg viewBox="0 0 160 160" maxW={160} ariaLabel="预算使用圆环">
      <Circle cx="80" cy="80" r={ringR} fill="none" stroke="rgba(15,23,42,0.08)" strokeWidth="9" />
      <Circle cx="80" cy="80" r={ringR} fill="none" stroke={over ? "#dc2626" : "var(--g-accent)"} strokeWidth="9" strokeLinecap="round" strokeDasharray={`${ringDash} ${Math.round(ringC)}`} transform="rotate(-90 80 80)" />
      <SvgText x="80" y="64" textAnchor="middle" fontSize="9.5" fill="var(--g-muted)">BUDGET USED</SvgText>
      <SvgText x="80" y="88" textAnchor="middle" fontSize="24" fontWeight="700" fill="var(--g-ink)">¥{(totalCent / 100).toFixed(0)}</SvgText>
      <SvgText x="80" y="106" textAnchor="middle" fontSize="10.5" fill="var(--g-muted)">已用 {pct}% · 剩余 ¥{remainYuan}</SvgText>
    </Svg>
  </Box>

  <Box display="grid" columns={3} gap="md" border="top" py="md">
    <Select label="同行人数" value={String(people)} onChange={(v) => setPeople(Number(v) || 6)} options={[{ label: "2 人", value: "2" }, { label: "4 人", value: "4" }, { label: "6 人", value: "6" }, { label: "8 人", value: "8" }]} />
    <Select label="预算上限" value={String(budget)} onChange={(v) => setBudget(Number(v) || initBudget)} options={[{ label: "60 元", value: "60" }, { label: "100 元", value: "100" }, { label: "120 元", value: "120" }, { label: "160 元", value: "160" }]} />
    <Switch label="仅同店自提" checked={sameStore} onChange={setSameStore} />
  </Box>

  <Progress label="预算占用进度" value={pct} max={100} tone={over ? "danger" : "accent"} />

  <Box display="grid" columns={3} gap="md">
    <Metric label="人均花费" value={`¥${perPerson}`} tone="accent" />
    <Metric label="已选件数" value={`${totalQty} 件`} />
    <Metric label="剩余额度" value={over ? `-¥${Math.abs(Number(remainYuan)).toFixed(2)}` : `¥${remainYuan}`} tone={over ? "danger" : "default"} />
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
            <Text size="sm" weight="semibold" tabular>¥{(it.priceCent / 100).toFixed(2)}</Text>
            <Stepper size="sm" value={q} min={0} max={Math.min(20, it.available || 10)} onChange={(val) => setItemQty(it.skuId, val)} />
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
        description="elevated 白底对比工作台：偏好分段器 → 2列并排裁决卡（绝不重复展示同一款 Hero+列表；含 ¥ 价格、预计算单升价、糖度/咖啡因徽章）→ 极细横排对比表 → 一键改选加购，工作台外可附 Markdown 总结建议。",
        snippet="""已基于校内现货的真实报价与预计算糖度/咖啡因标签整理好并排对比，切换侧重点可实时重排。

:::js
const items = (__CATALOG__.items || []).filter((it) => it && it.tradable).slice(0, 4);
const [priority, setPriority] = useState("balanced");
const [pickedSku, setPickedSku] = useState(items[0] ? items[0].skuId : "");
const scored = items.map((it) => {
  const yuan = it.priceCent / 100;
  const priceScore = Math.max(25, Math.min(100, Math.round(110 - yuan * 4.5)));
  const lowSugarScore = 100 - (it.sugarScore || 50);
  const caffScore = it.caffeineScore || 0;
  const score = priority === "price" ? priceScore : priority === "sugar" ? lowSugarScore : Math.round(priceScore * 0.4 + lowSugarScore * 0.35 + caffScore * 0.25);
  return { it, yuan, priceLabel: it.priceLabel || `¥${yuan.toFixed(2)}`, priceScore, lowSugarScore, caffScore, score };
}).sort((a, b) => (b.score - a.score) || ((a.it.unitPriceCent || a.it.priceCent) - (b.it.unitPriceCent || b.it.priceCent)));
if (pickedSku) syncProposalDraft([{ skuId: pickedSku, quantity: 1 }]);
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Box direction="row" align="center" justify="between" wrap gap="sm">
    <Text size="md" weight="semibold">饮品权衡工作台</Text>
    <Segmented size="sm" value={priority} onChange={setPriority} options={[{ label: "综合权衡", value: "balanced" }, { label: "性价比优先", value: "price" }, { label: "控糖优先", value: "sugar" }]} />
  </Box>

  <Box display="grid" columns={2} gap="md">
    {scored.slice(0, 2).map((row, idx) => (
      <Box key={row.it.skuId} surface={idx === 0 ? "accent-soft" : "subtle"} radius="lg" p="lg" gap="sm">
        <Box direction="row" align="center" gap="md">
          <Media skuId={row.it.skuId} size="md" radius="md" />
          <Box gap="xs" flex="1">
            <Box direction="row" align="center" justify="between" gap="xs">
              <Text size="sm" weight="semibold" clamp={1}>{row.it.title}</Text>
              {idx === 0 && <Pill tone="accent" label="当前首选" />}
            </Box>
            <Text size="xs" tone="tertiary">{row.it.specKey}</Text>
            <Box direction="row" align="baseline" gap="sm">
              <Text size="lg" weight="bold" tabular>{row.priceLabel}</Text>
              {row.it.unitPriceLabel && <Text size="xs" tone="secondary" tabular>{row.it.unitPriceLabel}</Text>}
            </Box>
          </Box>
        </Box>
        <Svg viewBox="0 0 220 12" ariaLabel="综合匹配得分条">
          <Rect x="0" y="3" width="220" height="6" rx="3" fill="rgba(15,23,42,0.08)" />
          <Rect x="0" y="3" width={Math.max(16, Math.round(row.score * 2.2))} height="6" rx="3" fill={idx === 0 ? "var(--g-accent)" : "var(--g-ink)"} />
        </Svg>
        <Box direction="row" align="center" justify="between" gap="xs" wrap>
          <Box direction="row" align="center" gap="xs" wrap>
            <Pill label={row.it.sugarLabel || "常规"} />
            <Pill label={row.it.caffeineLabel || "无咖啡因"} />
          </Box>
          <Button size="sm" variant={row.it.skuId === pickedSku ? "primary" : "ghost"} label={row.it.skuId === pickedSku ? "已选中" : "选这款"} onClick={() => setPickedSku(row.it.skuId)} />
        </Box>
      </Box>
    ))}
  </Box>

  <Table
    title="全部候选参数一览"
    columns={["商品", "规格", "单价", "折合单价", "甜度", "咖啡因", "评分"]}
    rows={scored.map((r) => [r.it.title, r.it.specKey || "-", r.priceLabel, r.it.unitPriceLabel || "-", r.it.sugarLabel || "-", r.it.caffeineLabel || "-", String(r.score)])}
  />

  <Text size="xs" tone="tertiary">折合单价基于规格自动计算，确认加购时会再次核验实时库存与价格。</Text>
</Box>

### 选购小结

- **性价比优先**：看表格里的“折合单价”列，大规格/整提装通常每升更划算。
- **控糖熬夜**：优先选标有“无糖/0糖”的款式，确认加入购物车前可随时点击卡片右上角切换。""",
    ),
    GoldenExemplar(
        id="svg_visual_explainer",
        archetype="OpenAI 级 SVG 象限示意图工作台",
        tags=("图", "示意", "比例", "分布", "坐标", "象限", "咖啡因", "糖度", "自提", "距离", "步行", "构成", "结构", "预算占比"),
        description="elevated 白底象限图工作台：单价/甜度双滑杆在上方且初始覆盖全部最大值 → 居中高清 <Svg> 散点象限（含真实标注与阈值虚线）→ 无框命中统计 → 点击圆点切换推荐。",
        snippet="""用二维价格 × 甜度象限把校内现货拉开，拖动上方任一滑杆即可实时框选出你心里的理想区间。

:::js
const items = (__CATALOG__.items || []).filter((it) => it && it.tradable).slice(0, 8);
const maxPrice = Math.max(15, ...items.map((it) => Math.ceil(it.priceCent / 100)));
const [priceCap, setPriceCap] = useState(maxPrice);
const [sugarCap, setSugarCap] = useState(100);
const [pickedSku, setPickedSku] = useState(items[0] ? items[0].skuId : "");
const pts = items.map((it) => {
  const yuan = it.priceCent / 100;
  const sugar = it.sugarScore || 42;
  const x = 48 + Math.round((yuan / maxPrice) * 310);
  const y = 178 - Math.round((sugar / 100) * 140);
  const matched = yuan <= priceCap && sugar <= sugarCap;
  return { it, yuan, sugar, x, y, matched };
});
const matchedCount = pts.filter((p) => p.matched).length;
const budgetLineX = Math.min(358, Math.max(48, 48 + Math.round((priceCap / maxPrice) * 310)));
const sugarLineY = Math.min(178, Math.max(38, 178 - Math.round((sugarCap / 100) * 140)));
if (pickedSku) syncProposalDraft([{ skuId: pickedSku, quantity: 1 }]);
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Box direction="row" align="center" justify="between">
    <Text size="md" weight="semibold">价格 × 甜度分布象限</Text>
    <Text size="xs" tone="accent" tabular>命中 {matchedCount} / {pts.length} 款</Text>
  </Box>

  <Box display="grid" columns={2} gap="lg">
    <Slider label="单价上限" min={2} max={maxPrice} step={1} value={priceCap} unit="元" onChange={setPriceCap} />
    <Slider label="甜度上限" min={20} max={100} step={5} value={sugarCap} unit="分" onChange={setSugarCap} />
  </Box>

  <Svg viewBox="0 0 400 215" maxW={560} ariaLabel="商品价格与甜度二维分布象限">
    <Rect x="48" y="34" width="310" height="144" rx="10" fill="#fafbfa" stroke="rgba(15,23,42,0.08)" strokeWidth="1" />
    <Line x1="203" y1="34" x2="203" y2="178" stroke="rgba(15,23,42,0.08)" strokeWidth="1" strokeDasharray="3 3" />
    <Line x1="48" y1="106" x2="358" y2="106" stroke="rgba(15,23,42,0.08)" strokeWidth="1" strokeDasharray="3 3" />
    <Line x1={budgetLineX} y1="34" x2={budgetLineX} y2="178" stroke="var(--g-accent)" strokeWidth="1.5" strokeDasharray="4 4" />
    <Line x1="48" y1={sugarLineY} x2="358" y2={sugarLineY} stroke="#0d0d0d" strokeWidth="1" strokeDasharray="3 4" opacity="0.35" />
    <SvgText x="58" y="168" fontSize="9.5" fill="var(--g-muted)">实惠清爽</SvgText>
    <SvgText x="348" y="168" textAnchor="end" fontSize="9.5" fill="var(--g-muted)">高价清爽</SvgText>
    <SvgText x="58" y="48" fontSize="9.5" fill="var(--g-muted)">实惠偏甜</SvgText>
    <SvgText x="348" y="48" textAnchor="end" fontSize="9.5" fill="var(--g-muted)">高价偏甜</SvgText>
    <SvgText x="203" y="200" textAnchor="middle" fontSize="10" fill="var(--g-muted)">单价（元，越靠左越实惠）</SvgText>
    <SvgText x="18" y="106" textAnchor="middle" fontSize="10" fill="var(--g-muted)" transform="rotate(-90 18 106)">甜度指数</SvgText>
    {pts.map((p) => (
      <G key={p.it.skuId} onClick={() => setPickedSku(p.it.skuId)}>
        <Circle cx={p.x} cy={p.y} r={p.it.skuId === pickedSku ? 9 : 6.5} fill={p.matched ? "var(--g-accent)" : "#cbd5e1"} opacity={p.matched ? 0.92 : 0.45} />
        <SvgText x={p.x} y={p.y - 12} textAnchor="middle" fontSize="9" fill={p.matched ? "var(--g-ink)" : "var(--g-muted)"}>{p.it.title.slice(0, 5)}</SvgText>
      </G>
    ))}
  </Svg>

  <Text size="xs" tone="tertiary">点击图中圆点可直接选为加购项；价格来自校内实时报价，甜度基于规格属性估算。</Text>
</Box>""",
    ),
    GoldenExemplar(
        id="prose_inline_scaler",
        archetype="散文行内参数缩放型",
        tags=("人数", "聚会", "人均", "AA", "几个人", "缩放", "清单", "份量", "食谱"),
        description="拖动人数时，正文句子和采购清单里的件数、人均金额直接在阅读流中实时跳变。",
        snippet=""":::js
const items = (__CATALOG__.items || []).filter((it) => it && it.tradable).slice(0, 4);
const [people, setPeople] = useState(6);
const scale = Math.max(1, Math.round(people / 3));
const scaled = items.map((it) => ({
  it,
  qty: Math.min(it.available || 10, Math.max(1, scale)),
}));
const totalCent = scaled.reduce((s, r) => s + r.it.priceCent * r.qty, 0);
const perPerson = (totalCent / 100 / Math.max(1, people)).toFixed(2);
syncProposalDraft(scaled.map((r) => ({ skuId: r.it.skuId, quantity: r.qty })));
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Slider label="同行人数" min={2} max={12} step={1} value={people} unit="人" onChange={setPeople} />
  <Prose>
    按 <Text inline weight="semibold">{people} 人</Text> 估算，当前清单合计 <Text inline weight="bold" tabular>¥{(totalCent / 100).toFixed(2)}</Text>，折合每人 <Text inline tone="accent" weight="bold" tabular>¥{perPerson}</Text>。
  </Prose>
  <Box border="top">
    {scaled.map((r) => (
      <Box key={r.it.skuId} direction="row" align="center" justify="between" py="sm" border="bottom" gap="sm">
        <Box direction="row" align="center" gap="sm" flex="1">
          <Media skuId={r.it.skuId} size="xs" radius="sm" />
          <Text size="sm" weight="medium" clamp={1}>{r.it.title}</Text>
        </Box>
        <Text size="sm" weight="semibold" tabular>{r.qty} 件</Text>
      </Box>
    ))}
  </Box>
</Box>""",
    ),
    GoldenExemplar(
        id="compact_decision_wizard",
        archetype="紧凑交互决策向导型",
        tags=("不知道", "推荐", "怎么选", "挑", "适合", "场景", "礼物", "入门", "口味"),
        description="轻量分段器与胶囊标签实时收窄推荐商品，避免臃肿问卷卡片。",
        snippet=""":::js
const items = (__CATALOG__.items || []).filter((it) => it && it.tradable);
const [scene, setScene] = useState("all");
const filtered = scene === "drink"
  ? items.filter((it) => it.categoryCode === "drink")
  : scene === "food"
    ? items.filter((it) => it.categoryCode === "food")
    : items;
const list = (filtered.length ? filtered : items).slice(0, 4);
const [pick, setPick] = useState(list[0] ? list[0].skuId : "");
if (pick) syncProposalDraft([{ skuId: pick, quantity: 1 }]);
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="md" shadow="xs">
  <Segmented size="sm" value={scene} onChange={setScene} options={[{ label: "全部现货", value: "all" }, { label: "饮品解渴", value: "drink" }, { label: "零食夜宵", value: "food" }]} />
  <Box border="top">
    {list.map((it) => (
      <Box key={it.skuId} direction="row" align="center" justify="between" py="sm" border="bottom" gap="sm">
        <Box direction="row" align="center" gap="sm" flex="1">
          <Media skuId={it.skuId} size="sm" radius="md" />
          <Box gap="none" flex="1">
            <Text size="sm" weight="medium" clamp={1}>{it.title}</Text>
            <Text size="xs" tone="tertiary">{it.storeName} · ¥{(it.priceCent / 100).toFixed(2)}</Text>
          </Box>
        </Box>
        <Pill tone={pick === it.skuId ? "accent" : "default"} active={pick === it.skuId} label={pick === it.skuId ? "已选中" : "选这款"} onClick={() => setPick(it.skuId)} />
      </Box>
    ))}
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
            "- **所有价格必须带 `¥` 符号**：使用 `it.priceLabel` 或 `` `¥${(it.priceCent / 100).toFixed(2)}` ``，严禁输出裸数字 `it.priceYuan`！",
            "- **严禁重复展示同一商品**：对比类问题必须用 2 列并排卡或 `<Table>` 做真实横评，绝不能在顶部 Hero 放一次第 1 款又在下面列表第一行重复放一遍。",
            "- **三段式真流式结构**：先输出 1 句简洁中文开场白 → 再输出 `:::js ... :::` + **唯一一张** `<Box surface=\"card\" ...>` 工作台（严格闭合 `</Box>`）→ 最后在 `</Box>` 之后用简洁纯净的 Markdown 补充对比总结表与一句贴心选购建议。",
            "- **直接读取预计算商品字段**：`it.unitPriceLabel`（如 `¥3.03/L`）、`it.sugarLabel`、`it.sugarScore`、`it.caffeineLabel`、`it.caffeineScore`、`it.nonSpicy`。不要自己写正则算单升价或估测糖度。",
            "- **所有可见数量与总额必须和底部加购栏 100% 一致**：从 `__CATALOG__.selectableSkuIds`（若存在）过滤可勾选商品，并在列表副标题展示 `{it.specKey}`（区分同一商品的单瓶/提装不同规格）。",
            "- **严禁向用户暴露内部工程术语**：不要在界面或正文中写 `MySQL`、`服务端权威字段`、`预计算`、`quoteVersion`、`价格版本`、`接口` 等词，统一用自然消费级语言（如“校内实时报价”、“基于规格折算”）。",
            "- **严禁静态正文与动态 UI 文不对货**：静态开场白不要提前写死某一款可能未被默认选中的商品名或价格。",
            "- 商品图只允许 `<Media skuId={it.skuId} size=\"sm\" radius=\"md\" />`；允许勾选/调整数量时必须调用 `syncProposalDraft([{ skuId, quantity }, ...])`。",
            "- 语法铁律：逻辑与 `useState` 写在 `:::js` 与 `:::` 之间（禁用 ```js）；列表必须带 `key={it.skuId}`；**每个 JSX 变量必须先定义再使用**（否则会被服务端 QuickJS 预检拦截）；**所有 JSX 标签严格成对闭合**。",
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
            "你上一次输出的 `genui-mdx/1.0` 代码在服务端 QuickJS-NG WASM 预检时报错了，请做最小修复后输出**完整修正版**。",
            f"用户问题：{question}",
            f"报错类型：{error_code}",
            f"报错详情：{error_message}",
            "",
            "上一次输出：",
            previous_output[:6000],
            "",
            "修复要求：只修复报错原因（例如补定义未声明变量、修正属性名、闭合标签），保持 OpenAI 级精致卡片结构、权威 `__CATALOG__.items` 引用与 `syncProposalDraft`，直接输出修正后的完整回答。",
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

    def __init__(self, session_id: str, conversation_id: str, message_id: str, base_url: str | None = None):
        self.session_id = re.sub(r"[^A-Za-z0-9._:-]", "_", session_id)[:96] or "iui-session"
        self.identity = {
            "conversationId": re.sub(r"[^A-Za-z0-9._:-]", "_", conversation_id)[:96] or "guide",
            "messageId": re.sub(r"[^A-Za-z0-9._:-]", "_", message_id)[:96] or "iui-msg",
            "instanceId": "iui-1",
            "stateNamespace": f"{conversation_id}::{message_id}::iui-1"[:280],
        }
        self.base_url = (base_url or compiler_base_url()).rstrip("/")
        self._revision = 0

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
            headers={"Content-Type": "application/json"},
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
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib_request.urlopen(req, timeout=2.0):
                pass
        except Exception:
            pass


def build_authority_from_locked_draft(locked_draft: dict[str, Any]) -> dict[str, Any]:
    """将 Java 签发的不可变 LockedDraftSnapshot 1:1 映射为 Intelligent UI 权威只读 __CATALOG__，杜绝自造价格或排序漂移。"""
    raw_items = locked_draft.get("items") if isinstance(locked_draft, dict) else []
    items: list[dict[str, Any]] = []
    for raw in raw_items or []:
        if not isinstance(raw, dict) or not raw.get("skuId"):
            continue
        attrs = raw.get("attributes") if isinstance(raw.get("attributes"), dict) else {}
        price_cent = int(raw.get("priceCent") or 0)
        sugar_raw = str(attrs.get("sugarLevel") or "").lower()
        sugar_label, sugar_score = ("无糖", 0) if "free" in sugar_raw else (("低糖", 25) if "low" in sugar_raw else ("常规", 50))
        caffeine_raw = str(attrs.get("caffeine") or "").lower()
        caffeine_label, caffeine_score = ("无咖啡因", 0) if caffeine_raw in ("", "none", "zero") else ("含咖啡因", 60)
        flavor_raw = str(attrs.get("flavor") or "").lower()
        items.append({
            "slot": int(raw.get("slot") or (len(items) + 1)),
            "skuId": str(raw["skuId"]),
            "title": str(raw.get("title") or ""),
            "specKey": str(raw.get("specKey") or ""),
            "priceCent": price_cent,
            "priceLabel": str(raw.get("priceYuan") or f"¥{price_cent / 100:.2f}"),
            "available": int(raw.get("available") or 0),
            "storeName": str(raw.get("merchantName") or "校内门店"),
            "tradable": bool(price_cent > 0 and int(raw.get("available") or 0) > 0),
            "unitPriceLabel": str(raw.get("unitPriceLabel") or ""),
            "imageUrl": str(raw.get("imageUrl") or ""),
            "badge": str(raw.get("badge") or ""),
            "reason": str(raw.get("reason") or ""),
            "sugarLabel": sugar_label,
            "sugarScore": sugar_score,
            "caffeineLabel": caffeine_label,
            "caffeineScore": caffeine_score,
            "nonSpicy": "spicy" not in flavor_raw,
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


def build_locked_intelligent_ui_program(
    provider: Any,
    locked_draft: dict[str, Any],
    question: str,
    *,
    conversation_id: str = "guide",
) -> dict[str, Any] | None:
    """严格基于已锁定的 LockedDraftSnapshot 生成、编译并在 QuickJS-NG WASM 干跑预检交互画布（至多 1 次自修）；失败返回 None 以触发零闪烁原生 Artifact 回退。"""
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
        "instruction": "严格使用 __CATALOG__.items 的锁定槽位顺序与价格构建交互工作台，禁止编造 SKU 或价格。",
    }
    client = IncrementalCompileClient(msg_id, conversation_id, msg_id)
    try:
        raw_src = "".join(provider.stream_complete(prompt, payload, json_mode=False)).strip()
        if not raw_src or not has_interactive_markup(raw_src):
            return None
        compiled = client.push_chunk(raw_src, is_final=True)
        program = compiled.get("program") if isinstance(compiled, dict) else None
        if not isinstance(program, dict) or not program.get("code"):
            return None
        v_res = verify_program_in_quickjs(program, authority)
        if not v_res.get("ok"):
            if v_res.get("errorCode") == "VERIFY_UNREACHABLE":
                return None
            # 最多 1 次有界 Self-Repair
            repair_req = build_repair_prompt(
                question,
                raw_src,
                str(v_res.get("errorCode") or "RUNTIME_ERROR"),
                str(v_res.get("message") or "runtime error"),
            )
            repaired_src = "".join(
                provider.stream_complete(prompt, {"repairRequest": repair_req, "__CATALOG_HINT__": authority["items"]}, json_mode=False)
            ).strip()
            if not repaired_src or not has_interactive_markup(repaired_src):
                return None
            r_client = IncrementalCompileClient(f"{msg_id}-r1", conversation_id, msg_id)
            try:
                r_compiled = r_client.push_chunk(repaired_src, is_final=True)
                r_prog = r_compiled.get("program") if isinstance(r_compiled, dict) else None
                if not isinstance(r_prog, dict) or not r_prog.get("code"):
                    return None
                v2 = verify_program_in_quickjs(r_prog, authority)
                if not v2.get("ok"):
                    return None
                program = r_prog
            finally:
                r_client.dispose()
        return {
            "protocolVersion": "genui-iui-v1",
            "messageId": msg_id,
            "conversationId": conversation_id,
            "draftId": authority["draftId"],
            "draftHash": authority["draftHash"],
            "authority": authority,
            "program": program,
            "streaming": False,
        }
    except Exception:
        return None
    finally:
        client.dispose()
