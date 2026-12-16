from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = SCRIPTS_DIR.parent


def _load_eval_module():
    script_path = SCRIPTS_DIR / 'evaluate-home-recommendations.py'
    spec = importlib.util.spec_from_file_location('evaluate_home_recommendations', script_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules['evaluate_home_recommendations'] = mod
    spec.loader.exec_module(mod)
    return mod


eval_mod = _load_eval_module()


class EvaluateHomeRecommendationsTest(unittest.TestCase):
    def test_ranking_sql_parses_choose_branches_without_error(self):
        anon_sql = eval_mod.ranking_sql([], anonymous=True)
        self.assertIn('cat_ranked', anon_sql)
        self.assertNotIn('ORDER BY', anon_sql.rsplit('FROM', 1)[-1])

        personal_no_views = eval_mod.ranking_sql([], anonymous=False)
        self.assertIn('cat_content', personal_no_views)
        self.assertNotIn('#{userId}', personal_no_views)
        self.assertNotIn('recentIds', personal_no_views)

        personal_with_views = eval_mod.ranking_sql(['p00', 'p01'], anonymous=False)
        self.assertIn('(?,?)', personal_with_views)
        self.assertNotIn('#{id}', personal_with_views)

    def test_attr_jaccard_and_ndcg_helpers(self):
        self.assertEqual(eval_mod.attr_jaccard(None, '{"flavor":"original"}'), 0.0)
        self.assertEqual(
            eval_mod.attr_jaccard(
                '{"flavor":"original","sugarLevel":"sugar_free"}',
                '{"flavor":"original","sugarLevel":"sugar_free"}',
            ),
            1.0,
        )
        score = eval_mod.attr_jaccard(
            '{"flavor":"original","sugarLevel":"sugar_free"}',
            '{"flavor":"original","sugarLevel":"regular"}',
        )
        self.assertAlmostEqual(score, 1.0 / 3.0, places=4)

        self.assertEqual(eval_mod.ndcg_at_k(['p1', 'p2'], {'p1', 'p2'}, 8), 1.0)
        self.assertEqual(eval_mod.ndcg_at_k(['p3', 'p4'], {'p1', 'p2'}, 8), 0.0)
        self.assertGreater(eval_mod.ndcg_at_k(['p1', 'p3'], {'p1', 'p2'}, 8), 0.5)

    def test_new_items_have_zero_training_interactions_and_evaluate_outputs_all_cohorts(self):
        db, cases, catalog_size, new_item_ids = eval_mod.fixture(20261201)
        try:
            self.assertEqual(catalog_size, 60)
            self.assertEqual(len(new_item_ids), 12)
            placeholders = ','.join('?' for _ in new_item_ids)
            args = tuple(sorted(new_item_ids))
            order_cnt = db.execute(
                f'SELECT COUNT(*) FROM trd_order_item WHERE sku_id IN ({placeholders})', args
            ).fetchone()[0]
            cart_cnt = db.execute(
                f'SELECT COUNT(*) FROM trd_cart_item WHERE sku_id IN ({placeholders})', args
            ).fetchone()[0]
            fav_cnt = db.execute(
                f'SELECT COUNT(*) FROM cat_product_favorite WHERE product_id IN ({placeholders})', args
            ).fetchone()[0]
            self.assertEqual(order_cnt, 0)
            self.assertEqual(cart_cnt, 0)
            self.assertEqual(fav_cnt, 0)
            self.assertTrue(any(c[3] == 'cold_user' for c in cases))
            self.assertTrue(any(c[3] == 'warm' for c in cases))
        finally:
            db.close()

        report = eval_mod.evaluate(seed=20261201, k=8)
        self.assertEqual(report['k'], 8)
        self.assertEqual(report['catalog'], 60)
        self.assertEqual(report['new_items'], 12)

        by_key = {(r['strategy'], r['cohort']): r for r in report['results']}
        for strategy in ('popular', 'content_basic', 'content_attr', 'item_cf', 'hybrid_v4'):
            for cohort in ('all', 'warm', 'cold_user', 'new_item'):
                row = by_key.get((strategy, cohort))
                self.assertIsNotNone(row, f'Missing {(strategy, cohort)} in evaluation output')
                for metric in ('precision', 'recall', 'ndcg', 'coverage', 'new_item_exposure_rate'):
                    self.assertIn(metric, row)
                    self.assertGreaterEqual(row[metric], 0.0)
                    self.assertLessEqual(row[metric], 1.0)
            self.assertIn('new_item_recall', by_key[(strategy, 'new_item')])

        # hybrid_v4 必须在新品冷启动暴露与召回上显著优于纯热门和纯协同过滤基线
        self.assertGreater(
            by_key[('hybrid_v4', 'new_item')]['new_item_exposure_rate'],
            by_key[('popular', 'new_item')]['new_item_exposure_rate'],
        )
        self.assertGreater(
            by_key[('hybrid_v4', 'new_item')]['new_item_recall'],
            by_key[('item_cf', 'new_item')]['new_item_recall'],
        )

    def test_cli_execution_succeeds_and_returns_valid_json(self):
        proc = subprocess.run(
            [sys.executable, str(SCRIPTS_DIR / 'evaluate-home-recommendations.py'), '--k', '8'],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            encoding='utf-8',
            check=True,
        )
        payload = json.loads(proc.stdout)
        self.assertEqual(len(payload['results']), 20)


if __name__ == '__main__':
    unittest.main()
