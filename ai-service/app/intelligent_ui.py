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
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import threading
import time
from typing import Any, Callable
from urllib import request as urllib_request
from urllib.error import URLError

import httpx

_DEFAULT_COMPILER_URL = "http://127.0.0.1:4192"
_PROTOCOL_SPEC_PATH = Path(__file__).resolve().parent / "iui_protocol_spec.json"
_ORIG_URLOPEN = urllib_request.urlopen
_COMPILER_HTTP_LOCK = threading.Lock()
_COMPILER_HTTP_CLIENT: httpx.Client | None = None
_UNIT_PRICE_NUM_RE = re.compile(r"(\d+(?:\.\d+)?)")


@lru_cache(maxsize=1)
def load_protocol_spec() -> dict[str, Any]:
    """加载由 genui-engine/protocol/catalog.ts 单源生成的协议白名单规范（iui_protocol_spec.json）。"""
    raw = _PROTOCOL_SPEC_PATH.read_text(encoding="utf-8")
    data = json.loads(raw)
    if not isinstance(data, dict) or not isinstance(data.get("components"), list):
        raise ValueError(f"Invalid protocol spec format in {_PROTOCOL_SPEC_PATH}")
    return data


def _build_jsx_marker_regex() -> re.Pattern[str]:
    spec = load_protocol_spec()
    names: list[str] = []
    seen: set[str] = set()
    for comp in spec.get("components") or []:
        name = str(comp.get("name") or "").strip()
        if name and name not in seen:
            seen.add(name)
            names.append(re.escape(name))
    for alias in (spec.get("aliases") or {}).keys():
        alias_s = str(alias).strip()
        if alias_s and alias_s not in seen:
            seen.add(alias_s)
            names.append(re.escape(alias_s))
    joined = "|".join(names)
    return re.compile(rf"(?:^|\n)\s*:::(?:iui|js)\b|<(?:{joined})\b", re.MULTILINE)


_JSX_OR_JS_MARKER_RE = _build_jsx_marker_regex()


def _spec_component_map() -> dict[str, dict[str, Any]]:
    return {
        str(entry["name"]): entry
        for entry in (load_protocol_spec().get("components") or [])
        if isinstance(entry, dict) and entry.get("name")
    }


def _format_component_signature(name: str, entry: dict[str, Any]) -> str:
    props = [str(p) for p in (entry.get("props") or []) if p != "id"]
    events = [str(e) for e in (entry.get("events") or [])]
    tokens = props + events
    if not tokens:
        return f"`<{name}>`"
    return f"`<{name} {' '.join(tokens)}>`"


def _format_fn_helpers_section() -> str:
    helpers = load_protocol_spec().get("fnHelpers") or []
    if not helpers:
        return ""
    lines = ["## 内置纯函数库 `Fn.*`（直接调用，避免 NaN / 除零 / `¥-X.XX` / 冻结数组 `.sort()` 报错）"]
    for h in helpers:
        sig = str(h.get("signature") or "").strip()
        desc = str(h.get("description") or "").strip()
        if sig:
            lines.append(f"- `{sig}`：{desc}")
    return "\n".join(lines)


def build_component_whitelist_from_spec(*, include_chart_examples: bool) -> str:
    """从单源协议 spec.json 动态生成组件与属性白名单，避免 Python Prompt 与 catalog.ts 漂移。"""
    comp_map = _spec_component_map()
    spec = load_protocol_spec()
    forbidden = ", ".join(str(k) for k in (spec.get("forbiddenPropKeys") or [])[:10])

    layout_names = ["Box", "Prose", "Stack", "Row", "Grid", "Text", "Heading", "Divider", "Alert"]
    control_names = [
        "Media",
        "Metric",
        "Table",
        "SegmentedProgress",
        "Progress",
        "Timer",
        "Badge",
        "Slider",
        "Stepper",
        "Segmented",
        "Pill",
        "Button",
        "Switch",
        "Checkbox",
        "Select",
        "Input",
        "Tabs",
    ]
    svg_names = [name for name, entry in comp_map.items() if entry.get("svg")]

    layout_line = "、".join(
        _format_component_signature(n, comp_map[n]) for n in layout_names if n in comp_map
    )
    control_line = "、".join(
        _format_component_signature(n, comp_map[n]) for n in control_names if n in comp_map
    )
    svg_line = "、".join(f"`<{n}>`" for n in svg_names)

    def _chart_props(name: str) -> str:
        entry = comp_map.get(name) or {}
        props = [str(p) for p in (entry.get("props") or []) if p != "id"]
        events = [str(e) for e in (entry.get("events") or [])]
        return ", ".join(f"`{k}`" for k in (props + events))

    lines = [
        f"## 可用组件与属性精确白名单（源自 `spec.json` 单一事实源；严禁传入未列出属性，禁用：{forbidden}）",
        f"- 布局与排版：{layout_line}",
        f"- 展示与控件：{control_line}",
        f"- 声明式矢量原语：{svg_line}（颜色使用 `var(--g-accent)` / `var(--g-ink)` / `var(--g-muted)`）",
    ]

    if include_chart_examples:
        lines.extend(
            [
                "- 图表克制与命名铁律：**仅在用户明确要求柱状图/环形图/折线图/象限分布图时才渲染图表组件**（普通预算滑块或并排对比工作台必须渲染 `<Slider>` / `<Stepper>` / `<Table>`，不要堆砌多余图表；若未渲染 `<Slider>` 则文案绝不提“拖动滑块”）；图表 `items` 的 `label` 直接传完整 `it.title`（渲染器会自动省略号适配，**严禁手写 `it.title.slice(0, 8)` 切出半截残词**）；无促销降价时标题写“单价直观对比”（**严禁误写为“直降对比”**）。",
                f"- 横向柱状图 `<BarChart>`（允许属性/事件：{_chart_props('BarChart')}）：",
                "  `<BarChart title=\"单价直观对比\" items={activeList.map((it) => ({ label: it.title, value: Fn.round(it.priceCent / 100, 2) }))} prefix=\"¥\" />`",
                f"- 环形占比图 `<DonutChart>`（允许属性/事件：{_chart_props('DonutChart')}；**严禁传 `data`/`segments`/`total`**）：",
                "  `<DonutChart title=\"各项花费占比\" centerLabel=\"已选合计\" items={chosenRows.map((r) => ({ label: r.it.title, value: Fn.round((r.it.priceCent * r.qty) / 100, 2) }))} prefix=\"¥\" />`",
                f"- 标准趋势折线图 `<LineChart>`（允许属性/事件：{_chart_props('LineChart')}；**标准折线图严禁传 `mode=\"quadrant\"` 或 `points`！**）：",
                "  `<LineChart title=\"周一至周五累计花费趋势\" labels={[\"周一\", \"周二\", \"周三\", \"周四\", \"周五\"]} series={[{ name: \"累计花费\", values: [1, 2, 3, 4, 5].map((d) => Fn.round((dailyCent * d) / 100, 2)) }]} prefix=\"¥\" />`",
                "- 二维散点象限图 `<LineChart mode=\"quadrant\">`（仅在画二维价格×甜度/属性象限时使用）：",
                "  `<LineChart mode=\"quadrant\" title=\"价格 × 甜度分布象限\" points={pts} xLabel=\"单价（元，越靠左越实惠）\" yLabel=\"甜度指数（越低越清爽）\" xMin={0} xMax={maxPrice} yMin={0} yMax={100} xThreshold={priceCap} yThreshold={sugarCap} quadrantLabels={[\"实惠偏甜\", \"高价偏甜\", \"实惠清爽\", \"高价清爽\"]} onSelect={(skuId) => toggleSku(String(skuId))} />`",
            ]
        )
    else:
        lines.extend(
            [
                f"- `<BarChart>`：{_chart_props('BarChart')}",
                f"- `<DonutChart>`：{_chart_props('DonutChart')}",
                f"- `<LineChart>`：{_chart_props('LineChart')}",
            ]
        )

    fn_section = _format_fn_helpers_section()
    if fn_section:
        lines.append("")
        lines.append(fn_section)

    return "\n".join(lines)


def _get_compiler_http_client() -> httpx.Client:
    global _COMPILER_HTTP_CLIENT
    if _COMPILER_HTTP_CLIENT is None:
        with _COMPILER_HTTP_LOCK:
            if _COMPILER_HTTP_CLIENT is None:
                _COMPILER_HTTP_CLIENT = httpx.Client(
                    trust_env=False,
                    follow_redirects=False,
                    timeout=8.0,
                    limits=httpx.Limits(max_keepalive_connections=8, max_connections=16),
                )
    return _COMPILER_HTTP_CLIENT


def is_intelligent_ui_enabled() -> bool:
    raw = os.getenv("INTELLIGENT_UI_ENABLED", "true").strip().lower()
    return raw not in ("0", "false", "no", "off")


def is_openui_lang_enabled() -> bool:
    return os.getenv("IUI_ENGINE", "").strip().lower() == "openui"


_OPENUI_ROOT_RE = re.compile(r"(?m)^\s*root\s*=\s*Stack\s*\(")


def has_valid_openui_root(code: str) -> bool:
    return bool(code and _OPENUI_ROOT_RE.search(code))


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
        if urllib_request.urlopen is not _ORIG_URLOPEN:
            req = urllib_request.Request(url, method="GET")
            with urllib_request.urlopen(req, timeout=timeout_sec) as resp:
                return 200 <= resp.status < 300
        resp = _get_compiler_http_client().get(url, timeout=timeout_sec)
        return 200 <= resp.status_code < 300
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
    try:
        if urllib_request.urlopen is not _ORIG_URLOPEN:
            req = urllib_request.Request(
                url,
                data=body,
                headers=headers,
                method="POST",
            )
            with urllib_request.urlopen(req, timeout=timeout_sec) as resp:
                return json.loads(resp.read().decode("utf-8"))
        resp = _get_compiler_http_client().post(url, content=body, headers=headers, timeout=timeout_sec)
        if 200 <= resp.status_code < 300:
            return resp.json()
        return {"ok": False, "errorCode": "VERIFY_UNREACHABLE", "message": f"HTTP {resp.status_code}"}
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
const applyBestWithinBudget = () => {
  const next = {};
  let left = budgetCent;
  const sorted = [...visible].sort((a, b) => a.priceCent - b.priceCent);
  for (const it of allItems) next[it.skuId] = 0;
  for (const it of sorted) {
    if (it.priceCent <= left) {
      next[it.skuId] = 1;
      left -= it.priceCent;
    }
  }
  setQtyBySku(next);
};
const resetDefault = () => {
  const next = {};
  for (const it of allItems) {
    next[it.skuId] = defaultIds.includes(it.skuId) ? (defaultQtyMap[it.skuId] ?? 1) : 0;
  }
  setQtyBySku(next);
};
syncProposalDraft(chosen.map((r) => ({ skuId: r.skuId, quantity: r.quantity })), { budgetCent });
:::

<Box surface="card" border="hairline" radius="lg" p="lg" gap="lg">
  <Box direction="row" align="center" justify="between">
    <Text size="lg" weight="semibold">校园预算搭配计算器</Text>
    <Text size="xs" tone={over ? "danger" : "tertiary"}>{over ? `超支 ${rawPct}%` : `预算 ¥${budget} · 预算内`}</Text>
  </Box>

  <Box direction="row" align="center" justify="between" gap="lg" wrap>
    <Svg viewBox="0 0 168 168" maxW={112} ariaLabel="预算使用圆环">
      <Circle cx="84" cy="84" r={ringR} fill="none" stroke="rgba(0,0,0,0.06)" strokeWidth="8.5" />
      <Circle cx="84" cy="84" r={ringR} fill="none" stroke={over ? "#dc4444" : "#459b78"} strokeWidth="8.5" strokeLinecap="round" strokeDasharray={`${ringDash} ${Math.round(ringC)}`} transform="rotate(-90 84 84)" />
      <SvgText x="84" y="64" textAnchor="middle" fontSize="9.5" fill={over ? "#fa423e" : "#5d5d5d"}>预算已用</SvgText>
      <SvgText x="84" y="89" textAnchor="middle" fontSize="21" fontWeight="600" fill={over ? "#fa423e" : "#0d0d0d"}>¥{(totalCent / 100).toFixed(2)}</SvgText>
      <SvgText x="84" y="108" textAnchor="middle" fontSize="10" fill={over ? "#fa423e" : "#8f8f8f"}>占用 {rawPct}%</SvgText>
    </Svg>
    <Box display="grid" columns={2} gap="md" flex="1">
      <Metric label="人均花费" value={`¥${perPerson}`} tone={over ? "danger" : "accent"} />
      <Metric label="预算余量" value={over ? `-¥${Math.abs(Number(remainYuan)).toFixed(2)}` : `¥${remainYuan}`} tone={over ? "danger" : "success"} />
    </Box>
  </Box>

  {over && (
    <Alert tone="danger" text={`当前超出预算 ¥${Math.abs(Number(remainYuan)).toFixed(2)}，可调减件数或一键按预算重排。`} />
  )}

  <Box surface="subtle" radius="md" p="md" gap="sm">
    <Slider label="本轮预算上限" min={10} max={maxSliderBudget} step={5} value={budget} unit="元" onChange={setBudget} />
    <Box display="grid" columns={2} gap="md">
      <Select label="同行人数" value={String(people)} onChange={(v) => setPeople(Number(v) || 2)} options={[{ label: "1 人", value: "1" }, { label: "2 人", value: "2" }, { label: "4 人", value: "4" }, { label: "6 人", value: "6" }]} />
      <Switch label="仅同店自提" checked={sameStore} onChange={setSameStore} />
    </Box>
  </Box>

  <Box border="top">
    {visible.slice(0, 8).map((it) => {
      const q = qtyBySku[it.skuId] || 0;
      return (
        <Box key={it.skuId} direction="row" align="center" justify="between" py="sm" border="bottom" gap="sm">
          <Box gap="none" flex="1">
            <Text size="sm" weight={q > 0 ? "semibold" : "medium"} clamp={1}>{it.title}</Text>
            <Text size="xs" tone="tertiary">{it.storeName}{it.specKey ? ` · ${it.specKey}` : ""}{it.unitPriceLabel ? ` · ${it.unitPriceLabel}` : ""} · 库存 {it.available}</Text>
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

  <Box direction="row" gap="sm" wrap>
    <Button variant="secondary" size="sm" label="预算内一键凑满" onClick={applyBestWithinBudget} />
    <Button variant="secondary" size="sm" label="恢复默认方案" onClick={resetDefault} />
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
const barTitle = priority === "caffeine" ? "咖啡因指数对比" : priority === "price" ? "单价直观对比" : "折合单位成本对比";
const barItems = ranked.map((r) => ({
  label: r.it.title,
  value: priority === "caffeine"
    ? r.caffeineScore
    : priority === "price"
      ? Number((r.it.priceCent / 100).toFixed(2))
      : Number((r.unitPriceCent / 100).toFixed(2)),
}));
const barPrefix = priority === "caffeine" ? "" : "¥";
const barUnit = priority === "caffeine" ? "分" : "元";
syncProposalDraft(chosen.map((r) => ({ skuId: r.skuId, quantity: r.quantity })), budgetCent > 0 ? { budgetCent } : undefined);
:::

<Box surface="card" border="hairline" radius="lg" p="lg" gap="lg">
  <Box direction="row" align="center" justify="between" wrap gap="sm">
    <Box gap="none">
      <Text size="lg" weight="semibold">多品横向对比</Text>
      {budgetCent > 0 && (
        <Text size="xs" tone={over ? "danger" : "tertiary"}>
          本轮预算 ¥{(budgetCent / 100).toFixed(2)} · 当前合计 ¥{(totalCent / 100).toFixed(2)}{over ? "（已超预算）" : ""}
        </Text>
      )}
    </Box>
    <Segmented size="sm" value={priority} onChange={setPriority} options={[{ label: "折合单价优先", value: "unit_price" }, { label: "单价优先", value: "price" }, { label: "低咖啡因优先", value: "caffeine" }]} />
  </Box>

  <Grid columns={2} gap={12}>
    {ranked.slice(0, 4).map((row, idx) => {
      const q = qtyBySku[row.it.skuId] || 0;
      return (
        <Box key={row.it.skuId} surface="subtle" border="hairline" radius="md" p="md" gap="sm">
          <Box direction="row" align="center" justify="between" gap="xs">
            <Text size="sm" weight="semibold" clamp={1}>{row.it.title}</Text>
            {idx === 0 && <Text size="xs" weight="medium" tone="success">{topPillLabel}</Text>}
          </Box>
          <Text size="xs" tone="tertiary">{row.it.specKey ? `${row.it.specKey} · ` : ""}库存 {row.it.available} 件</Text>
          <Box direction="row" align="baseline" gap="sm">
            <Text size="xl" weight="semibold" tone={idx === 0 ? "success" : "primary"} tabular>{row.priceLabel}</Text>
            {row.it.unitPriceLabel && <Text size="xs" tone="secondary" tabular>{row.it.unitPriceLabel}</Text>}
          </Box>
          <Box direction="row" align="center" justify="between" gap="xs" wrap>
            <Text size="xs" tone="secondary">{row.it.sugarLabel || "常规"} · {row.it.caffeineLabel || "无咖啡因"}</Text>
            <Stepper size="sm" value={q} min={0} max={Math.min(20, row.it.available ?? 10)} onChange={(val) => setItemQty(row.it.skuId, val)} />
          </Box>
        </Box>
      );
    })}
  </Grid>

  <BarChart title={barTitle} items={barItems} prefix={barPrefix} unit={barUnit} />

  <Table title="全部候选参数一览" columns={tableColumns} rows={tableRows} />
</Box>

### 选购小结

- **性价比优先**：大规格或整提装通常单位容量更划算，可直接用步进器微调件数。
- **控糖熬夜**：优先选标有“无糖/低糖”的款式，确认加入购物车前可随时调整数量。""",
    ),
    GoldenExemplar(
        id="svg_visual_explainer",
        archetype="OpenAI 级声明式 Chart.js 二维象限工作台",
        tags=("示意", "分布", "坐标", "象限", "散点", "糖度", "甜度", "咖啡因", "二维"),
        description="elevated 白底声明式象限图工作台：双滑杆阈值实时框选 + Chart.js v4 声明式 <LineChart mode=\"quadrant\" />（100% 真实单价 × 甜度坐标、同甜度档位诚实副标题、点击散点切换选中并实时同步加购栏）。",
        snippet="""用二维价格 × 甜度象限把校内现货拉开，拖动上方任一滑杆即可实时框选理想区间，点击散点可切换加购项。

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
const titlePrefixCount = {};
for (const it of items) {
  const k = it.title.slice(0, 4);
  titlePrefixCount[k] = (titlePrefixCount[k] || 0) + 1;
}
const pts = items.map((it) => {
  const x = Number((it.priceCent / 100).toFixed(2));
  const y = it.sugarScore ?? 0;
  const prefix = it.title.slice(0, 4);
  const specShort = it.specKey ? String(it.specKey).trim().split(" ")[0].slice(0, 6) : "";
  const shortTitle = (titlePrefixCount[prefix] > 1 && specShort)
    ? `${prefix}·${specShort}`
    : (it.title.length > 10 ? `${it.title.slice(0, 9)}…` : it.title);
  const matched = x <= priceCap && y <= sugarCap;
  return {
    id: it.skuId,
    skuId: it.skuId,
    label: shortTitle,
    x,
    y,
    matched,
    selected: (qtyBySku[it.skuId] ?? 0) > 0,
    priceLabel: `¥${(it.priceCent / 100).toFixed(2)}`,
  };
});
const matchedCount = pts.filter((p) => p.matched).length;
const sameSugarTier = new Set(items.map((it) => it.sugarScore ?? 0)).size <= 1;
const commonSugarLabel = (items[0] && items[0].sugarLabel) || "无糖";
const commonSugarScore = items[0] ? (items[0].sugarScore ?? 0) : 0;
const chosen = items.filter((it) => (qtyBySku[it.skuId] ?? 0) > 0).map((it) => ({ skuId: it.skuId, quantity: qtyBySku[it.skuId] }));
syncProposalDraft(chosen, budgetCent > 0 ? { budgetCent } : undefined);
:::

<Box surface="card" border="hairline" radius="xl" p="xl" gap="lg" shadow="xs">
  <Box direction="row" align="center" justify="between">
    <Text size="md" weight="semibold">价格 × 甜度分布工作台</Text>
    <Text size="xs" tone="accent" tabular>命中 {matchedCount} / {pts.length} 款</Text>
  </Box>

  <Box display="grid" columns={2} gap="lg">
    <Slider label="单价上限" min={2} max={maxPrice} step={1} value={priceCap} unit="元" onChange={setPriceCap} />
    <Slider label="甜度上限" min={0} max={100} step={5} value={sugarCap} unit="分" onChange={setSugarCap} />
  </Box>

  <LineChart
    mode="quadrant"
    title="价格 × 甜度分布象限"
    subtitle={sameSugarTier && pts.length > 0 ? `当前 ${pts.length} 款均为${commonSugarLabel}（甜度 ${commonSugarScore} 分），横轴按单价排布` : undefined}
    points={pts}
    xLabel="单价（元，越靠左越实惠）"
    yLabel="甜度指数（越低越清爽）"
    xMin={0}
    xMax={maxPrice}
    yMin={0}
    yMax={100}
    xThreshold={priceCap}
    yThreshold={sugarCap}
    quadrantLabels={["实惠偏甜", "高价偏甜", "实惠清爽", "高价清爽"]}
    onSelect={(skuId) => toggleSku(String(skuId))}
  />

  <Text size="xs" tone="tertiary">点击图中散点可切换选中状态并同步加购栏；价格来自校内实时报价，甜度基于商品属性展示。</Text>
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

    is_standard_chart_ask = any(
        k in q for k in ("柱状图", "barchart", "折线图", "linechart", "环形图", "饼图", "donutchart", "趋势", "占比")
    )
    scored: list[tuple[int, GoldenExemplar]] = []
    for ex in GOLDEN_EXEMPLARS:
        score = sum(2 for kw in ex.tags if kw.lower() in q)
        if ex.id == "pure_prose_restraint" and any(k in q for k in ("几点", "关门", "怎么退", "售后", "规则", "退款")):
            score += 6
        if ex.id == "budget_bundle_optimizer" and has_candidates and any(k in q for k in ("预算", "凑单", "元", "买", "占比", "趋势")):
            score += 3
        if ex.id == "side_by_side_compare" and any(k in q for k in ("对比", "比较", "哪个", "柱状图", "barchart")):
            score += 4
        if ex.id == "svg_visual_explainer":
            if is_standard_chart_ask and "象限" not in q and "散点" not in q:
                score = 0
            elif any(k in q for k in ("示意", "象限", "散点", "分布", "坐标", "二维")):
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
            "- **声明式二维象限优先 + 真实坐标铁律**：绘制二维价格×甜度/属性分布象限图时，**优先直接使用声明式 `<LineChart mode=\"quadrant\" title=\"价格 × 甜度分布象限\" points={pts} xLabel=\"单价（元，越靠左越实惠）\" yLabel=\"甜度指数（越低越清爽）\" xMin={0} xMax={maxPrice} yMin={0} yMax={100} xThreshold={priceCap} yThreshold={sugarCap} quadrantLabels={[\"实惠偏甜\", \"高价偏甜\", \"实惠清爽\", \"高价清爽\"]} onSelect={(skuId) => toggleSku(String(skuId))} />`**，无需手写 SVG 碰撞循环；若绘制自定义 `<Svg>` 象限图，**严禁**对中文文本使用 `transform=\"rotate(-90 ...)\"`，Y 轴标题必须水平放置在图框左上角上方，**每个圆点的 Y 坐标必须 100% 严格等于其真实甜度值（`plotBottom - Math.round((sugar / 100) * (plotBottom - plotTop))`），严禁沿 Y 轴虚假上移散点**，且 4 个象限角落标签必须放在图框纵轴虚线跨度（`y1=\"44\"` 至 `y2=\"204\"`）的上下外部，当全部商品处于同一甜度档位时必须展示诚实副标题说明。",
            "- **三段式真流式结构**：先输出 1 句简洁中文开场白 → 再输出 `:::js ... :::` + **唯一一张** `<Box surface=\"card\" ...>` 工作台（严格闭合 `</Box>`）→ 最后在 `</Box>` 之后用简洁纯净的 Markdown 补充对比总结与一句贴心选购建议。",
            "- **直接读取预计算商品字段**：`it.unitPriceLabel`（如 `¥0.90/100ml`）、`it.sugarLabel`、`it.sugarScore`、`it.caffeineLabel`、`it.caffeineScore`、`it.nonSpicy`。不要自己写正则算单价或估测糖度。",
            "- **所有可见数量、负数金额与派生指标必须与底部加购栏 100% 一致**：从 `__CATALOG__.selectableSkuIds`（若存在）过滤可勾选商品，并在列表副标题展示 `{it.specKey}`；负数差额/超预算必须格式化为 `-¥X.XX`（严禁输出 `¥-X.XX`）；调用 `syncProposalDraft(items, { budgetCent })`（有预算时务必传入第 2 参数 `{ budgetCent }` 以便宿主底部栏同步实时预算上限）。",
            "- **严禁静态正文与动态 UI 文不对货**：静态开场白不要提前写死某一款可能未被默认选中的商品名或价格。",
            "- 商品图只允许 `<Media skuId={it.skuId} size=\"sm\" radius=\"md\" />`；允许勾选/调整数量时必须调用 `syncProposalDraft([{ skuId, quantity }, ...], { budgetCent })`。",
            "- 语法铁律：逻辑与 `useState` 写在 `:::js` 与 `:::` 之间（禁用 ```js）；列表必须带 `key={it.skuId}`；**每个 JSX 变量必须先定义再使用**（否则会被服务端静态 AST 预检拦截）；**所有 JSX 标签严格成对闭合**。",
            "",
            build_component_whitelist_from_spec(include_chart_examples=False),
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


_CLOSING_ROOT_TAG_RE = re.compile(r"</(?:Box|Stack|Grid|Prose)>")


def select_layout_archetype_guidance(question: str, *, item_count: int = 0) -> dict[str, str]:
    """根据用户意图动态路由至 4 种经静态验证的排版模式，破除单一“白底卡片工作台”束缚且保持 100% 首编率。"""
    q = (question or "").strip()
    if any(k in q for k in ("柱状图", "环形图", "折线图", "象限", "趋势", "占比", "分布", "BarChart", "LineChart", "DonutChart")):
        return {
            "archetype": "chart_focus_canvas",
            "title": "图表主角画布模式",
            "guidance": (
                "顶层使用轻量 `<Box surface=\"card\" border=\"hairline\" radius=\"xl\" p=\"lg\" gap=\"md\">`，"
                "以 Chart.js 图表（`<BarChart>` / `<DonutChart>` / `<LineChart>`）为视觉主角，上方仅放 1 行轻量筛选控件（`<Segmented>`/`<Slider>`），严禁堆砌多余 KPI 卡。"
            ),
        }
    if (
        any(k in q for k in ("对比", "比价", "横评", "哪个好", "哪款更划算", "怎么选"))
        and not any(k in q for k in ("预算", "预算滑块", "滑块", "凑单", "搭配"))
    ):
        return {
            "archetype": "side_by_side_editorial",
            "title": "单栏对比卡+横向柱图模式",
            "guidance": (
                "顶层使用 `<Box surface=\"card\" border=\"hairline\" radius=\"lg\" p=\"lg\" gap=\"lg\">` 全宽单栏纵向堆叠："
                "先放 `<Segmented>` 切换排序维度 + `<Grid columns={2} gap={12}>` 展示核心对比短卡，下方独立全宽放 `<BarChart>` 与极细横线 `<Table>`；"
                "严禁把 `<Table>` 或 `<BarChart>` 塞进 2 列 `<Grid>` 半栏，严禁在顶部叠加大型预算圆环，也严禁杜撰黑盒综合分。"
            ),
        }
    if (
        item_count <= 2
        and not any(k in q for k in ("工作台", "滑块", "滑杆", "凑单", "预算", "人", "清单"))
    ):
        return {
            "archetype": "inline_prose_calc",
            "title": "散文内嵌轻量交互模式",
            "guidance": (
                "无需厚重白底工作台大卡，顶层使用 `<Stack gap={10}>` + `<Prose>` 散文段落内嵌动态 `<Text inline weight=\"semibold\" tabular>`，"
                "仅配 1 个轻量 `<Stepper>` 或 `<Pill>` 切换规格/件数，保持克制与高阅读密度。"
            ),
        }
    return {
        "archetype": "budget_workbench_card",
        "title": "elevated 预算工作台模式",
        "guidance": (
            "顶层使用 elevated 白底工作台 `<Box surface=\"card\" border=\"hairline\" radius=\"xl\" p=\"xl\" gap=\"lg\" shadow=\"xs\">`，"
            "包含顶栏标题与静默状态词、参数调节区（`<Slider>`/`<Stepper>`/`<Segmented>`）与联动采购清单。"
        ),
    }


def _format_exemplar_for_single_stream(snippet: str) -> str:
    """将黄金范例中的 UI 块（`:::js ... </Box|Stack|Grid|Prose>`）包裹在强边界 `:::iui ... :::end` 内，供单流混合提示词示范。"""
    js_idx = snippet.find(":::js")
    if js_idx == -1:
        return snippet
    matches = list(_CLOSING_ROOT_TAG_RE.finditer(snippet, pos=js_idx))
    if not matches:
        return snippet
    end_ui = matches[-1].end()
    lead = snippet[:js_idx].strip()
    ui_body = snippet[js_idx:end_ui].strip()
    tail = snippet[end_ui:].strip()
    parts: list[str] = []
    if lead:
        parts.append(lead)
    parts.append(f":::iui\n{ui_body}\n:::end")
    if tail:
        parts.append(tail)
    return "\n\n".join(parts)


SINGLE_STREAM_COMPONENT_WHITELIST = build_component_whitelist_from_spec(include_chart_examples=True)


OPENUI_LANG_COMPONENT_SPEC = """## OpenUI Lang 语法铁律（官方 `@openuidev/react-ui` 组件库，严禁 JSON/JSX/命名参数冒号）
1. 每行一条语句：`identifier = Expression` 或状态声明 `$var = initialValue`；
2. **第一行必须是 `root = Stack([...])`**（声明提升，浏览器从第一行起逐行边出边渲染！）；
3. **所有参数必须是位置参数（Positional）**：写 `Card([header, body], "card", "column", "m")`，严禁写 `Card(variant: "card")`；
4. 所有字符串用双引号 `""`；除 `root` 和 `$var` 外，每个定义的变量必须被父节点引用；
5. **严格遵守 `TabItem` 容器边界**：`TabItem(value, trigger, content)` 内**只放**图表（`HorizontalBarChart`/`PieChart`/`SingleStackedBarChart`/`RadarChart`/`RadialChart`/`ScatterChart`）、`Table`、`EntityList`、`Steps`、`Callout`、`VisualCardBlock`、`OverviewCardBlock`、`CompositeCardBlock`、`TextContent`，**绝不把 `Card`、`Stack`、`CampusProductRow`、`CampusBudgetSlider` 塞进 `TabItem` 内！**
6. **双向响应式交互**：`$budget = 30`、`$q1 = 1`、`$q2 = 1` 绑定给 `CampusBudgetSlider` 与 `CampusProductRow`，用户拖动滑块或点击步进器时 0ms 重算全部指标并同步底部权威加购栏。

## 官方 `@openuidev/react-ui` 高颜值组件签名（严格按位置顺序传参，末尾 ? 可省略）
### 视觉卡片与布局
- `Stack(children: any[], direction?: "row"|"column", gap?: "none"|"xs"|"s"|"m"|"l"|"xl"|"2xl", align?: "start"|"center"|"end"|"stretch"|"baseline", justify?: "start"|"center"|"end"|"between"|"around"|"evenly", wrap?: boolean)` — 顶层 `root` 必须为 `Stack`
- `Card(children: any[], variant?: "card"|"sunk"|"clear", direction?: "row"|"column", gap?: "none"|"xs"|"s"|"m"|"l"|"xl"|"2xl")`
- `CardHeader(title?: string, subtitle?: string)` / `InlineHeader(title: string, subtitle?: string)`（按自提门店分组小计利器！）/ `Separator()`
- `VisualCardBlock(items: VisualCardItem[], layout?: "grid"|"carousel")` + `VisualCardItem(body: BoldText, id?: string, bgImageSrc?: string, tag?: Tag, bgImageAlt?: string)` — **实拍大图展示卡（仅使用快照非空真实 `imageUrl`）**
- `BoldText(variant: "text"|"number", value: string, subtext?: string, subtextVariant?: "text"|"number"|"metric", size?: "xs"|"sm"|"md"|"lg")` — **注意第 1 参数必传 `"text"` 或 `"number"`！**
- `OverviewCardBlock(items: OverviewCardItem[], layout?: "grid"|"carousel")` + `OverviewCardItem(id: string, top: Text)` + `Text(variant: "text"|"number", value: string, subtext?: string, subtextVariant?: "text"|"number"|"metric", size?: "xs"|"sm"|"md"|"lg")` — **3 列高颜值 KPI 概览卡**
- `CompositeCardBlock(items: CompositeCardItem[], layout?: "grid"|"carousel")` + `CompositeCardItem(id: string, top: ImageText, middle?: any[], bottom?: {price: BoldText})` + `ImageText(imageSrc: string, imageAlt: string, title: string, subtitle?: string, rounded?: boolean, layout?: "horizontal"|"vertical", imageSize?: number)` + `MetricIndicatorInline(value: string, label?: string)`
- `Tabs(items: TabItem[])` + `TabItem(value: string, trigger: string, content: any[])`
- `Callout(variant: "info"|"warning"|"error"|"success"|"neutral", title: string, description: string)`
- `EntityList(items: {left: string, right: string, rightVariant?: "text"|"number"}[], variant?: "default", header?: {left: string, right: string, rightVariant?: "text"|"number"}, footer?: {left: string, right: string, rightVariant?: "text"|"number"})`
- `Steps(items: StepsItem[])` + `StepsItem(title: string, details: string)`
- `TagBlock(tags: string[], size?: "sm"|"md"|"lg")` / `Tag(text: string, icon?: null, size?: "sm"|"md"|"lg", variant?: "neutral"|"info"|"success"|"warning"|"danger")`
- `TextContent(text: string, size?: "small"|"default"|"large"|"small-heavy"|"large-heavy")`

### 官方数据可视化图表与表格（全部全宽单栏使用）
- `SingleStackedBarChart(labels: string[], values: number[])` — **单行实时堆叠预算构成条（像 iPhone 存储条一样随滑块与件数伸缩！）**
- `HorizontalBarChart(labels: string[], series: Series[], variant?: "grouped"|"stacked", xLabel?: string)` + `Series(category: string, values: number[])`
- `PieChart(labels: string[], values: number[], variant?: "pie"|"donut", appearance?: "circular"|"semiCircular")` — `"donut"` + `"semiCircular"` 极简半圆仪表盘
- `RadarChart(labels: string[], series: Series[])` — 多维雷达对比（提神力/控糖友好/单价优势/库存）
- `RadialChart(labels: string[], values: number[])` — 同心能量环（极适合展示咖啡因强度）
- `ScatterChart(datasets: ScatterSeries[], xLabel?: string, yLabel?: string)` + `ScatterSeries(name: string, points: Point[])` + `Point(x: number, y: number)` — 二维象限散点图
- `Table(columns: Col[])` + `Col(label: string, data: any[], type?: "string"|"number")` — 每列长度一致，严禁手写 `—` 占位行

### 校园导购专属交互组件（自动 0ms 同步底部权威加购栏）
- `CampusBudgetSlider(label: string, min: number, max: number, step: number, unit: string, value: $binding<number>)`
- `CampusProductRow(skuId: string, title: string, subtitle: string, priceYuan: number, maxStock: number, qty: $binding<number>, imageUrl?: string)`
- `Buttons(buttons: Button[], direction?: "row"|"column")` + `Button(label: string, action?: ActionExpression, variant?: "primary"|"secondary"|"tertiary", type?: "normal"|"destructive", size?: "extra-small"|"small"|"medium"|"large")`

## 内置纯计算函数（严禁写 JS 表达式，用 @函数 实时派生）
- `@Sum([a, b, ...])`（官方内置求和） / `@Yuan(amount)` → `"¥19.50"` 或 `"-¥3.50"`
- `@Mul(a, b)` / `@Sub(a, b)` / `@Div(a, b)` / `@Pct(part, total)` / `@Gt(a, b)` / `@Eq(a, b)` / `@If(cond, thenVal, elseVal)`"""


OPENUI_LANG_EXEMPLAR_BUDGET = """已基于校内实时报价锁定了这套搭配方案，可直接拖动预算滑块、调商品件数或点一键预设实时试算。

:::iui
root = Stack([heroShowcase, mainCard, analyticsCard], "column", "l")
$budget = 30
$q1 = 1
$q2 = 1
sub1 = @Mul(13.9, $q1)
sub2 = @Mul(12.0, $q2)
total = @Sum([sub1, sub2])
remain = @Sub($budget, total)
over = @Gt(total, $budget)
heroShowcase = VisualCardBlock([VisualCardItem(BoldText("text", "日式豚骨泡面 · ¥13.90", "北苑4号楼自提", "text", "sm"), "sku-1", "/media/demo-noodle.png", Tag("主食热卖", null, "sm", "success"), "豚骨泡面"), VisualCardItem(BoldText("text", "无糖原叶乌龙茶 · ¥12.00", "学一食堂东侧", "text", "sm"), "sku-2", "/media/demo-tea.png", Tag("零糖解腻", null, "sm", "info"), "乌龙茶")], "carousel")
mainCard = Card([header, kpiBlock, budgetBar, statusCallout, slider, sep, store1Hdr, item1, store2Hdr, item2, presets], "card", "column", "m")
header = CardHeader("30元夜宵搭配工作台", @If(over, "已超预算，拖动滑块或点预设回调", "已锁定 2 家校内门店实时报价"))
kpiBlock = OverviewCardBlock([OverviewCardItem("kpi-b", Text("number", @Yuan($budget), "当前预算", "text", "lg")), OverviewCardItem("kpi-t", Text("number", @Yuan(total), "已选合计", "text", "lg")), OverviewCardItem("kpi-r", Text("number", @Yuan(remain), @If(over, "超出金额", "剩余预算"), "text", "lg"))], "grid")
budgetBar = SingleStackedBarChart(["豚骨泡面", "无糖乌龙", "可用余量"], [sub1, sub2, @If(over, 0, remain)])
statusCallout = Callout(@If(over, "error", "success"), @If(over, "已超预算", "预算内最优"), @If(over, "超出预算，可调减件数或点击下方预设回落预算内", "当前搭配在预算内，调整件数会 0ms 同步底部加购栏"))
slider = CampusBudgetSlider("本轮预算上限", 10, 80, 5, "元", $budget)
sep = Separator()
store1Hdr = InlineHeader("北苑4号楼生活自提站", "门店小计 " + @Yuan(sub1))
item1 = CampusProductRow("sku-1", "日式浓汤豚骨叉烧泡面杯面", "双杯组合 · 库存 60", 13.9, 20, $q1, "/media/demo-noodle.png")
store2Hdr = InlineHeader("学一食堂东侧自提店", "门店小计 " + @Yuan(sub2))
item2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L 宿舍分享瓶 · ¥0.80/100ml · 无糖/低咖啡因 · 库存 49", 12.0, 20, $q2, "/media/demo-tea.png")
presets = Buttons([Button("预算内均衡", Action([@Set($q1, 1), @Set($q2, 1)]), "primary", "normal", "small"), Button("仅保留乌龙茶", Action([@Set($q1, 0), @Set($q2, 1)]), "secondary", "normal", "small"), Button("加量囤货", Action([@Set($q1, 2), @Set($q2, 1)]), "secondary", "normal", "small")], "row")
analyticsCard = Card([anaHdr, anaTabs], "card", "column", "m")
anaHdr = CardHeader("构成与性价比透视", "切换标签查看占比、单价与门店自提小计")
anaTabs = Tabs([TabItem("share", "预算占比", [PieChart(["豚骨泡面", "无糖乌龙"], [sub1, sub2], "donut", "semiCircular")]), TabItem("cmp", "单价对比", [HorizontalBarChart(["无糖乌龙", "豚骨泡面"], [Series("单价(元)", [12.0, 13.9])], "grouped", "元")]), TabItem("store", "自提小计", [EntityList([{left: "北苑4号楼生活自提站", right: @Yuan(sub1), rightVariant: "number"}, {left: "学一食堂东侧自提店", right: @Yuan(sub2), rightVariant: "number"}], "default", {left: "自提门店", right: "小计", rightVariant: "text"}, {left: "合计", right: @Yuan(total), rightVariant: "number"})])])
:::end

这套组合合计 **¥25.90**，覆盖主食与零糖饮品，可直接在上方拖动滑块或点一键预设微调。确认后仅加入购物车，不会自动下单或付款。"""


OPENUI_LANG_EXEMPLAR_COMPARE = """已基于校内现货的糖度、咖啡因与折合单位成本搭建多维对比实验室，切换标签可直观看雷达、能量环与象限分布。

:::iui
root = Stack([heroCompare, labCard, pickCard], "column", "l")
$q1 = 1
$q2 = 1
heroCompare = CompositeCardBlock([CompositeCardItem("sku-1", ImageText("/media/coffee-a.png", "冰萃美式", "12h冰萃美式黑咖啡", "图书馆南门 · 330ml · ¥3.91/100ml", true, "horizontal", 44), [TagBlock(["无糖", "高咖啡因"], "sm"), MetricIndicatorInline("¥12.90", "提神首选")], {price: BoldText("number", "¥12.90", "库存 42", "text", "md")}), CompositeCardItem("sku-2", ImageText("/media/tea-b.png", "无糖乌龙", "无糖原叶乌龙茶", "学一食堂 · 1.5L · ¥0.80/100ml", true, "horizontal", 44), [TagBlock(["无糖", "低咖啡因"], "sm"), MetricIndicatorInline("¥12.00", "每100ml最划算")], {price: BoldText("number", "¥12.00", "库存 49", "text", "md")})], "carousel")
labCard = Card([labHdr, labTabs], "card", "column", "m")
labHdr = CardHeader("风味与性价比多维实验室", "基于真实糖度、咖啡因与单价属性")
labTabs = Tabs([TabItem("bar", "单位成本", [HorizontalBarChart(["无糖原叶乌龙茶", "12h冰萃美式"], [Series("每100ml(元)", [0.8, 3.91])], "grouped", "元")]), TabItem("radar", "多维雷达", [RadarChart(["提神力", "控糖友好", "性价比", "现货充裕"], [Series("12h冰萃美式", [90, 100, 45, 84]), Series("无糖乌龙", [25, 100, 98, 95])])]), TabItem("caffeine", "咖啡因环", [RadialChart(["12h冰萃美式", "无糖乌龙"], [90, 25])]), TabItem("table", "参数一览", [Table([Col("商品", ["无糖原叶乌龙茶", "12h冰萃美式"]), Col("甜度", ["无糖", "无糖"]), Col("咖啡因", ["低", "高"]), Col("单价(元)", [12.0, 12.9], "number")])])])
pickCard = Card([pickHdr, pickPresets, pRow1, pRow2], "card", "column", "m")
pickHdr = CardHeader("快捷选品与件数调节", "点击按钮或步进器实时同步加购栏")
pickPresets = Buttons([Button("性价比选乌龙", Action([@Set($q1, 0), @Set($q2, 1)]), "primary", "normal", "small"), Button("通宵提神选美式", Action([@Set($q1, 1), @Set($q2, 0)]), "secondary", "normal", "small"), Button("两款都要", Action([@Set($q1, 1), @Set($q2, 1)]), "secondary", "normal", "small")], "row")
pRow1 = CampusProductRow("sku-1", "12h冰萃美式黑咖啡", "图书馆南门 · 330ml · 无糖/高咖啡因 · 库存 42", 12.9, 20, $q1, "/media/coffee-a.png")
pRow2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "学一食堂 · 1.5L · ¥0.80/100ml · 无糖/低咖啡因 · 库存 49", 12.0, 20, $q2, "/media/tea-b.png")
:::end

两款均为零糖饮品：追求大容积性价比优先选 **无糖原叶乌龙茶（¥0.80/100ml）**，需要强提神选 **12h冰萃美式**。确认后仅加入购物车，不会自动下单或付款。"""


OPENUI_LANG_EXEMPLAR_GROUP = """已按同行人数与预算搭好可实时缩放的宿舍采购方案，拖动人数或预算滑块即可查看人均分摊与自提动线。

:::iui
root = Stack([groupCard, routeCard], "column", "l")
$people = 4
$budget = 50
$q1 = 2
$q2 = 1
total = @Sum([@Mul(13.9, $q1), @Mul(12.0, $q2)])
perPerson = @Div(total, $people)
remain = @Sub($budget, total)
over = @Gt(total, $budget)
groupCard = Card([gHdr, gKpis, gBar, gSliders, gItem1, gItem2], "card", "column", "m")
gHdr = CardHeader("多人宿舍采购分配器", @If(over, "已超预算，可调减件数或放宽预算", "拖动人数与预算滑块实时算人均"))
gKpis = OverviewCardBlock([OverviewCardItem("k-p", Text("number", @Yuan(perPerson), "人均花费", "text", "lg")), OverviewCardItem("k-t", Text("number", @Yuan(total), "组合总价", "text", "lg")), OverviewCardItem("k-r", Text("number", @Yuan(remain), @If(over, "超出金额", "剩余预算"), "text", "lg"))], "grid")
gBar = SingleStackedBarChart(["主食泡面", "共享饮品", "可用余量"], [@Mul(13.9, $q1), @Mul(12.0, $q2), @If(over, 0, remain)])
gSliders = Stack([CampusBudgetSlider("同行人数", 1, 8, 1, "人", $people), CampusBudgetSlider("总预算上限", 20, 150, 5, "元", $budget)], "column", "s")
gItem1 = CampusProductRow("sku-1", "日式浓汤豚骨叉烧泡面杯面", "北苑4号楼生活自提站 · 双杯组合 · 库存 60", 13.9, 20, $q1, "/media/demo-noodle.png")
gItem2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "学一食堂东侧自提店 · 1.5L 宿舍分享瓶 · 库存 49", 12.0, 20, $q2, "/media/demo-tea.png")
routeCard = Card([rHdr, rSteps], "card", "column", "m")
rHdr = CardHeader("顺路自提路线", "凭订单核销码分点取货")
rSteps = Steps([StepsItem("第1站 · 北苑4号楼生活自提站", "取泡面双杯组合，出宿舍门即达"), StepsItem("第2站 · 学一食堂东侧自提店", "取 1.5L 无糖乌龙茶，回寝顺路带回")])
:::end

按 **4 人** 分摊每人仅需约 **¥9.95**，总价在 50 元预算内，可直接拖动人数或增减件数试算。确认后仅加入购物车，不会自动下单或付款。"""


def _select_openui_exemplar(question: str, *, budget_yuan: float) -> str:
    q = (question or "").strip()
    if any(k in q for k in ("人", "宿舍", "聚会", "看球", "人均", "AA", "社团")):
        return OPENUI_LANG_EXEMPLAR_GROUP
    if any(k in q for k in ("对比", "比价", "横评", "哪个好", "哪款更划算", "咖啡因", "甜度", "象限", "雷达")) and budget_yuan <= 0:
        return OPENUI_LANG_EXEMPLAR_COMPARE
    return OPENUI_LANG_EXEMPLAR_BUDGET


def build_openui_lang_single_stream_prompt(
    question: str,
    locked_draft: dict[str, Any],
    authority: dict[str, Any],
) -> str:
    """构建 OpenUI Lang 原生流式单流提示词：1 次 LLM 流式完成 `lead_md` + `:::iui ... :::end`（OpenUI Lang）+ `tail_md`。"""
    items_payload = []
    for idx, it in enumerate(authority.get("items") or [], start=1):
        if not isinstance(it, dict) or not it.get("tradable", True):
            continue
        sku_id = str(it.get("skuId") or "")
        qty_map = authority.get("proposalQuantities") or {}
        default_ids = set(authority.get("defaultSkuIds") or [])
        init_qty = int(qty_map.get(sku_id, 1 if sku_id in default_ids else 0))
        items_payload.append({
            "var": f"$q{idx}",
            "skuId": sku_id,
            "merchantId": it.get("merchantId") or "",
            "title": it.get("title") or "",
            "storeName": it.get("storeName") or "校内门店",
            "specKey": it.get("specKey") or "",
            "priceYuan": round(int(it.get("priceCent") or 0) / 100.0, 2),
            "priceLabel": it.get("priceLabel") or f"¥{int(it.get('priceCent') or 0) / 100.0:.2f}",
            "unitPriceLabel": it.get("unitPriceLabel") or "",
            "unitPriceYuan": round(int(it.get("unitPriceCent") or 0) / 100.0, 2) if it.get("unitPriceCent") else None,
            "sugarLabel": it.get("sugarLabel") or "",
            "sugarScore": it.get("sugarScore") if it.get("sugarScore") is not None else 0,
            "caffeineLabel": it.get("caffeineLabel") or "",
            "caffeineScore": it.get("caffeineScore") if it.get("caffeineScore") is not None else 0,
            "nonSpicy": bool(it.get("nonSpicy")),
            "badge": it.get("badge") or "",
            "reason": it.get("reason") or "",
            "available": int(it.get("available") or 10),
            "initQty": init_qty,
            "imageUrl": it.get("imageUrl") or "",
        })
    budget_cent = int(authority.get("budgetMaxCent") or 0)
    budget_yuan = round(budget_cent / 100.0, 2) if budget_cent > 0 else 0
    total_cent = int(authority.get("totalCent") or 0)
    remain_yuan = round((budget_cent - total_cent) / 100.0, 2) if budget_cent > 0 else 0
    total_yuan = str(locked_draft.get("totalYuan") or f"¥{total_cent / 100:.2f}")
    catalog_json = json.dumps(
        {
            "planTitle": authority.get("planTitle") or "校内现货搭配方案",
            "budgetYuan": budget_yuan,
            "totalYuan": total_yuan,
            "remainingBudgetYuan": remain_yuan,
            "items": items_payload,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
    chosen_exemplar = _select_openui_exemplar(question, budget_yuan=budget_yuan)
    return "\n".join(
        [
            "本轮推荐方案已完成 Java/MySQL 权威锁价与库存校验。你现在必须在 **单次流式回复** 中输出「1句开场导语 + `:::iui ... :::end`（OpenUI Lang 交互界面）+ 2句买手收尾」（不再调用任何工具）：",
            "",
            "## 强制三段式输出格式（严禁最外层包裹 ```markdown 围栏）",
            "1. **开场导语**：1 句简洁自然的中文，严禁出现英文内部字段名（`skuId`、`priceCent`、`MySQL` 等）。",
            "2. **OpenUI Lang 交互块**：单独另起一行顶格输出 `:::iui`，紧接着输出合法 OpenUI Lang 代码（**第一行必须是 `root = Stack([...])`**），结束后另起一行顶格输出 `:::end`。",
            "   - 必须使用下方权威快照里真实的 `skuId`、`title`、`storeName`、`priceYuan`、`available`、`initQty`、`imageUrl`、`sugarScore`、`caffeineScore`（有非空 `imageUrl` 时优先用 `VisualCardBlock` / `CompositeCardBlock` 展示实拍大图并把 `imageUrl` 传给 `CampusProductRow`），严禁编造商品、图片 URL 或输出 `—` 占位行；",
            "   - 每个商品的初始 `$qN` 必须严格等于快照中的 `initQty`；若 `budgetYuan > 0`，务必定义 `$budget = budgetYuan` 并渲染 `OverviewCardBlock` 3列 KPI + `SingleStackedBarChart` 实时预算构成条 + `Callout` + `CampusBudgetSlider` + 按门店 `InlineHeader` 分组的 `CampusProductRow` + `Buttons` 预设；",
            "   - 若有 ≥2 款商品可比，务必纵向叠加第二张全宽 `Card` 使用 `Tabs` 切换 `PieChart(..., \"donut\", \"semiCircular\")`、`HorizontalBarChart`、`RadarChart`、`RadialChart`、`EntityList` 或 `Table(Col)`！牢记 `TabItem` 内绝不放 `Card`/`Stack`/`CampusProductRow`！",
            "3. **精炼买手收尾**：在 `:::end` 后另起一行，用 2–3 句自然中文点出取舍建议（严禁复读商品列表），最后一句以 **“确认后仅加入购物车，不会自动下单或付款。”** 结束。",
            "",
            OPENUI_LANG_COMPONENT_SPEC,
            "",
            "## 当前已锁定的权威校内商品快照（只读数据源）",
            catalog_json,
            "",
            "## OpenUI Lang 收购演示级黄金范例（严格对齐位置参数与声明提升）",
            chosen_exemplar,
        ]
    )


def build_single_stream_interleaved_prompt(
    question: str,
    locked_draft: dict[str, Any],
    authority: dict[str, Any],
) -> str:
    """构建单流锁后混合输出提示词：1 次 LLM 流式完成 `lead_md` + `:::iui ... :::end` + `tail_md`。"""
    exemplars = select_golden_exemplars(
        question,
        has_candidates=bool(authority.get("items")),
        is_knowledge_only=False,
        limit=2,
    )
    exemplar_text = "\n\n".join(
        f"### 黄金范例：{ex.archetype}（{ex.description}）\n{_format_exemplar_for_single_stream(ex.snippet)}"
        for ex in exemplars
    )
    ordered_slots = []
    for raw in locked_draft.get("items") or []:
        if not isinstance(raw, dict):
            continue
        ordered_slots.append({
            "handle": f"[#{raw.get('slot')}]",
            "slot": raw.get("slot"),
            "skuId": raw.get("skuId"),
            "title": raw.get("title"),
            "specKey": raw.get("specKey") or "",
            "priceYuan": raw.get("priceYuan") or f"¥{int(raw.get('priceCent') or 0) / 100:.2f}",
            "quantity": int(raw.get("quantity") or 1),
            "merchantName": raw.get("merchantName") or "",
        })
    catalog_summary = {
        "draftId": authority.get("draftId"),
        "planTitle": authority.get("planTitle"),
        "budgetMaxCent": authority.get("budgetMaxCent"),
        "totalCent": authority.get("totalCent"),
        "totalYuan": locked_draft.get("totalYuan"),
        "defaultSkuIds": authority.get("defaultSkuIds"),
        "proposalQuantities": authority.get("proposalQuantities"),
        "orderedSlots": ordered_slots,
        "items": authority.get("items"),
    }
    total_yuan = str(locked_draft.get("totalYuan") or f"¥{int(authority.get('totalCent') or 0) / 100:.2f}")
    slot_count = len(ordered_slots)
    layout_route = select_layout_archetype_guidance(question, item_count=len(authority.get("items") or []))
    return "\n".join(
        [
            "本轮推荐方案已完成 Java/MySQL 权威锁价与库存校验。你现在必须在 **单次流式回复** 中使用强边界 `:::iui` 与 `:::end` 一次性完成「开场导语 + 交互组件区 + 锁定清单收尾」三段式输出（不再调用任何工具）：",
            "",
            f"## 本轮推荐布局路由：{layout_route['title']}（`{layout_route['archetype']}`）",
            f"- {layout_route['guidance']}",
            "",
            "## 强制三段式单流输出协议（缺一不可，严禁包裹 ```markdown 外层围栏）",
            "1. **第一段：开场导语（`lead_md`）**",
            "   - 输出 1 句简洁自然的中文开场白，点明已锁定的方案方向与可调交互点；",
            "   - **严禁在开场白硬编码未入选备选商品的价格**，严禁输出任何英文内部字段名（如 `skuId`、`priceCent`、`sugarLevel`、`MySQL`、`BUDGET USED`）。",
            "2. **第二段：交互组件块（`:::iui` ... `:::end`）**",
            "   - 单独另起一行顶格输出 `:::iui`；",
            "   - 紧接着输出 `:::js` ... `:::` 状态与派生计算逻辑，随后按上方推荐布局路由自由组合合法顶层原语（`<Box>`、`<Stack>`、`<Grid>` 或 `<Prose>`，无需千篇一律套厚白底卡片）；",
            "   - 在顶层 JSX 标签严格闭合后，单独另起一行顶格输出 `:::end`！",
            "   - **权威数据与一致性铁律**：所有商品必须从只读全局对象 `__CATALOG__.items` 读取；初始勾选与件数必须 100% 从 `__CATALOG__.defaultSkuIds` 与 `__CATALOG__.proposalQuantities` 初始化，并调用 `syncProposalDraft(chosen, budgetCent > 0 ? { budgetCent } : undefined)`；数字字段（`it.sugarScore`、`it.caffeineScore`）使用 `??` 而非 `||`；`q > 1` 时显示加粗行小计 `¥{((it.priceCent * q) / 100).toFixed(2)}` 及单价×数量；超预算时状态词、圆环与人均花费全部切为 `tone=\"danger\"` 且负数格式化为 `-¥X.XX`；对比表严禁杜撰黑盒 `综合分`；按用户请求的图表类型精确选用 `<BarChart>`、`<DonutChart>`、标准趋势 `<LineChart labels={...} series={...} />` 或二维散点 `<LineChart mode=\"quadrant\" points={...} />`；每个 JSX 变量必须先声明再使用，所有标签严格闭合。",
            "   - **768px 全宽单栏铁律与零空行防呆**：所有主模块（预算工作台、采购清单、`<BarChart>`、`<Table>`）一律全宽单栏纵向堆叠，**严禁把 `<Table>`、`<BarChart>` 或采购清单塞进 `<Grid columns={2}>` 左右并排**（只有 KPI 指标、2×2 商品短卡、快捷预设按钮允许使用 2–3 列 Grid）；`<Table>` 和 `<BarChart>` 的每一行都必须直接从 `__CATALOG__.items` 映射真实 `it.title`、`it.specKey`、`it.priceLabel`、`it.available`，**严禁手写编造或输出商品名为 `—` / `-` 的占位空行**。",
            "   - **视觉克制与呼吸感**：优先用大号 `tabular-nums` 价格层级、语义胶囊与 `<BarChart>` / `<Table>` 呈现商品，非明确要求看商品外观时不要在每行塞入 `<Media>` 缩略图，保持 OpenAI Visual Answers 级清爽留白。",
            "3. **第三段：精炼买手收尾（`tail_md`，严禁复读商品清单）**",
            f"   - 在 `:::end` 之后另起一行，**严禁把上方交互组件里已展示的 {slot_count} 款商品逐条复读成 Markdown 列表**；只用 2–3 句高信息密度的自然中文给出买手取舍建议（说明各款定位差异与当前默认方案实算合计 **{total_yuan}**，提醒可在上方组件直接切换或调件数）；",
            "   - 若前文查询过门店规则/自提营业时间/订单事实，在此一并给出清晰直接的回答；",
            "   - 收尾最后一句必须以 **“确认后仅加入购物车，不会自动下单或付款。”** 结束。",
            "",
            SINGLE_STREAM_COMPONENT_WHITELIST,
            "",
            "## 当前已锁定的权威 `__CATALOG__` 快照（只读数据源）",
            json.dumps(catalog_summary, ensure_ascii=False, separators=(",", ":")),
            "",
            "## 单流 `:::iui ... :::end` 黄金范例参考",
            exemplar_text,
        ]
    )


def build_ui_block_only_repair_prompt(
    question: str,
    broken_ui_source: str,
    error_code: str,
    error_message: str,
) -> str:
    return "\n".join(
        [
            "你刚才生成的 `:::iui ... :::end` 交互工作台代码未通过服务端纯静态 AST 预检（`executesModelJs: false`）。",
            "**重要指令：开场导语与收尾正文已经流式发送给用户，本次局部自修严禁输出任何开场白、解释说明或收尾正文！只输出修复后的 `:::iui` 至 `:::end` 代码块本身！**",
            f"用户原始诉求：{question}",
            f"静态预检错误码：{error_code}",
            f"静态预检精准位置与原因：{error_message}",
            "",
            SINGLE_STREAM_COMPONENT_WHITELIST,
            "",
            "待修复的 UI 代码块：",
            broken_ui_source[:6000],
            "",
            "修复要求：",
            "1. 仅输出 `:::iui` 开头、`:::js ... :::` + 合法顶层原语（`<Box>` / `<Stack>` / `<Grid>` / `<Prose>`）主体、`:::end` 结尾的完整修正 UI 块，**绝不输出任何额外自然语言段落**；",
            "2. 精准修复上述报错（严格对照上方组件属性白名单，补齐未声明变量、删除未授权属性、闭合 JSX 标签、使用 `__CATALOG__.items` / `__CATALOG__.defaultSkuIds` / `__CATALOG__.proposalQuantities` 与 `syncProposalDraft`）。",
        ]
    )


class SingleStreamInterleavedSplitter:
    """Single-stream post-lock splitter using strong line-start `:::iui` / `:::end` delimiters.

    Guarantees:
    - ZERO line-buffering and ZERO false UI triggering on `<`, `>`, or `:` in prose
      (e.g. `价钱<15`, `甜度 < 30`, `A > B`, `比例 1:2` stream immediately token-by-token).
    - Holds back at most a few chars right at line start ONLY while matching a partial prefix of
      `:::iui` or fallback `:::js`.
    - Strips outer `:::iui` and `:::end` delimiter lines so inner `:::js ... :::` + `<Box>...</Box>`
      feeds cleanly to `IncrementalCompileClient` (`4192`).
    - Tolerates fallback line-start `:::js` (closing on `:::end` or balanced root uppercase JSX tag depth 0).
    """

    _IUI_OPEN_LINE_RE = re.compile(r"^[ \t]{0,3}:::iui(?=[ \t\r\n]|$)[^\n]*\n")
    _IUI_OPEN_EOF_RE = re.compile(r"^[ \t]{0,3}:::iui(?=[ \t\r]|$)[^\n]*$")
    _IUI_END_LINE_RE = re.compile(r"^[ \t]{0,3}:::end(?=[ \t\r\n]|$)")
    _JS_OPEN_LINE_RE = re.compile(r"^[ \t]{0,3}:::js(?=[ \t\r\n]|$)[^\n]*\n")
    _JS_OPEN_EOF_RE = re.compile(r"^[ \t]{0,3}:::js(?=[ \t\r]|$)[^\n]*$")
    _JS_OPEN_RE = re.compile(r"^\s*:::js\b")
    _JS_CLOSE_RE = re.compile(r"^\s*:::\s*$")
    _OPEN_HEADER_WAIT_NL_RE = re.compile(r"^:::(?:iui|js)(?:[ \t\r][^\n]{0,24})?$")
    _TAG_TOKEN_RE = re.compile(r"<(/?)([A-Z][A-Za-z0-9]*)(?=[\s/>]|$)")

    def __init__(self) -> None:
        self.phase: str = "lead"  # 'lead' | 'ui' | 'tail'
        self._ui_mode: str = "fenced_iui"  # 'fenced_iui' | 'fallback_js'
        self._buf: str = ""
        self._at_line_start: bool = True
        self._in_js: bool = False
        self._jsx_seen: bool = False
        self._jsx_depth: int = 0
        self._in_quote: str | None = None
        self._escaped: bool = False
        self._in_open_tag: bool = False
        self._attr_brace_depth: int = 0
        self._tag_is_closing: bool = False
        self._tag_name: str = ""
        self._tag_just_slash: bool = False
        self._lead_buf: list[str] = []
        self._ui_buf: list[str] = []
        self._tail_buf: list[str] = []

    @classmethod
    def _is_potential_ui_opener_prefix(cls, buf: str) -> bool:
        if not buf or "\n" in buf:
            return False
        stripped = buf.lstrip(" \t")
        indent = len(buf) - len(stripped)
        if indent > 3:
            return False
        if not stripped:
            return True
        if len(stripped) <= 6 and (":::iui".startswith(stripped) or ":::js".startswith(stripped)):
            return True
        if cls._OPEN_HEADER_WAIT_NL_RE.match(stripped):
            return True
        return False

    def _scan_jsx_chunk(self, text: str) -> None:
        i = 0
        n = len(text)
        while i < n:
            ch = text[i]
            if self._in_quote is not None:
                if self._escaped:
                    self._escaped = False
                elif ch == "\\":
                    self._escaped = True
                elif ch == self._in_quote:
                    self._in_quote = None
                i += 1
                continue
            if ch in ('"', "'", "`"):
                self._in_quote = ch
                i += 1
                continue
            if self._in_open_tag:
                if ch == "{":
                    self._attr_brace_depth += 1
                    self._tag_just_slash = False
                    i += 1
                    continue
                if ch == "}" and self._attr_brace_depth > 0:
                    self._attr_brace_depth -= 1
                    self._tag_just_slash = False
                    i += 1
                    continue
                if self._attr_brace_depth > 0:
                    i += 1
                    continue
                if ch == ">" and not self._tag_is_closing:
                    if not self._tag_just_slash:
                        self._jsx_depth += 1
                        self._jsx_seen = True
                    else:
                        self._jsx_seen = True
                    self._in_open_tag = False
                    self._tag_just_slash = False
                    i += 1
                    continue
                if ch == ">" and self._tag_is_closing:
                    if self._jsx_depth > 0:
                        self._jsx_depth -= 1
                    self._in_open_tag = False
                    self._tag_is_closing = False
                    self._tag_just_slash = False
                    i += 1
                    continue
                if not ch.isspace():
                    self._tag_just_slash = ch == "/"
                i += 1
                continue
            if ch == "<":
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

    def _emit_lead(self, events: list[tuple[str, str]], piece: str) -> None:
        if piece:
            self._lead_buf.append(piece)
            events.append(("lead_md", piece))

    def _emit_tail(self, events: list[tuple[str, str]], piece: str) -> None:
        if piece:
            self._tail_buf.append(piece)
            events.append(("tail_md", piece))

    def feed(self, chunk: str) -> list[tuple[str, str]]:
        events: list[tuple[str, str]] = []
        if not chunk:
            return events
        if self.phase == "tail":
            self._emit_tail(events, chunk)
            return events

        self._buf += chunk
        while self._buf:
            if self.phase == "lead":
                if not self._at_line_start:
                    nl = self._buf.find("\n")
                    if nl == -1:
                        self._emit_lead(events, self._buf)
                        self._buf = ""
                        break
                    piece = self._buf[: nl + 1]
                    self._buf = self._buf[nl + 1 :]
                    self._emit_lead(events, piece)
                    self._at_line_start = True
                    continue

                # Currently at line start
                nl = self._buf.find("\n")
                if nl != -1:
                    line = self._buf[: nl + 1]
                    self._buf = self._buf[nl + 1 :]
                    if self._IUI_OPEN_LINE_RE.match(line):
                        self.phase = "ui"
                        self._ui_mode = "fenced_iui"
                        self._in_js = False
                        continue
                    if self._JS_OPEN_LINE_RE.match(line):
                        self.phase = "ui"
                        self._ui_mode = "fallback_js"
                        self._in_js = True
                        self._ui_buf.append(line)
                        events.append(("ui_chunk", line))
                        continue
                    self._emit_lead(events, line)
                    self._at_line_start = True
                    continue

                # At line start without newline yet: only hold if still a valid prefix of :::iui / :::js
                if self._is_potential_ui_opener_prefix(self._buf):
                    break
                self._emit_lead(events, self._buf)
                self._buf = ""
                self._at_line_start = False
                break

            if self.phase == "ui":
                nl = self._buf.find("\n")
                if nl == -1:
                    break
                line = self._buf[: nl + 1]
                self._buf = self._buf[nl + 1 :]
                if self._IUI_END_LINE_RE.match(line):
                    events.append(("ui_end", ""))
                    self.phase = "tail"
                    continue
                if self._ui_mode == "fenced_iui":
                    if not self._ui_buf and self._IUI_OPEN_LINE_RE.match(line):
                        continue
                    if self._in_js:
                        self._ui_buf.append(line)
                        events.append(("ui_chunk", line))
                        if self._JS_CLOSE_RE.match(line):
                            self._in_js = False
                        continue
                    if self._JS_OPEN_RE.match(line):
                        self._in_js = True
                        self._ui_buf.append(line)
                        events.append(("ui_chunk", line))
                        continue
                    # Safety net if model closed root </Box> and forgot :::end before starting Chinese prose
                    stripped_line = line.strip()
                    if (
                        self._jsx_seen
                        and self._jsx_depth == 0
                        and stripped_line
                        and not stripped_line.startswith(("<", "{", "}", ")", ";", "/"))
                    ):
                        events.append(("ui_end", ""))
                        self.phase = "tail"
                        self._emit_tail(events, line)
                        continue
                    self._scan_jsx_chunk(line)
                    self._ui_buf.append(line)
                    events.append(("ui_chunk", line))
                    continue

                # fallback_js mode
                if self._in_js:
                    self._ui_buf.append(line)
                    events.append(("ui_chunk", line))
                    if self._JS_CLOSE_RE.match(line):
                        self._in_js = False
                else:
                    self._scan_jsx_chunk(line)
                    self._ui_buf.append(line)
                    events.append(("ui_chunk", line))
                    if self._jsx_seen and self._jsx_depth == 0:
                        events.append(("ui_end", ""))
                        self.phase = "tail"
                continue

            if self.phase == "tail":
                self._emit_tail(events, self._buf)
                self._buf = ""
        return events

    def finalize(self) -> list[tuple[str, str]]:
        events: list[tuple[str, str]] = []
        if self._buf:
            if self.phase == "lead":
                if self._at_line_start and self._IUI_OPEN_EOF_RE.match(self._buf):
                    self.phase = "ui"
                    events.append(("ui_end", ""))
                    self.phase = "tail"
                elif self._at_line_start and self._JS_OPEN_EOF_RE.match(self._buf):
                    self.phase = "ui"
                    self._ui_buf.append(self._buf)
                    events.append(("ui_chunk", self._buf))
                    events.append(("ui_end", ""))
                    self.phase = "tail"
                else:
                    self._emit_lead(events, self._buf)
            elif self.phase == "ui":
                if not self._IUI_END_LINE_RE.match(self._buf):
                    self._ui_buf.append(self._buf)
                    events.append(("ui_chunk", self._buf))
                events.append(("ui_end", ""))
                self.phase = "tail"
            else:
                self._emit_tail(events, self._buf)
            self._buf = ""
        elif self.phase == "ui":
            events.append(("ui_end", ""))
            self.phase = "tail"
        return events

    @property
    def ui_source(self) -> str:
        return "".join(self._ui_buf)

    @property
    def lead_source(self) -> str:
        return "".join(self._lead_buf)

    @property
    def tail_source(self) -> str:
        return "".join(self._tail_buf)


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
        url = f"{self.base_url}/api/compile/session/push"
        try:
            if urllib_request.urlopen is not _ORIG_URLOPEN:
                req = urllib_request.Request(
                    url,
                    data=body,
                    headers=self._headers(),
                    method="POST",
                )
                with urllib_request.urlopen(req, timeout=8.0) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            resp = _get_compiler_http_client().post(url, content=body, headers=self._headers(), timeout=8.0)
            if resp.status_code >= 400:
                raise RuntimeError(f"IUI_COMPILER_UNREACHABLE: HTTP {resp.status_code}")
            return resp.json()
        except (URLError, TimeoutError, OSError, httpx.HTTPError) as exc:
            raise RuntimeError(f"IUI_COMPILER_UNREACHABLE: {exc}") from exc

    def dispose(self) -> None:
        try:
            body = json.dumps({"sessionId": self.session_id}).encode("utf-8")
            url = f"{self.base_url}/api/compile/session/dispose"
            if urllib_request.urlopen is not _ORIG_URLOPEN:
                req = urllib_request.Request(
                    url,
                    data=body,
                    headers=self._headers(),
                    method="POST",
                )
                with urllib_request.urlopen(req, timeout=2.0):
                    pass
            else:
                _get_compiler_http_client().post(url, content=body, headers=self._headers(), timeout=2.0)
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


def _infer_sugar_and_caffeine(
    title: str,
    spec_key: str,
    sugar_raw: str,
    caffeine_raw: str,
) -> tuple[str, int, str, int]:
    """优先使用结构化属性；当未配置结构化字段时，基于权威锁定标题与规格词做确定性特征映射，避免象限图全员坍缩到 y=50。"""
    text = f"{title} {spec_key}".strip().lower()
    if sugar_raw:
        if "free" in sugar_raw or sugar_raw in ("zero", "none", "0"):
            sugar_label, sugar_score = ("无糖", 0)
        elif "low" in sugar_raw:
            sugar_label, sugar_score = ("低糖", 25)
        elif "high" in sugar_raw or "full" in sugar_raw:
            sugar_label, sugar_score = ("偏甜", 75)
        else:
            sugar_label, sugar_score = ("常规", 50)
    else:
        if any(k in text for k in ("无糖", "0糖", "零糖", "无蔗糖", "美式", "黑咖啡", "矿泉水", "天然水", "纯净水", "纯牛奶", "鲜纯牛奶")):
            sugar_label, sugar_score = ("无糖", 0)
        elif any(k in text for k in ("低糖", "微糖", "少糖", "三分糖", "冷泡", "茉莉", "绿茶", "乌龙", "白茶", "普洱")):
            sugar_label, sugar_score = ("低糖", 20)
        elif any(k in text for k in ("生椰", "燕麦", "拿铁", "微甜", "鲜切", "果切", "草莓", "芒果", "蓝莓", "酸奶")):
            sugar_label, sugar_score = ("微甜", 55)
        elif any(k in text for k in ("奶茶", "全糖", "黑巧", "巧克力", "曲奇", "可乐", "雪碧", "果汁")):
            sugar_label, sugar_score = ("偏甜", 75)
        else:
            sugar_label, sugar_score = ("常规", 50)

    if caffeine_raw:
        if caffeine_raw in ("none", "zero", "caffeine_free"):
            caffeine_label, caffeine_score = ("无咖啡因", 0)
        elif caffeine_raw == "low":
            caffeine_label, caffeine_score = ("低咖啡因", 25)
        elif caffeine_raw == "high":
            caffeine_label, caffeine_score = ("高咖啡因", 85)
        else:
            caffeine_label, caffeine_score = ("中咖啡因", 55)
    else:
        if any(k in text for k in ("冰萃", "美式", "黑咖啡", "浓缩", "冷萃咖啡")):
            caffeine_label, caffeine_score = ("高咖啡因", 85)
        elif any(k in text for k in ("拿铁", "摩卡", "卡布", "咖啡")):
            caffeine_label, caffeine_score = ("中咖啡因", 55)
        elif any(k in text for k in ("乌龙", "绿茶", "红茶", "茉莉", "原叶茶", "茗茶", "抹茶", "茶饮")):
            caffeine_label, caffeine_score = ("低咖啡因", 25)
        else:
            caffeine_label, caffeine_score = ("无咖啡因", 0)

    return sugar_label, sugar_score, caffeine_label, caffeine_score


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
        title_str = str(raw.get("title") or "")
        spec_str = str(raw.get("specKey") or "")
        sugar_raw = str(attrs.get("sugarLevel") or "").strip().lower()
        caffeine_raw = str(attrs.get("caffeine") or "").strip().lower()
        sugar_label, sugar_score, caffeine_label, caffeine_score = _infer_sugar_and_caffeine(
            title_str, spec_str, sugar_raw, caffeine_raw
        )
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


_ORIG_BUILD_LOCKED_IUI_PROGRAM = build_locked_intelligent_ui_program


_STRIP_IUI_FENCE_LINE_RE = re.compile(r"(?m)^[ \t]{0,3}:::(?:iui|end)(?=[ \t\r]*$).*$\n?")


def repair_intelligent_ui_block_only(
    provider: Any,
    *,
    question: str,
    broken_ui_source: str,
    error_code: str,
    error_message: str,
    authority: dict[str, Any],
    locked_draft: dict[str, Any] | None = None,
    msg_id: str | None = None,
    conversation_id: str = "guide",
    pass1_high_ver: int = 0,
    lead_markdown: str = "",
    tail_markdown: str = "",
    ttfp_ms: int | None = None,
    stream_frames: int = 0,
    started_mono: float | None = None,
    service_key: str | None = None,
    cancel_event: threading.Event | None = None,
    llm_meta: Any | None = None,
) -> dict[str, Any] | None:
    """局部 UI 块单次自修：仅请求修正 `:::iui ... :::end` UI 块，绝不撤回或重发任何已流式输出的散文。"""
    draft_id = str(authority.get("draftId") or (locked_draft or {}).get("draftId") or "draft")
    effective_msg_id = msg_id or f"iui-{draft_id[:16]}"
    t0 = started_mono if started_mono is not None else time.perf_counter()
    surgical_prompt = build_ui_block_only_repair_prompt(
        question=question,
        broken_ui_source=broken_ui_source,
        error_code=error_code,
        error_message=error_message,
    )
    repair_payload = {
        "question": question,
        "errorCode": error_code,
        "errorMessage": error_message,
        "__CATALOG__": {
            "defaultSkuIds": authority.get("defaultSkuIds"),
            "proposalQuantities": authority.get("proposalQuantities"),
            "budgetMaxCent": authority.get("budgetMaxCent"),
            "items": authority.get("items"),
        },
        "instruction": "只输出 `:::iui` ... `:::end` 代码块，严禁输出任何开场或收尾正文。",
    }

    client = IncrementalCompileClient(
        f"{effective_msg_id}-r1",
        conversation_id,
        effective_msg_id,
        service_key=service_key,
    )
    splitter = SingleStreamInterleavedSplitter()
    raw_parts: list[str] = []
    ui_chunks: list[str] = []
    stream_iter: Any = None

    def _check_cancel() -> None:
        if cancel_event is not None and cancel_event.is_set():
            from .agent_loop import AgentTurnCancelled
            raise AgentTurnCancelled("Intelligent UI repair cancelled")

    try:
        if hasattr(provider, "stream_complete"):
            stream_iter = provider.stream_complete(surgical_prompt, repair_payload, json_mode=False)
            for token in stream_iter:
                _check_cancel()
                if not token:
                    continue
                raw_parts.append(token)
                for kind, piece in splitter.feed(token):
                    if kind == "ui_chunk" and piece:
                        ui_chunks.append(piece)
        elif hasattr(provider, "stream_agent_messages"):
            repair_msgs = [
                {"role": "system", "content": surgical_prompt},
                {"role": "user", "content": json.dumps(repair_payload, ensure_ascii=False, separators=(",", ":"))},
            ]
            stream_iter = provider.stream_agent_messages(
                repair_msgs,
                tools=None,
                tool_choice=None,
                meta_sink=llm_meta,
                cancel_check=(cancel_event.is_set if cancel_event is not None else None),
                call_role="iui_repair",
            )
            for chunk in stream_iter:
                _check_cancel()
                if getattr(chunk, "kind", "") == "content" and getattr(chunk, "text", ""):
                    tok = chunk.text
                    raw_parts.append(tok)
                    for kind, piece in splitter.feed(tok):
                        if kind == "ui_chunk" and piece:
                            ui_chunks.append(piece)
        else:
            return None

        for kind, piece in splitter.finalize():
            if kind == "ui_chunk" and piece:
                ui_chunks.append(piece)

        ui_src = "".join(ui_chunks).strip()
        if not ui_src:
            fallback_raw = _STRIP_IUI_FENCE_LINE_RE.sub("", "".join(raw_parts)).strip()
            if has_interactive_markup(fallback_raw):
                ui_src = fallback_raw
        if not ui_src or not has_interactive_markup(ui_src):
            return None

        compiled = client.push_chunk(ui_src, is_final=True)
        if not isinstance(compiled, dict):
            return None
        r_prog = compiled.get("program")
        if not isinstance(r_prog, dict) or not r_prog.get("code"):
            return None
        v2 = compiled.get("staticVerify") if isinstance(compiled.get("staticVerify"), dict) else None
        if v2 is None:
            if service_key:
                try:
                    v2 = verify_program_in_quickjs(r_prog, authority, service_key=service_key)
                except TypeError:
                    v2 = verify_program_in_quickjs(r_prog, authority)
            else:
                v2 = verify_program_in_quickjs(r_prog, authority)
        if not (isinstance(v2, dict) and v2.get("ok")):
            return None

        repaired_prog = dict(r_prog)
        repaired_prog["programVersion"] = max(int(repaired_prog.get("programVersion") or 1), int(pass1_high_ver) + 1)
        total_ms = round((time.perf_counter() - t0) * 1000)
        out_payload: dict[str, Any] = {
            "protocolVersion": "genui-iui-v1",
            "messageId": effective_msg_id,
            "conversationId": conversation_id,
            "draftId": authority["draftId"],
            "draftHash": authority["draftHash"],
            "authority": authority,
            "program": repaired_prog,
            "skeleton": False,
            "streaming": False,
            "leadMarkdown": lead_markdown,
            "tailMarkdown": tail_markdown,
            "telemetry": {
                "ttfpMs": ttfp_ms if ttfp_ms is not None else total_ms,
                "totalMs": total_ms,
                "streamFrames": stream_frames,
                "firstCompileOk": False,
                "repaired": True,
                "executesModelJs": False,
            },
        }
        if locked_draft is not None:
            out_payload["lockedDraft"] = locked_draft
        return out_payload
    except Exception as exc:
        from .agent_loop import AgentTurnCancelled
        if isinstance(exc, AgentTurnCancelled):
            raise
        return None
    finally:
        if stream_iter is not None and hasattr(stream_iter, "close"):
            try:
                stream_iter.close()
            except Exception:
                pass
        client.dispose()
