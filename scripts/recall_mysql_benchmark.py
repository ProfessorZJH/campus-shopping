"""隔离 MySQL 中比较改动前后的生产 recall 映射。仅由 verify-mysql-isolated 创建的实例调用。"""
import hashlib
import json
import statistics
import subprocess
import time
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAPPER = 'campus-shopping-app/src/main/resources/mybatis/mapper/icatalogquerydao_mapper.xml'
BASELINE = '703057f5d3f7a76298223a8cfeac3c3ae1720830'


def bind_query(mapper, terms, limit):
    node = ET.fromstring(mapper).find("select[@id='recall']")
    sql = node.text
    params = []
    for loop in node:
        if loop.tag != 'foreach' or loop.get('collection') != 'terms' or len(loop):
            raise ValueError('recall 动态 SQL 结构已变化，请更新基准绑定器')
        expression = loop.text.replace('#{term}', '%s')
        sql += loop.attrib['separator'].join(expression for _ in terms) + loop.tail
        for term in terms:
            params.extend([term] * expression.count('%s'))
    params.append(limit)
    return sql.replace('#{limit}', '%s'), params


def seed(cursor, folder):
    products = [json.loads(line) for line in (folder/'products.jsonl').read_text('utf-8').splitlines()]
    merchants = json.loads((folder/'merchants.json').read_text('utf-8'))['merchants']
    # Java 测试夹具通过领域服务创建 UUID；保留相同主键宽度并固定同分排序。
    def mapped(key):
        return str(uuid.uuid5(uuid.NAMESPACE_OID, key))

    cursor.executemany("INSERT INTO mer_merchant(id,source_application_id,name,category,status) VALUES(%s,%s,%s,'test',%s)",
                       [(mapped(m['merchantId']), mapped(m['merchantId']), m['name'], m['status']) for m in merchants])
    categories = sorted({p['categoryCode'] for p in products})
    cursor.executemany('INSERT INTO cat_category(code,name,active) VALUES(%s,%s,1)',
                       [(c, '评测类目-'+c) for c in categories])
    cursor.executemany("INSERT INTO cat_product(id,merchant_id,store_id,title,description,image_url,category_code,status,created_at)"
                       " VALUES(%s,%s,%s,%s,%s,'',%s,%s,%s)",
                       [(mapped(p['productId']), mapped(p['merchantId']), mapped('store-'+p['merchantId']), p['title'], p['description'], p['categoryCode'],
                         p['status'], p['createdAt'][:19].replace('T', ' ')) for p in products])
    skus = [(mapped(s['skuId']), mapped(p['productId']), mapped(p['merchantId']), mapped('store-'+p['merchantId']), s['specKey'], s['priceCent'], s['status'])
            for p in products for s in p['skus']]
    cursor.executemany('INSERT INTO cat_sku(id,product_id,merchant_id,store_id,spec_key,price_cent,status) VALUES(%s,%s,%s,%s,%s,%s,%s)', skus)
    cursor.execute('ANALYZE TABLE cat_product,cat_sku,mer_merchant,cat_category')
    cursor.fetchall()
    return {'products': len(products), 'skus': len(skus)}


def compare(connection, folder):
    baseline = subprocess.check_output(['git', 'show', BASELINE+':'+MAPPER], cwd=ROOT)
    current = (ROOT/MAPPER).read_bytes()
    report = {'baseline': BASELINE, 'cases': []}
    with connection.cursor() as cur:
        cur.execute('CREATE DATABASE campus_recall_benchmark CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci')
        cur.execute('USE campus_recall_benchmark')
        for table in ('mer_merchant', 'cat_product', 'cat_category', 'cat_sku'):
            cur.execute(f'CREATE TABLE {table} LIKE campus_shopping_it.{table}')
        report.update(seed(cur, folder))
        for terms, limit in [
            (['无糖', '乌龙'], 200),
            (['无糖', '乌龙', '家庭装', '500ml', '单包', '细腻', '中性笔', '牛奶'], 200),
            (['单包', '4层加厚'], 1),
            (['未命中词样本'], 200),
        ]:
            case = {'terms': terms, 'limit': limit}
            reference = None
            queries = {key: bind_query(mapper, terms, limit) for key, mapper in [('before', baseline), ('after', current)]}
            timings = {key: [] for key in queries}
            executions = {}
            for key, (sql, params) in queries.items():
                # 两版 SQL 的绑定数量及顺序可以不同，各自使用独立参数。
                names = [f'@v{i}_{key}' for i in range(len(params))]
                cur.execute('SET ' + ','.join(n+'=%s' for n in names), params)
                cur.execute('PREPARE recall_'+key+' FROM %s', (sql.replace('%s', '?'),))
                executions[key] = 'EXECUTE recall_'+key+' USING '+','.join(names)
            for run in range(4):
                for key in (('before', 'after') if run % 2 == 0 else ('after', 'before')):
                    start = time.perf_counter()
                    cur.execute(executions[key])
                    rows = cur.fetchall()
                    elapsed = (time.perf_counter() - start) * 1000
                    if run:
                        timings[key].append(round(elapsed, 2))
                    if reference is None:
                        reference = rows
                    if reference != rows:
                        raise AssertionError(f'召回结果或顺序不一致: {terms}')
            for key, (sql, params) in queries.items():
                cur.execute('PREPARE recall_plan FROM %s', ('EXPLAIN ANALYZE '+sql.replace('%s', '?'),))
                cur.execute(executions[key].replace('EXECUTE recall_'+key, 'EXECUTE recall_plan'))
                case[key] = {'ms': timings[key], 'medianMs': statistics.median(timings[key]),
                             'plan': cur.fetchone()[0]}
                cur.execute('DEALLOCATE PREPARE recall_plan')
                cur.execute('DEALLOCATE PREPARE recall_'+key)
            print(f"terms={len(terms)}, rows={len(reference)}, median ms {case['before']['medianMs']} -> {case['after']['medianMs']}", flush=True)
            case['rows'] = len(reference)
            case['orderedIdsSha256'] = hashlib.sha256(json.dumps([r[0] for r in reference]).encode()).hexdigest()
            report['cases'].append(case)
    return report
