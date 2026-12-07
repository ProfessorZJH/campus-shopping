"""首页推荐离线对照。固定合成交互快照，留出后续购买；运行生产 mapper 的评分表达式。"""
import argparse
import json
import math
import random
import sqlite3
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAPPER = ROOT / 'campus-shopping-app/src/main/resources/mybatis/mapper/icatalogquerydao_mapper.xml'
STRATEGIES = {'popular': '0.0', 'content': 'content_score', 'item_cf': 'cf_score',
              'hybrid': '(content_score + cf_score)'}


def ranking_sql(views):
    mapper = ET.parse(MAPPER).getroot()
    query = mapper.find("select[@id='homeRecommendationIds']")
    catalog = mapper.find("sql[@id='sellableHomeCatalog']")
    prefix, history = list(query)
    assert prefix.get('refid') == catalog.get('id') and history.tag == 'if'
    sql = catalog.text + prefix.tail
    if views:
        loop = history.find('foreach')
        sql += history.text + '(' + ','.join('?' for _ in views) + ')' + (loop.tail or '')
    sql += history.tail
    marker = 'ORDER BY (content_score + cf_score) DESC,units DESC,category_position,id LIMIT 8'
    if not sql.strip().endswith(marker):
        raise ValueError('生产排序已变更，请同步对照实验')
    return sql.replace('#{userId}', '?').rsplit(marker, 1)[0]


def fixture(seed):
    rng = random.Random(seed)
    db = sqlite3.connect(':memory:')
    db.create_function('LEAST', 2, lambda a, b: min(a, b) if b is not None else None)
    db.create_function('GREATEST', 3, lambda a, b, c: max(a, b, c) if b is not None else None)
    db.create_function('SQRT', 1, lambda x: math.sqrt(x) if x is not None else None)
    db.executescript("""
        CREATE TABLE cat_product(id TEXT PRIMARY KEY,merchant_id,category_code,status);
        CREATE TABLE mer_merchant(id TEXT PRIMARY KEY,status);
        CREATE TABLE cat_sku(id TEXT PRIMARY KEY,product_id,status,price_cent,store_id);
        CREATE TABLE inv_stock_balance(sku_id TEXT PRIMARY KEY,store_id,on_hand,reserved);
        CREATE TABLE cat_product_favorite(user_id,product_id);
        CREATE TABLE trd_cart_item(user_id,sku_id);
        CREATE TABLE trd_order(id INTEGER PRIMARY KEY,buyer_id,status);
        CREATE TABLE trd_order_item(order_id,sku_id,quantity);
        INSERT INTO mer_merchant VALUES ('m','ACTIVE');
    """)
    products = list(range(60))
    for p in products:
        pid = f'p{p:02}'
        db.execute("INSERT INTO cat_product VALUES (?,'m',?,'PUBLISHED')", (pid, p // 10))
        db.execute("INSERT INTO cat_sku VALUES (?,?,'ACTIVE',?,'store')", (pid, pid, rng.randrange(5, 80) * 100))
        db.execute("INSERT INTO inv_stock_balance VALUES (?,'store',100,0)", (pid,))

    cases = []
    for user in range(100):
        actor = f'u{user}'
        category, cluster = rng.randrange(6), rng.randrange(5)
        weights = [1 + 6 * (p // 10 == category) + 5 * (p % 5 == cluster) for p in products]
        remaining = products.copy()
        def draw():
            p = rng.choices(remaining, weights=[weights[i] for i in remaining])[0]
            remaining.remove(p)
            return f'p{p:02}'

        views = []
        cold = user >= 80
        if not cold:
            for action in ['view', 'view', 'favorite', 'cart', 'buy', 'buy']:
                pid = draw()
                if action == 'view':
                    views.append(pid)
                elif action == 'buy':
                    order = db.execute("INSERT INTO trd_order(buyer_id,status) VALUES (?,'PAID')", (actor,))
                    db.execute("INSERT INTO trd_order_item VALUES (?,?,1)", (order.lastrowid, pid))
                elif action == 'cart':
                    db.execute("INSERT INTO trd_cart_item VALUES (?,?)", (actor, pid))
                else:
                    db.execute("INSERT INTO cat_product_favorite VALUES (?,?)", (actor, pid))
        # 全局截点后的两次购买仅作标签，所有用户的留出购买都不写入训练库。
        cases.append((actor, views, {draw(), draw()}, 'cold' if cold else 'warm'))
    return db, cases, len(products)


def evaluate(seed, k):
    db, cases, catalog_size = fixture(seed)
    metrics = []
    for strategy, score in STRATEGIES.items():
        rows = []
        for actor, views, relevant, cohort in cases:
            sql = ranking_sql(views) + f'ORDER BY {score} DESC,units DESC,category_position,id LIMIT ?'
            predicted = {r[0] for r in db.execute(sql, (actor, *views, k))}
            hits = len(predicted & relevant)
            rows.append((cohort, hits / k, hits / len(relevant), predicted))
        for cohort in ('all', 'warm', 'cold'):
            group = [r for r in rows if cohort == 'all' or r[0] == cohort]
            n = len(group)
            metrics.append(dict(strategy=strategy, cohort=cohort, users=n,
                                precision=round(sum(r[1] for r in group) / n, 4),
                                recall=round(sum(r[2] for r in group) / n, 4),
                                coverage=round(len(set.union(*(r[3] for r in group))) / catalog_size, 4)))
    db.close()
    return dict(dataset='synthetic campus interactions', seed=seed, k=k, catalog=catalog_size, results=metrics)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seed', type=int, default=20261201)
    parser.add_argument('--k', type=int, choices=range(1, 9), default=8)
    args = parser.parse_args()
    print(json.dumps(evaluate(args.seed, args.k), indent=2))
