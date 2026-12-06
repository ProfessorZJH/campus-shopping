from __future__ import annotations

import copy
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET


SCRIPTS_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = SCRIPTS_DIR.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def _load_script_module(module_name: str, filename: str):
    script_path = SCRIPTS_DIR / filename
    spec = importlib.util.spec_from_file_location(module_name, script_path)
    assert spec is not None and spec.loader is not None, f"Unable to load {script_path}"
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


ddd_gate = _load_script_module("wave2_verify_ddd_boundaries", "verify-ddd-boundaries.py")
fix_gate = _load_script_module("wave2_verify_fix_regressions", "verify-fix-regressions.py")
chaos_gate = _load_script_module("wave2_benchmark_load_chaos", "benchmark-load-chaos.py")
supply_gate = _load_script_module("wave2_verify_supply_chain", "verify-supply-chain.py")


class DddBoundariesGateSelfTest(unittest.TestCase):
    def test_rejection_checks_and_live_repository_verify_pass(self):
        rejected_labels = ddd_gate.rejection_checks()
        self.assertGreaterEqual(len(rejected_labels), 13)
        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "boundaries.json"
            with patch("builtins.print"):
                ddd_gate.verify(out_path)
            report = json.loads(out_path.read_text(encoding="utf-8"))
        self.assertEqual(report["status"], "PASS")
        self.assertEqual(report["errors"], [])
        self.assertGreaterEqual(report["javaSources"], 300)
        self.assertGreaterEqual(report["sqlStatements"], 150)

    def test_unregistered_audit_dao_and_unauthorized_table_writes_rejected(self):
        # IAuditDao 未在 OWNERS 登记，任何直接写库或绕过 IAccessDao 的 Mapper 必须被拒绝
        self.assertIn(
            "unregistered-mapper",
            ddd_gate.sql_errors(
                "IAuditDao",
                "insertAudit",
                "insert",
                "INSERT INTO sys_audit (id, actor_user_id, action) VALUES (#{id}, #{actor}, #{action})",
            ),
        )
        # 已登记的其他域 DAO 篡改 sys_audit 表必须被拦截
        self.assertIn(
            "cross-domain-table-sys_audit",
            ddd_gate.sql_errors("ITradingDao", "tamperAudit", "delete", "DELETE FROM sys_audit WHERE id = #{id}"),
        )
        # IAccessDao 写跨上下文交易表必须被拦截
        self.assertIn(
            "cross-domain-table-trd_order",
            ddd_gate.sql_errors("IAccessDao", "tamperOrder", "update", "UPDATE trd_order SET status = 'PAID'"),
        )
        # 正向对照：IAccessDao 维护 iam_ 与 sys_audit 合法无误报
        self.assertEqual(
            [],
            ddd_gate.sql_errors(
                "IAccessDao",
                "adminAuditLogs",
                "select",
                "SELECT id, actor_user_id, action FROM sys_audit WHERE created_at <= #{to}",
            ),
        )

    def test_query_dao_for_update_and_mutations_rejected(self):
        for dao_name, table in (("ICatalogQueryDao", "cat_product"), ("IInventoryQueryDao", "inv_stock_balance")):
            with self.subTest(dao=dao_name):
                self.assertIn(
                    "query-side-write-or-lock",
                    ddd_gate.sql_errors(dao_name, "lockRow", "select", f"SELECT * FROM {table} WHERE id = #{{id}} FOR UPDATE"),
                )
                self.assertIn(
                    "query-side-write-or-lock",
                    ddd_gate.sql_errors(dao_name, "lockMultiline", "select", f"SELECT * FROM {table}\n  for   update"),
                )
                self.assertIn(
                    "query-side-write-or-lock",
                    ddd_gate.sql_errors(dao_name, "illegalUpdate", "update", f"UPDATE {table} SET version = version + 1"),
                )

    def test_cross_domain_and_layer_imports_in_shoppingai_rejected(self):
        cross_domain_src = (
            "package cn.bugstack.ai.domain.shoppingai.service;\n"
            "import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;\n"
            "public class IllegalShoppingAiPolicy {}\n"
        )
        self.assertIn(
            "cross-domain-type",
            ddd_gate.java_errors("campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/service/IllegalShoppingAiPolicy.java", cross_domain_src),
        )

        reverse_layer_src = (
            "package cn.bugstack.ai.domain.shoppingai.service;\n"
            "import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;\n"
            "public class IllegalInfraLeak {}\n"
        )
        self.assertIn(
            "domain-direction",
            ddd_gate.java_errors("campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/service/IllegalInfraLeak.java", reverse_layer_src),
        )

        untyped_aggregate_src = (
            "package cn.bugstack.ai.domain.shoppingai.model.aggregate;\n"
            "public class IllegalProposalAggregate { private String state; }\n"
        )
        self.assertIn(
            "untyped-aggregate-state",
            ddd_gate.java_errors(
                "campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/model/aggregate/IllegalProposalAggregate.java",
                untyped_aggregate_src,
            ),
        )


class FixRegressionsGateSelfTest(unittest.TestCase):
    def _write_and_verify(self, tree: ET.ElementTree) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            mapper_file = Path(tmp) / "mapper.xml"
            tree.write(mapper_file, encoding="utf-8", xml_declaration=True)
            fix_gate.verify_mapper(mapper_file)

    def test_live_catalog_query_mapper_passes(self):
        fix_gate.verify_mapper(fix_gate.mapper)

    def test_search_using_like_in_shared_filter_is_rejected(self):
        tree = ET.parse(fix_gate.mapper)
        query_if = tree.getroot().find("./sql[@id='publicSearchFilter']/if[@test=\"query!=null and query!=''\"]")
        self.assertIsNotNone(query_if)
        query_if.text = (
            "AND (LOWER(p.title) LIKE CONCAT('%', LOWER(#{query}), '%') "
            "OR LOCATE(LOWER(#{query}),LOWER(m.name)) > 0 "
            "OR EXISTS (SELECT 1 FROM cat_sku s WHERE s.product_id=p.id AND s.status='ACTIVE' "
            "AND (LOCATE(LOWER(#{query}),LOWER(s.id)) > 0 OR LOCATE(LOWER(#{query}),LOWER(s.spec_key)) > 0)))"
        )
        for child in list(query_if):
            query_if.remove(child)
        with self.assertRaises(AssertionError):
            self._write_and_verify(tree)

    def test_search_diverging_from_count_on_synthetic_fixture_is_rejected(self):
        baseline_xml = """<?xml version="1.0" encoding="UTF-8"?>
        <mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogQueryDao">
          <sql id="publicFilter">
            <if test="publicOnly">AND p.status='PUBLISHED' AND m.status='ACTIVE'</if>
            <if test="query!=null and query!=''">AND (
              LOCATE(LOWER(#{query}),LOWER(p.title)) &gt; 0
              OR LOCATE(LOWER(#{query}),LOWER(m.name)) &gt; 0
              OR EXISTS (SELECT 1 FROM cat_sku s WHERE s.product_id=p.id AND s.status='ACTIVE'
                AND (LOCATE(LOWER(#{query}),LOWER(s.id)) &gt; 0 OR LOCATE(LOWER(#{query}),LOWER(s.spec_key)) &gt; 0))
            )</if>
          </sql>
          <sql id="managedFilter">
            AND p.merchant_id=#{merchantId}
            <if test="query!=null and query!=''">AND (
              LOCATE(LOWER(#{query}),LOWER(p.title)) &gt; 0
              OR EXISTS (SELECT 1 FROM cat_sku s WHERE s.product_id=p.id
                AND (LOCATE(LOWER(#{query}),LOWER(s.id)) &gt; 0 OR LOCATE(LOWER(#{query}),LOWER(s.spec_key)) &gt; 0))
            )</if>
          </sql>
          <select id="search">
            SELECT p.* FROM cat_product p JOIN mer_merchant m ON p.merchant_id=m.id
            WHERE 1=1 <include refid="publicFilter"/>
            <choose><otherwise>ORDER BY p.created_at DESC, p.id</otherwise></choose>
            LIMIT #{limit} OFFSET #{offset}
          </select>
          <select id="count">
            SELECT COUNT(*) FROM cat_product p JOIN mer_merchant m ON p.merchant_id=m.id
            WHERE 1=1 <include refid="publicFilter"/>
          </select>
          <select id="searchManaged">
            SELECT p.* FROM cat_product p
            WHERE 1=1 <include refid="managedFilter"/>
            <choose><otherwise>ORDER BY p.created_at DESC, p.id</otherwise></choose>
            LIMIT #{limit} OFFSET #{offset}
          </select>
          <select id="countManaged">
            SELECT COUNT(*) FROM cat_product p
            WHERE 1=1 <include refid="managedFilter"/>
          </select>
        </mapper>
        """
        valid_tree = ET.ElementTree(ET.fromstring(baseline_xml))
        self._write_and_verify(valid_tree)

        # 变异 1：search 额外拼接 category 过滤，导致列表与 count 分叉
        diverged_search = copy.deepcopy(valid_tree)
        search_node = diverged_search.getroot().find("./select[@id='search']")
        include_node = search_node.find("include")
        include_node.tail = " AND p.category_code=#{category} "
        with self.assertRaises(AssertionError):
            self._write_and_verify(diverged_search)

        # 变异 2：managedFilter 退回 LIKE 模糊匹配
        managed_like = copy.deepcopy(valid_tree)
        managed_if = managed_like.getroot().find("./sql[@id='managedFilter']/if")
        managed_if.text = managed_if.text.replace("LOCATE(LOWER(#{query}),LOWER(p.title)) > 0", "p.title LIKE CONCAT('%', #{query}, '%')")
        with self.assertRaises(AssertionError):
            self._write_and_verify(managed_like)


class BenchmarkLoadChaosGateSelfTest(unittest.TestCase):
    def test_percentile_math_and_traceparent_validation(self):
        self.assertEqual(chaos_gate.percentile([], 0.95), 0.0)
        self.assertEqual(chaos_gate.percentile([42.1234], 0.99), 42.123)
        hundred = [float(i) for i in range(1, 101)]
        self.assertEqual(chaos_gate.percentile(hundred, 0.50), 50.0)
        self.assertEqual(chaos_gate.percentile(hundred, 0.95), 95.0)
        self.assertEqual(chaos_gate.percentile(hundred, 0.99), 99.0)

        minted = chaos_gate.mint_traceparent()
        self.assertTrue(chaos_gate.is_valid_traceparent(minted))
        self.assertFalse(chaos_gate.is_valid_traceparent(f"00-{chaos_gate.ZERO_TRACE}-0123456789abcdef-01"))
        self.assertFalse(chaos_gate.is_valid_traceparent(f"00-{'a' * 32}-{chaos_gate.ZERO_SPAN}-01"))
        self.assertFalse(chaos_gate.is_valid_traceparent("01-" + "a" * 32 + "-" + "b" * 16 + "-01"))
        self.assertFalse(chaos_gate.is_valid_traceparent("malformed-header"))

    def test_slo_violation_detection_catches_latency_error_and_trace_regressions(self):
        healthy_summary = {
            "totalRequests": 100,
            "p95Ms": 120.0,
            "p99Ms": 240.0,
            "errorRate": 0.0,
            "traceparentValidRate": 1.0,
        }
        passed = chaos_gate.evaluate_slo(healthy_summary, p95_limit=200.0, p99_limit=400.0, max_error_rate=0.01, verify_traceparent=True)
        self.assertTrue(passed["passed"])
        self.assertEqual(passed["violations"], [])

        degraded_summary = {
            "totalRequests": 100,
            "p95Ms": 260.5,
            "p99Ms": 610.0,
            "errorRate": 0.05,
            "traceparentValidRate": 0.92,
        }
        breached = chaos_gate.evaluate_slo(degraded_summary, p95_limit=200.0, p99_limit=400.0, max_error_rate=0.01, verify_traceparent=True)
        self.assertFalse(breached["passed"])
        self.assertEqual(len(breached["violations"]), 4)

    def test_run_self_test_passes_without_leaving_tracked_dirty_files(self):
        before_tracked = subprocess.check_output(
            ["git", "status", "--porcelain", "--untracked-files=no"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
        )
        with tempfile.TemporaryDirectory() as tmp:
            report_path = Path(tmp) / "load-chaos-self-test.json"
            with patch("builtins.print"):
                rc = chaos_gate.run_self_test(report_path)
            self.assertEqual(rc, 0)
            payload = json.loads(report_path.read_text(encoding="utf-8"))

        self.assertEqual(payload["status"], "PASS")
        self.assertTrue(payload["nominalRun"]["slo"]["passed"])
        self.assertEqual(payload["nominalRun"]["summary"]["traceparentValidRate"], 1.0)
        self.assertFalse(payload["chaosBreachDetectionRun"]["slo"]["passed"])
        self.assertGreaterEqual(len(payload["chaosBreachDetectionRun"]["slo"]["violations"]), 1)

        after_tracked = subprocess.check_output(
            ["git", "status", "--porcelain", "--untracked-files=no"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(before_tracked, after_tracked)


class SupplyChainGateSelfTest(unittest.TestCase):
    def test_live_repository_supply_chain_lock_passes(self):
        stdout = io.StringIO()
        with patch("sys.stdout", stdout):
            supply_gate.main()
        result = json.loads(stdout.getvalue().strip())
        self.assertEqual(result["status"], "PASS")
        self.assertGreaterEqual(result["lockedImages"], 7)
        self.assertGreaterEqual(result["imageReferences"], 7)

    def test_adversarial_unpinned_image_or_mutable_workflow_action_rejected(self):
        valid_digest = "sha256:" + ("a" * 64)
        valid_sha = "b" * 40
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            (fake_root / "supply-chain").mkdir(parents=True)
            (fake_root / "ai-service").mkdir(parents=True)
            (fake_root / ".github/workflows").mkdir(parents=True)

            def write_fixture(*, image_ref: str, digest: str, action_ref: str) -> None:
                (fake_root / "supply-chain/images.lock.json").write_text(
                    json.dumps({"images": {"eclipse-temurin:17-jre": {"digest": digest}, "mysql:8.0.31": {"digest": valid_digest}}}),
                    encoding="utf-8",
                )
                (fake_root / "Dockerfile").write_text(f"FROM {image_ref}\n", encoding="utf-8")
                (fake_root / "ai-service/Dockerfile").write_text(f"FROM eclipse-temurin:17-jre@{valid_digest}\n", encoding="utf-8")
                (fake_root / "compose.yml").write_text(f"services:\n  db:\n    image: mysql:8.0.31@{valid_digest}\n", encoding="utf-8")
                (fake_root / ".github/workflows/full-release.yml").write_text(
                    f"jobs:\n  build:\n    steps:\n      - uses: {action_ref}\n",
                    encoding="utf-8",
                )

            # 基线合成夹具通过
            write_fixture(
                image_ref=f"eclipse-temurin:17-jre@{valid_digest}",
                digest=valid_digest,
                action_ref=f"actions/checkout@{valid_sha}",
            )
            with patch.object(supply_gate, "ROOT", fake_root), patch("builtins.print"):
                supply_gate.main()

            # 篡改 1：Dockerfile 使用未锁定摘要的浮动标签
            write_fixture(
                image_ref="eclipse-temurin:17-jre",
                digest=valid_digest,
                action_ref=f"actions/checkout@{valid_sha}",
            )
            with patch.object(supply_gate, "ROOT", fake_root), self.assertRaises(AssertionError):
                supply_gate.main()

            # 篡改 2：GitHub Actions 使用可变分支/主版本标签而非 40 位 commit SHA
            write_fixture(
                image_ref=f"eclipse-temurin:17-jre@{valid_digest}",
                digest=valid_digest,
                action_ref="actions/checkout@v4",
            )
            with patch.object(supply_gate, "ROOT", fake_root), self.assertRaises(AssertionError):
                supply_gate.main()


if __name__ == "__main__":
    unittest.main()
