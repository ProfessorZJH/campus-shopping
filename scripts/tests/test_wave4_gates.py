from __future__ import annotations

from datetime import date
import importlib.util
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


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


mybatis_safety = _load_script_module("verify_mybatis_safety", "verify-mybatis-safety.py")


def _find_markdown_link_issues(md_path: Path) -> list[str]:
    issues: list[str] = []
    text = md_path.read_text(encoding="utf-8")
    fence_count = sum(1 for line in text.splitlines() if line.lstrip().startswith("```"))
    if fence_count % 2 != 0:
        issues.append(f"{md_path.name}: unbalanced fenced code blocks ({fence_count})")

    stripped_lines: list[str] = []
    in_fence = False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if not in_fence:
            stripped_lines.append(line)
    prose = "\n".join(stripped_lines)

    for raw_target in re.findall(r"\[[^\]]*\]\(([^)]+)\)", prose):
        target = raw_target.strip().split()[0].strip("<>") if raw_target.strip() else ""
        if not target or target.startswith(("http://", "https://", "mailto:", "file:", "#")):
            continue
        rel_part = target.split("#", 1)[0].strip()
        if not rel_part:
            continue
        resolved = (md_path.parent / rel_part).resolve()
        if not resolved.exists():
            issues.append(f"{md_path.name}: broken relative link -> {raw_target}")
    return issues


class MyBatisSqlSafetyGateTest(unittest.TestCase):
    def test_live_repository_mappers_pass_with_all_13_mappers_and_zero_dirty_files(self):
        before_status = subprocess.check_output(
            ["git", "status", "--porcelain"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
        )

        stdout = io.StringIO()
        with patch("sys.stdout", stdout):
            rc = mybatis_safety.main([])
        self.assertEqual(rc, 0, stdout.getvalue())

        report = json.loads(stdout.getvalue())
        self.assertEqual(report["status"], "PASS")
        self.assertEqual(report["scannedMappers"], 13)
        self.assertGreaterEqual(report["scannedStatements"], 190)
        self.assertEqual(report["errors"], [])
        self.assertEqual(report["violations"], [])
        self.assertEqual(report["staleAllowlistKeys"], [])
        self.assertEqual(
            report["queryDaoMappers"],
            [
                "campus-shopping-app/src/main/resources/mybatis/mapper/icatalogquerydao_mapper.xml",
                "campus-shopping-app/src/main/resources/mybatis/mapper/iinventoryquerydao_mapper.xml",
            ],
        )

        after_status = subprocess.check_output(
            ["git", "status", "--porcelain"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(before_status, after_status)

    def test_dollar_interpolation_is_rejected_everywhere(self):
        fixtures = [
            (
                "select_order_by_interpolation",
                """
                <mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogDao">
                  <select id="badSort">SELECT id, title FROM cat_product WHERE id = #{id} ORDER BY ${unsafe}</select>
                </mapper>
                """,
                "badSort",
            ),
            (
                "unused_sql_fragment_interpolation",
                """
                <mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogDao">
                  <sql id="latentUnsafe">AND title = ${unsafe}</sql>
                  <select id="ok">SELECT id FROM cat_product WHERE id = #{id}</select>
                </mapper>
                """,
                "sql:latentUnsafe",
            ),
            (
                "included_fragment_interpolation",
                """
                <mapper namespace="cn.bugstack.ai.infrastructure.dao.ITradingDao">
                  <sql id="frag">AND status = ${unsafe}</sql>
                  <update id="badUpd">UPDATE trd_order SET status = 'PAID' WHERE id = #{id} <include refid="frag"/></update>
                </mapper>
                """,
                "badUpd",
            ),
            (
                "bind_attribute_interpolation",
                """
                <mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogDao">
                  <select id="badBind">
                    <bind name="p" value="${unsafe}"/>
                    SELECT id FROM cat_product WHERE id = #{id}
                  </select>
                </mapper>
                """,
                "badBind",
            ),
            (
                "if_branch_interpolation",
                """
                <mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogDao">
                  <select id="badIf">
                    SELECT id FROM cat_product WHERE 1=1
                    <if test="sort != null">ORDER BY ${sort}</if>
                  </select>
                </mapper>
                """,
                "badIf",
            ),
            (
                "foreach_interpolation",
                """
                <mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogDao">
                  <select id="badForeach">
                    SELECT id FROM cat_product WHERE id IN
                    <foreach collection="ids" item="id" open="(" close=")" separator=",">${id}</foreach>
                  </select>
                </mapper>
                """,
                "badForeach",
            ),
            (
                "like_string_literal_interpolation",
                """
                <mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogDao">
                  <select id="badLike">
                    SELECT id FROM cat_product WHERE title LIKE '%${keyword}%'
                  </select>
                </mapper>
                """,
                "badLike",
            ),
            (
                "sql_comment_newline_breakout_interpolation",
                """
                <mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogDao">
                  <select id="badSqlComment">
                    -- trace ${unsafe}
                    SELECT id FROM cat_product WHERE id = #{id}
                  </select>
                </mapper>
                """,
                "badSqlComment",
            ),
        ]
        for label, xml_text, expected_stmt in fixtures:
            with self.subTest(label=label):
                res = mybatis_safety.audit_mapper_xml(xml_text, mapper_path="icatalogdao_mapper.xml")
                rules = {(v["statement"], v["rule"]) for v in res["violations"]}
                self.assertIn((expected_stmt, mybatis_safety.RULE_SQL_INTERPOLATION), rules)

    def test_query_dao_locking_and_mutations_are_rejected(self):
        cases = [
            (
                "for_update_in_querydao_filename",
                "icatalogquerydao_mapper.xml",
                "cn.bugstack.ai.infrastructure.dao.ICatalogQueryDao",
                '<select id="lockRead">SELECT id FROM cat_product WHERE id = #{id} FOR UPDATE</select>',
            ),
            (
                "lock_in_share_mode_in_querydao",
                "iinventoryquerydao_mapper.xml",
                "cn.bugstack.ai.infrastructure.dao.IInventoryQueryDao",
                '<select id="shareRead">SELECT sku_id FROM inv_stock_balance WHERE sku_id = #{id} LOCK IN SHARE MODE</select>',
            ),
            (
                "for_share_in_namespace_querydao",
                "custom_mapper.xml",
                "cn.bugstack.ai.infrastructure.dao.ICustomQueryDao",
                '<select id="forShareRead">SELECT id FROM cat_product WHERE id = #{id} FOR SHARE</select>',
            ),
            (
                "update_tag_in_querydao",
                "icatalogquerydao_mapper.xml",
                "cn.bugstack.ai.infrastructure.dao.ICatalogQueryDao",
                '<update id="mut">UPDATE cat_product SET status = #{s} WHERE id = #{id}</update>',
            ),
            (
                "delete_tag_in_querydao",
                "iinventoryquerydao_mapper.xml",
                "cn.bugstack.ai.infrastructure.dao.IInventoryQueryDao",
                '<delete id="del">DELETE FROM inv_stock_balance WHERE sku_id = #{id}</delete>',
            ),
            (
                "insert_tag_in_querydao",
                "icatalogquerydao_mapper.xml",
                "cn.bugstack.ai.infrastructure.dao.ICatalogQueryDao",
                '<insert id="ins">INSERT INTO cat_category(code, name, active) VALUES(#{c}, #{n}, 1)</insert>',
            ),
            (
                "included_for_update_in_querydao",
                "icatalogquerydao_mapper.xml",
                "cn.bugstack.ai.infrastructure.dao.ICatalogQueryDao",
                '<sql id="lockTail">FOR UPDATE</sql><select id="incLock">SELECT id FROM cat_product WHERE id = #{id} <include refid="lockTail"/></select>',
            ),
        ]
        for label, filename, namespace, body in cases:
            with self.subTest(label=label):
                xml_text = f'<mapper namespace="{namespace}">{body}</mapper>'
                res = mybatis_safety.audit_mapper_xml(xml_text, mapper_path=filename)
                self.assertTrue(res["queryDao"])
                rule_codes = [v["rule"] for v in res["violations"]]
                self.assertIn(mybatis_safety.RULE_QUERY_DAO_VIOLATION, rule_codes)

    def test_update_and_delete_without_unconditional_where_are_rejected(self):
        adversarial_mutations = [
            (
                "update_without_where",
                '<update id="u1">UPDATE t SET a = 1</update>',
            ),
            (
                "delete_without_where",
                '<delete id="d1">DELETE FROM t</delete>',
            ),
            (
                "update_with_tautology_where",
                '<update id="u2">UPDATE t SET a = 1 WHERE 1 = 1</update>',
            ),
            (
                "update_with_subquery_where_only",
                '<update id="u3">UPDATE t SET a = (SELECT x FROM s WHERE s.id = #{id})</update>',
            ),
            (
                "update_with_optional_if_where",
                '<update id="u4">UPDATE t SET a = 1 <if test="id != null">WHERE id = #{id}</if></update>',
            ),
            (
                "delete_with_optional_where_tag_only",
                '<delete id="d2">DELETE FROM t <where><if test="id != null">AND id = #{id}</if></where></delete>',
            ),
            (
                "update_with_tautology_plus_optional_if",
                '<update id="u5">UPDATE t SET a = 1 WHERE 1 = 1 <if test="id != null">AND id = #{id}</if></update>',
            ),
            (
                "update_with_string_tautology_where",
                "<update id=\"u6\">UPDATE t SET a = 1 WHERE 'a' = 'a'</update>",
            ),
        ]
        for label, stmt_xml in adversarial_mutations:
            with self.subTest(label=label):
                xml_text = f'<mapper namespace="cn.bugstack.ai.infrastructure.dao.ITradingDao">{stmt_xml}</mapper>'
                res = mybatis_safety.audit_mapper_xml(xml_text, mapper_path="itradingdao_mapper.xml")
                rule_codes = [v["rule"] for v in res["violations"]]
                self.assertEqual(rule_codes, [mybatis_safety.RULE_UNBOUNDED_MUTATION])

    def test_select_star_is_deterministically_rejected_in_queries_and_cli(self):
        star_cases = [
            ("bare_select_star", '<select id="q1">SELECT * FROM cat_product WHERE id = #{id}</select>'),
            ("distinct_select_star", '<select id="q2">SELECT DISTINCT * FROM cat_product WHERE id = #{id}</select>'),
            ("comma_select_star", '<select id="q3">SELECT id, * FROM cat_product WHERE id = #{id}</select>'),
            ("scalar_subquery_then_star", '<select id="q4">SELECT (SELECT 1), * FROM cat_product WHERE id = #{id}</select>'),
            ("table_alias_star", '<select id="q5">SELECT p.* FROM cat_product p WHERE p.id = #{id}</select>'),
            (
                "included_fragment_star",
                '<sql id="cols">*</sql><select id="q6">SELECT <include refid="cols"/> FROM cat_product WHERE id = #{id}</select>',
            ),
            (
                "multiline_select_star",
                '<select id="q7">SELECT\n  *\nFROM cat_product WHERE id = #{id}</select>',
            ),
            (
                "mysql_modifier_select_star",
                '<select id="q8">SELECT SQL_CALC_FOUND_ROWS * FROM cat_product WHERE id = #{id}</select>',
            ),
        ]
        for label, body in star_cases:
            with self.subTest(label=label):
                xml_text = f'<mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogDao">{body}</mapper>'
                res = mybatis_safety.audit_mapper_xml(xml_text, mapper_path="icatalogdao_mapper.xml")
                rule_codes = [v["rule"] for v in res["violations"]]
                self.assertEqual(rule_codes, [mybatis_safety.RULE_SELECT_STAR])

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            bad_mapper = tmp_dir / "bad_querydao_mapper.xml"
            bad_mapper.write_text(
                """<?xml version="1.0" encoding="UTF-8"?>
                <mapper namespace="cn.bugstack.ai.infrastructure.dao.IBadQueryDao">
                  <select id="s1">SELECT * FROM cat_product WHERE title = ${unsafe} FOR UPDATE</select>
                  <update id="u1">UPDATE cat_product SET status = 'DRAFT'</update>
                  <delete id="d1">DELETE FROM cat_product</delete>
                </mapper>
                """,
                encoding="utf-8",
            )
            out_json = tmp_dir / "report.json"
            stdout = io.StringIO()
            with patch("sys.stdout", stdout):
                rc = mybatis_safety.main(["--mapper-dir", str(tmp_dir), "--output", str(out_json)])
            self.assertEqual(rc, 1)
            cli_report = json.loads(stdout.getvalue())
            self.assertEqual(cli_report["status"], "FAIL")
            found_rules = {v["rule"] for v in cli_report["violations"]}
            self.assertEqual(
                found_rules,
                {
                    mybatis_safety.RULE_SQL_INTERPOLATION,
                    mybatis_safety.RULE_QUERY_DAO_VIOLATION,
                    mybatis_safety.RULE_SELECT_STAR,
                    mybatis_safety.RULE_UNBOUNDED_MUTATION,
                },
            )

    def test_sql_comments_string_literals_and_safe_constructs_trigger_zero_false_positives(self):
        benign_xml = """<?xml version="1.0" encoding="UTF-8"?>
        <mapper namespace="cn.bugstack.ai.infrastructure.dao.ICatalogQueryDao">
          <!-- XML comment stripped before MyBatis parses SQL: ${xml_ignored} SELECT * FOR UPDATE DELETE FROM cat_product -->
          <select id="safeRead" resultType="map">
            -- SELECT * FROM cat_product FOR UPDATE
            # DELETE FROM cat_product; UPDATE cat_product SET status = 'DRAFT'
            /* SELECT * FROM cat_product FOR UPDATE; DELETE FROM cat_product */
            WITH RECURSIVE safe_cte AS (
              SELECT id, price_cent, 2 AS qty, REPLACE(spec_key, ' ', '') AS clean_spec
              FROM cat_sku
              WHERE status = 'SELECT * FOR UPDATE'
                AND store_id != "DELETE FROM cat_product"
                AND id != 'escaped''SELECT * FOR UPDATE'
            )
            SELECT safe_cte.*, COUNT(*) OVER () AS total_rows, (price_cent * qty) AS line_amount
            FROM safe_cte
            WHERE id = #{id}
          </select>
        </mapper>
        """
        res = mybatis_safety.audit_mapper_xml(benign_xml, mapper_path="icatalogquerydao_mapper.xml")
        self.assertTrue(res["queryDao"])
        self.assertEqual(res["violations"], [])

        command_dao_xml = """<?xml version="1.0" encoding="UTF-8"?>
        <mapper namespace="cn.bugstack.ai.infrastructure.dao.ITradingDao">
          <insert id="upsertGate">
            INSERT INTO trd_checkout_request(user_id, request_key, fingerprint)
            VALUES(#{user}, #{key}, #{fp})
            ON DUPLICATE KEY UPDATE user_id = user_id
          </insert>
          <select id="lockOrder" resultType="string">
            SELECT id FROM trd_order WHERE id = #{id} FOR UPDATE
          </select>
          <update id="markPaid">
            UPDATE trd_order SET status = 'PAID' WHERE id = #{id} AND status = 'PENDING_PAYMENT'
          </update>
          <update id="dynamicSetWithBoundedWhere">
            UPDATE trd_order
            <set>
              <if test="status != null">status = #{status},</if>
            </set>
            WHERE id = #{id}
          </update>
          <update id="whereTagWithUnconditionalPredicate">
            UPDATE trd_order SET status = 'PAID'
            <where>
              id = #{id}
              <if test="expected != null">AND status = #{expected}</if>
            </where>
          </update>
          <delete id="removeCart">
            DELETE FROM trd_cart_item WHERE user_id = #{user} AND sku_id = #{sku}
          </delete>
        </mapper>
        """
        cmd_res = mybatis_safety.audit_mapper_xml(command_dao_xml, mapper_path="itradingdao_mapper.xml")
        self.assertFalse(cmd_res["queryDao"])
        self.assertEqual(cmd_res["violations"], [])

    def test_allowlist_governance_broken_includes_and_output_path_guards_fail_closed(self):
        with self.assertRaises(ValueError):
            mybatis_safety.validate_allowlist(
                {"bad#stmt": {"reason": "expired exemption", "until": "2026-01-01"}},
                today=date(2026, 12, 6),
            )
        with self.assertRaises(ValueError):
            mybatis_safety.validate_allowlist({"bad#stmt": {"reason": "   ", "until": "2027-03-31"}})
        with self.assertRaises(ValueError):
            mybatis_safety.validate_allowlist({"bad#stmt": {"reason": "bad date", "until": "2027/03/31"}})

        with self.assertRaises(ValueError):
            mybatis_safety.audit_mapper_xml(
                '<mapper namespace="x"><select id="s"><include refid="missing"/></select></mapper>'
            )
        with self.assertRaises(ValueError):
            mybatis_safety.audit_mapper_xml(
                '<mapper namespace="x"><sql id="a"><include refid="b"/></sql>'
                '<sql id="b"><include refid="a"/></sql><select id="s"><include refid="a"/></select></mapper>'
            )
        with self.assertRaises(ValueError):
            mybatis_safety.audit_mapper_xml('<!DOCTYPE mapper [<!ENTITY xxe "bad">]><mapper namespace="x"/>')

        with self.assertRaises(ValueError):
            mybatis_safety.resolve_safe_output(Path("docs/testing/evidence/illegal.json"))

    def test_wave4_architecture_evolution_doc_links_resolve_cleanly(self):
        wave4_doc = REPO_ROOT / "docs/architecture/SYSTEM-EVOLUTION-WAVE4-20261206.md"
        self.assertTrue(wave4_doc.is_file(), f"Missing Wave 4 architecture reference: {wave4_doc}")
        self.assertEqual(_find_markdown_link_issues(wave4_doc), [])


if __name__ == "__main__":
    unittest.main()
