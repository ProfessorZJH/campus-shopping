"""首页推荐离线对照实验。

固定合成交互快照与全局时间切点，解析生产 mapper (`icatalogquerydao_mapper.xml`) 的 `<choose>` SQL，
在 `warm`（温启动用户）、`cold_user`（新用户冷启动）、`new_item`（新商品冷启动）三组切片上，
对照 `popular`、`content_basic`、`content_attr`、`item_cf`、`hybrid_v4` 五组策略。
"""
from __future__ import annotations

import argparse
import json
import math
import random
import re
import sqlite3
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAPPER = ROOT / 'campus-shopping-app/src/main/resources/mybatis/mapper/icatalogquerydao_mapper.xml'

STRATEGIES = ('popular', 'content_basic', 'content_attr', 'item_cf', 'hybrid_v4')

FLAVORS = ('original', 'sweet', 'savory', 'spicy', 'mint')
SUGAR_LEVELS = ('sugar_free', 'low_sugar', 'regular')
CAFFEINE_LEVELS = ('none', 'low', 'high')
SCENARIO_CLUSTERS = (
    ('morning', 'study'),
    ('study', 'exam'),
    ('late_night', 'dorm'),
    ('lunch', 'dorm'),
    ('sport', 'morning'),
)
TRAIT_CLUSTERS = (
    ('refreshing', 'portable'),
    ('value', 'portable'),
    ('filling', 'instant'),
    ('filling', 'value'),
    ('refreshing', 'quiet'),
)


def _attr_tokens(raw_json: str | None) -> set[str]:
    if not raw_json:
        return set()
    try:
        data = json.loads(raw_json)
    except Exception:
        return set()
    if not isinstance(data, dict):
        return set()
    tokens: set[str] = set()
    for scalar_key in ('flavor', 'sugarLevel', 'caffeine', 'brand'):
        val = str(data.get(scalar_key) or '').strip()
        if val:
            tokens.add(f'{scalar_key}:{val}')
    for list_key in ('dietaryTags', 'scenarios', 'traits'):
        vals = data.get(list_key)
        if isinstance(vals, list):
            for v in vals:
                clean = str(v or '').strip()
                if clean:
                    tokens.add(f'{list_key}:{clean}')
    return tokens


def attr_jaccard(json_a: str | None, json_b: str | None) -> float:
    """计算两个商品结构化属性 JSON 的 Jaccard 相似度（0.0 ~ 1.0）。"""
    a = _attr_tokens(json_a)
    b = _attr_tokens(json_b)
    if not a or not b:
        return 0.0
    union = len(a | b)
    return (len(a & b) / union) if union else 0.0


def _render_mybatis_node(
    node: ET.Element,
    sql_fragments: dict[str, ET.Element],
    views: list[str],
) -> str:
    parts: list[str] = []
    if node.text:
        parts.append(node.text)
    for child in node:
        tag = child.tag
        if tag == 'include':
            refid = child.get('refid') or ''
            if refid not in sql_fragments:
                raise ValueError(f'Missing <sql id="{refid}"> fragment in mapper XML')
            parts.append(_render_mybatis_node(sql_fragments[refid], sql_fragments, views))
        elif tag == 'if':
            test_expr = child.get('test') or ''
            if 'recentIds' in test_expr:
                if views:
                    parts.append(_render_mybatis_node(child, sql_fragments, views))
            else:
                parts.append(_render_mybatis_node(child, sql_fragments, views))
        elif tag == 'foreach':
            parts.append('(' + ','.join('?' for _ in views) + ')')
        else:
            parts.append(_render_mybatis_node(child, sql_fragments, views))
        if child.tail:
            parts.append(child.tail)
    return ''.join(parts)


def parse_mapper_home_branches(
    views: list[str],
    mapper_path: Path = MAPPER,
) -> tuple[str, str]:
    """解析生产 mapper `homeRecommendationIds` 的 `<choose>` 匿名冷启动与个性化分支。"""
    mapper = ET.parse(mapper_path).getroot()
    query = mapper.find("select[@id='homeRecommendationIds']")
    if query is None:
        raise ValueError('Mapper 缺少 select[@id="homeRecommendationIds"]')

    sql_fragments = {
        el.get('id'): el
        for el in mapper.findall('sql')
        if el.get('id')
    }

    choose = query.find('choose')
    if choose is not None:
        when_node = choose.find('when')
        otherwise_node = choose.find('otherwise')
        if when_node is None or otherwise_node is None:
            raise ValueError('homeRecommendationIds <choose> 缺少 <when> 或 <otherwise>')
        anon_sql = _render_mybatis_node(when_node, sql_fragments, []).strip()
        personal_sql = _render_mybatis_node(otherwise_node, sql_fragments, views).strip()
    else:
        personal_sql = _render_mybatis_node(query, sql_fragments, views).strip()
        anon_sql = personal_sql

    return anon_sql, personal_sql


def _strip_terminal_order_limit(sql: str) -> str:
    match = re.search(
        r'(\bORDER\s+BY\s+[^\r\n;]+?\bLIMIT\s+(?:8|#\{limit\})\s*;?\s*)$',
        sql,
        flags=re.IGNORECASE,
    )
    if not match:
        raise ValueError('生产排序尾部结构已变更，未找到 ORDER BY ... LIMIT 8')
    return sql[:match.start(1)].strip()


def ranking_sql(views: list[str], anonymous: bool = False, mapper_path: Path = MAPPER) -> str:
    """从生产 mapper XML 解析可用于 SQLite 执测的 CTE + SELECT 前缀（不含 ORDER BY / LIMIT）。"""
    anon_raw, personal_raw = parse_mapper_home_branches(views, mapper_path=mapper_path)
    raw = anon_raw if anonymous else personal_raw
    stripped = _strip_terminal_order_limit(raw)
    return stripped.replace('#{userId}', '?')


def _build_eval_query(views: list[str], mapper_path: Path = MAPPER) -> str:
    """基于生产 mapper `<otherwise>` CTE 拓展结构化属性特征与新品冷启动加分表达式。"""
    prefix = ranking_sql(views, anonymous=False, mapper_path=mapper_path)
    tail_match = re.search(r'\bSELECT\s+id\s+FROM\s+cat_ranked\s*$', prefix, flags=re.IGNORECASE)
    if not tail_match:
        raise ValueError('生产 mapper 未以 SELECT id FROM cat_ranked 结尾，请同步对照实验')
    cte_sql = prefix[:tail_match.start()].rstrip()
    return (
        cte_sql
        + """,
cat_content_eval AS (
    SELECT
        a.id,
        COALESCE(SUM(seed.strength * (
            CASE WHEN a.category_code = seed.category_code THEN 0.7 ELSE 0.0 END
            + 0.3 * LEAST(a.price, seed.price) / GREATEST(a.price, seed.price, 1)
        )), 0.0) AS content_basic_score,
        COALESCE(SUM(seed.strength * (
            CASE WHEN a.category_code = seed.category_code THEN 0.45 ELSE 0.0 END
            + 0.35 * ATTR_JACCARD(pa.attributes_json, ps.attributes_json)
            + 0.20 * LEAST(a.price, seed.price) / GREATEST(a.price, seed.price, 1)
        )), 0.0) AS content_attr_score
    FROM cat_candidates a
    JOIN cat_product pa ON pa.id = a.id
    LEFT JOIN cat_seeds seed ON 1 = 1
    LEFT JOIN cat_product ps ON ps.id = seed.id
    GROUP BY a.id
),
cat_eval_ranked AS (
    SELECT
        r.id,
        r.category_code,
        r.units,
        r.category_position,
        r.cf_score,
        ce.content_basic_score,
        ce.content_attr_score,
        p.is_new_item,
        CASE
            WHEN r.units <= 2 AND p.is_new_item = 1
            THEN 0.35 * (0.4 + ce.content_attr_score)
            ELSE 0.0
        END AS new_item_boost
    FROM cat_ranked r
    JOIN cat_content_eval ce ON ce.id = r.id
    JOIN cat_product p ON p.id = r.id
)
SELECT
    id,
    is_new_item,
    units,
    category_position,
    content_basic_score,
    content_attr_score,
    cf_score,
    new_item_boost,
    (content_attr_score + cf_score + new_item_boost) AS hybrid_v4_score
FROM cat_eval_ranked
"""
    )


def _register_sqlite_udfs(db: sqlite3.Connection) -> None:
    db.create_function('LEAST', 2, lambda a, b: min(a, b) if (a is not None and b is not None) else None)
    db.create_function('GREATEST', 3, lambda a, b, c: max(a, b, c) if None not in (a, b, c) else None)
    db.create_function('SQRT', 1, lambda x: math.sqrt(x) if x is not None else None)
    db.create_function('ATTR_JACCARD', 2, attr_jaccard)


def fixture(seed: int):
    rng = random.Random(seed)
    db = sqlite3.connect(':memory:')
    _register_sqlite_udfs(db)
    db.executescript(
        """
        CREATE TABLE cat_product(
            id TEXT PRIMARY KEY,
            merchant_id TEXT,
            category_code INTEGER,
            status TEXT,
            attributes_json TEXT,
            created_at TEXT,
            is_new_item INTEGER DEFAULT 0
        );
        CREATE TABLE mer_merchant(id TEXT PRIMARY KEY, status TEXT);
        CREATE TABLE cat_sku(id TEXT PRIMARY KEY, product_id TEXT, status TEXT, price_cent INTEGER, store_id TEXT);
        CREATE TABLE inv_stock_balance(sku_id TEXT PRIMARY KEY, store_id TEXT, on_hand INTEGER, reserved INTEGER);
        CREATE TABLE cat_product_favorite(user_id TEXT, product_id TEXT);
        CREATE TABLE trd_cart_item(user_id TEXT, sku_id TEXT);
        CREATE TABLE trd_order(id INTEGER PRIMARY KEY, buyer_id TEXT, status TEXT);
        CREATE TABLE trd_order_item(order_id INTEGER, sku_id TEXT, quantity INTEGER);
        INSERT INTO mer_merchant VALUES ('m', 'ACTIVE');
        """
    )

    products = list(range(60))
    established_count = 48
    new_item_ids: set[str] = set()
    product_meta: dict[str, tuple[int, int]] = {}

    for p in products:
        pid = f'p{p:02}'
        category = p % 6
        cluster = (p // 6) % 5
        is_new = 1 if p >= established_count else 0
        if is_new:
            new_item_ids.add(pid)
        attrs = {
            'flavor': FLAVORS[cluster],
            'sugarLevel': SUGAR_LEVELS[cluster % len(SUGAR_LEVELS)],
            'caffeine': CAFFEINE_LEVELS[cluster % len(CAFFEINE_LEVELS)],
            'scenarios': list(SCENARIO_CLUSTERS[cluster]),
            'traits': list(TRAIT_CLUSTERS[cluster]),
        }
        created_at = '2026-12-14T10:00:00' if is_new else '2026-10-01T10:00:00'
        db.execute(
            'INSERT INTO cat_product VALUES (?, ?, ?, ?, ?, ?, ?)',
            (pid, 'm', category, 'PUBLISHED', json.dumps(attrs, ensure_ascii=False), created_at, is_new),
        )
        # 同一簇商品价格相近，强化真实校园消费分层
        base_price = (6 + cluster * 8 + rng.randrange(0, 8)) * 100
        db.execute('INSERT INTO cat_sku VALUES (?, ?, ?, ?, ?)', (pid, pid, 'ACTIVE', base_price, 'store'))
        db.execute('INSERT INTO inv_stock_balance VALUES (?, ?, ?, ?)', (pid, 'store', 100, 0))
        product_meta[pid] = (category, cluster)

    established_indices = [p for p in products if p < established_count]
    cases = []
    for user in range(100):
        actor = f'u{user}'
        user_cat, user_cluster = rng.randrange(6), rng.randrange(5)
        train_weights = [
            1 + 6 * (p % 6 == user_cat) + 6 * (((p // 6) % 5) == user_cluster)
            for p in products
        ]

        remaining_train = established_indices.copy()

        def draw_train() -> str:
            idx = rng.choices(remaining_train, weights=[train_weights[i] for i in remaining_train])[0]
            remaining_train.remove(idx)
            return f'p{idx:02}'

        views: list[str] = []
        interacted: set[str] = set()
        is_cold_user = user >= 80
        if not is_cold_user:
            for action in ('view', 'view', 'favorite', 'cart', 'buy', 'buy'):
                pid = draw_train()
                interacted.add(pid)
                if action == 'view':
                    views.append(pid)
                elif action == 'buy':
                    order = db.execute("INSERT INTO trd_order(buyer_id,status) VALUES (?,'PAID')", (actor,))
                    db.execute('INSERT INTO trd_order_item VALUES (?,?,1)', (order.lastrowid, pid))
                elif action == 'cart':
                    db.execute('INSERT INTO trd_cart_item VALUES (?,?)', (actor, pid))
                else:
                    db.execute('INSERT INTO cat_product_favorite VALUES (?,?)', (actor, pid))

        # 全局时间切点后的留出购买（不写入训练集），包含既定老品与零交互新品。
        remaining_holdout = [p for p in products if f'p{p:02}' not in interacted]

        def draw_holdout() -> str:
            holdout_weights = [
                (1 + 6 * (p % 6 == user_cat) + 7 * (((p // 6) % 5) == user_cluster))
                * (1.6 if p >= established_count else 1.0)
                for p in remaining_holdout
            ]
            idx = rng.choices(remaining_holdout, weights=holdout_weights)[0]
            remaining_holdout.remove(idx)
            return f'p{idx:02}'

        relevant = {draw_holdout(), draw_holdout()}
        cohort = 'cold_user' if is_cold_user else 'warm'
        cases.append((actor, views, relevant, cohort))

    return db, cases, len(products), new_item_ids


def ndcg_at_k(predicted_list: list[str], relevant: set[str], k: int) -> float:
    if not relevant or k <= 0:
        return 0.0
    dcg = 0.0
    for rank, pid in enumerate(predicted_list[:k]):
        if pid in relevant:
            dcg += 1.0 / math.log2(rank + 2)
    ideal_hits = min(len(relevant), k)
    idcg = sum(1.0 / math.log2(rank + 2) for rank in range(ideal_hits))
    return (dcg / idcg) if idcg > 0 else 0.0


def _rank_candidates_for_strategy(
    rows: list[sqlite3.Row],
    strategy: str,
    k: int,
) -> list[str]:
    if strategy == 'popular':
        ordered = sorted(
            rows,
            key=lambda r: (-int(r['units']), int(r['category_position']), str(r['id'])),
        )
        return [str(r['id']) for r in ordered[:k]]

    if strategy == 'content_basic':
        ordered = sorted(
            rows,
            key=lambda r: (
                -float(r['content_basic_score']),
                -int(r['units']),
                int(r['category_position']),
                str(r['id']),
            ),
        )
        return [str(r['id']) for r in ordered[:k]]

    if strategy == 'content_attr':
        ordered = sorted(
            rows,
            key=lambda r: (
                -float(r['content_attr_score']),
                -int(r['units']),
                int(r['category_position']),
                str(r['id']),
            ),
        )
        return [str(r['id']) for r in ordered[:k]]

    if strategy == 'item_cf':
        ordered = sorted(
            rows,
            key=lambda r: (
                -float(r['cf_score']),
                -int(r['units']),
                int(r['category_position']),
                str(r['id']),
            ),
        )
        return [str(r['id']) for r in ordered[:k]]

    if strategy == 'hybrid_v4':
        # 主榜按 (content_attr + cf + new_item_boost) 排序，同时保证最多 2 个受控新品冷启动探索槽位
        ordered = sorted(
            rows,
            key=lambda r: (
                -float(r['hybrid_v4_score']),
                -int(r['units']),
                int(r['category_position']),
                str(r['id']),
            ),
        )
        max_explore = min(2, max(1, k // 4))
        top_k: list[sqlite3.Row] = []
        new_count = 0
        for row in ordered:
            if int(row['is_new_item']) == 1:
                if new_count >= max_explore:
                    continue
                new_count += 1
            top_k.append(row)
            if len(top_k) >= k:
                break

        if new_count < max_explore and len(top_k) > 0:
            picked_ids = {str(r['id']) for r in top_k}
            eligible_new = sorted(
                (
                    r
                    for r in rows
                    if int(r['is_new_item']) == 1
                    and int(r['units']) <= 2
                    and str(r['id']) not in picked_ids
                ),
                key=lambda r: (
                    -float(r['new_item_boost']),
                    -float(r['content_attr_score']),
                    int(r['category_position']),
                    str(r['id']),
                ),
            )
            needed = min(max_explore - new_count, len(eligible_new), len(top_k))
            if needed > 0:
                kept_established = [r for r in top_k if int(r['is_new_item']) == 0]
                kept_new = [r for r in top_k if int(r['is_new_item']) == 1]
                injected = eligible_new[:needed]
                slot_limit = max(0, k - len(kept_new) - len(injected))
                top_k = kept_established[:slot_limit] + kept_new + injected

        return [str(r['id']) for r in top_k[:k]]

    raise ValueError(f'Unknown strategy: {strategy}')


def _verify_mapper_execution(db: sqlite3.Connection, k: int) -> None:
    """校验生产 mapper 的 <when> 匿名分支与 <otherwise> 个性化分支均可在 SQLite 原样执行。"""
    anon_sql = ranking_sql([], anonymous=True) + ' ORDER BY units DESC, category_position, id LIMIT ?'
    anon_rows = db.execute(anon_sql, (k,)).fetchall()
    if not anon_rows:
        raise RuntimeError('生产 mapper <when> 匿名分支未返回可用候选')

    personal_sql = ranking_sql(['p00'], anonymous=False) + ' ORDER BY (content_score + cf_score) DESC, units DESC, category_position, id LIMIT ?'
    personal_rows = db.execute(personal_sql, ('u0', 'p00', k)).fetchall()
    if not personal_rows:
        raise RuntimeError('生产 mapper <otherwise> 个性化分支未返回可用候选')


def evaluate(seed: int, k: int) -> dict:
    db, cases, catalog_size, new_item_ids = fixture(seed)
    db.row_factory = sqlite3.Row
    _verify_mapper_execution(db, k)

    metrics = []
    for strategy in STRATEGIES:
        per_user_records = []
        for actor, views, relevant, cohort in cases:
            eval_sql = _build_eval_query(views)
            rows = db.execute(eval_sql, (actor, *views)).fetchall()
            predicted_list = _rank_candidates_for_strategy(rows, strategy, k)
            predicted_set = set(predicted_list)
            hits = len(predicted_set & relevant)
            rel_new = relevant & new_item_ids
            new_exposed = len(predicted_set & new_item_ids)
            per_user_records.append(
                {
                    'cohort': cohort,
                    'precision': hits / k,
                    'recall': hits / len(relevant),
                    'ndcg': ndcg_at_k(predicted_list, relevant, k),
                    'predicted': predicted_set,
                    'predicted_list': predicted_list,
                    'rel_new': rel_new,
                    'new_exposed_ratio': new_exposed / k,
                }
            )

        for cohort in ('all', 'warm', 'cold_user'):
            group = [r for r in per_user_records if cohort == 'all' or r['cohort'] == cohort]
            n = len(group)
            metrics.append(
                dict(
                    strategy=strategy,
                    cohort=cohort,
                    users=n,
                    precision=round(sum(r['precision'] for r in group) / n, 4),
                    recall=round(sum(r['recall'] for r in group) / n, 4),
                    ndcg=round(sum(r['ndcg'] for r in group) / n, 4),
                    coverage=round(len(set.union(*(r['predicted'] for r in group))) / catalog_size, 4),
                    new_item_exposure_rate=round(
                        sum(r['new_exposed_ratio'] for r in group) / n, 4
                    ),
                )
            )

        # 新商品冷启动切片：聚焦留出购买中包含 0 训练交互新品的用户，检验 NewItemExposureRate@K 与 NewItemRecall@K
        new_item_group = [r for r in per_user_records if r['rel_new']]
        n_new = len(new_item_group)
        new_item_exposure_all = sum(r['new_exposed_ratio'] for r in per_user_records) / len(
            per_user_records
        )
        if n_new > 0:
            new_hits = [len(r['predicted'] & r['rel_new']) for r in new_item_group]
            new_recalls = [
                len(r['predicted'] & r['rel_new']) / len(r['rel_new']) for r in new_item_group
            ]
            new_ndcgs = [
                ndcg_at_k(r['predicted_list'], r['rel_new'], k) for r in new_item_group
            ]
            new_cov = len(set.union(*(r['predicted'] for r in new_item_group)) & new_item_ids) / len(
                new_item_ids
            )
            metrics.append(
                dict(
                    strategy=strategy,
                    cohort='new_item',
                    users=n_new,
                    new_items=len(new_item_ids),
                    precision=round(sum(h / k for h in new_hits) / n_new, 4),
                    recall=round(sum(new_recalls) / n_new, 4),
                    ndcg=round(sum(new_ndcgs) / n_new, 4),
                    coverage=round(new_cov, 4),
                    new_item_exposure_rate=round(new_item_exposure_all, 4),
                    new_item_recall=round(sum(new_recalls) / n_new, 4),
                )
            )

    db.close()
    return dict(
        dataset='synthetic campus interactions (with structured attributes & new_item cold-start)',
        seed=seed,
        k=k,
        catalog=catalog_size,
        new_items=len(new_item_ids),
        results=metrics,
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seed', type=int, default=20261201)
    parser.add_argument('--k', type=int, choices=range(1, 9), default=8)
    args = parser.parse_args()
    print(json.dumps(evaluate(args.seed, args.k), indent=2, ensure_ascii=False))
