import copy
import importlib.util
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree as ET


SCRIPT = Path(__file__).resolve().parents[1] / "verify-fix-regressions.py"
SPEC = importlib.util.spec_from_file_location("verify_fix_regressions", SCRIPT)
regressions = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(regressions)


class MapperPredicateRegressionTest(unittest.TestCase):
    def setUp(self):
        self.tree = ET.parse(regressions.mapper)

    def verify(self):
        with tempfile.TemporaryDirectory() as directory:
            mapper = Path(directory) / "mapper.xml"
            self.tree.write(mapper, encoding="utf-8", xml_declaration=True)
            regressions.verify_mapper(mapper)

    def test_shared_filters_are_accepted(self):
        self.verify()

    def test_count_cannot_use_the_managed_filter(self):
        include = self.tree.getroot().find("./select[@id='count']/include")
        include.set("refid", "managedSearchFilter")
        with self.assertRaises(AssertionError):
            self.verify()

    def test_count_cannot_use_a_partial_copy_of_public_filter(self):
        root = self.tree.getroot()
        original = root.find("./sql[@id='publicSearchFilter']")
        partial = copy.deepcopy(original)
        partial.set("id", "partialPublicFilter")
        partial.remove(partial.find("./if[@test='publicOnly']"))
        root.append(partial)
        root.find("./select[@id='count']/include").set("refid", "partialPublicFilter")
        with self.assertRaises(AssertionError):
            self.verify()

    def test_count_cannot_add_a_separate_filter(self):
        count = self.tree.getroot().find("./select[@id='count']")
        extra = ET.SubElement(count, "if", {"test": "extra"})
        extra.text = "AND p.category_code=#{category}"
        with self.assertRaises(AssertionError):
            self.verify()

    def test_count_cannot_change_the_join(self):
        count = self.tree.getroot().find("./select[@id='count']")
        count.text = count.text.replace("JOIN mer_merchant m ON p.merchant_id=m.id", "")
        with self.assertRaises(AssertionError):
            self.verify()

    def test_count_cannot_make_the_filter_optional(self):
        count = self.tree.getroot().find("./select[@id='count']")
        include = count.find("include")
        count.remove(include)
        optional = ET.SubElement(count, "if", {"test": "optional"})
        optional.append(include)
        with self.assertRaises(AssertionError):
            self.verify()

    def test_unresolved_include_fails_closed(self):
        include = self.tree.getroot().find("./select[@id='count']/include")
        include.set("refid", "missingFilter")
        with self.assertRaises(AssertionError):
            self.verify()

    def test_sort_join_cannot_use_inner_join(self):
        when = self.tree.getroot().find("./select[@id='search']/choose[1]/when[1]")
        when.text = when.text.replace("LEFT JOIN", "INNER JOIN", 1)
        with self.assertRaises(AssertionError):
            self.verify()

    def test_sort_join_must_group_by_product_id(self):
        when = self.tree.getroot().find("./select[@id='search']/choose[1]/when[1]")
        for child in list(when):
            if child.tail and "GROUP BY s.product_id" in child.tail:
                child.tail = child.tail.replace("GROUP BY s.product_id", "")
        with self.assertRaises(AssertionError):
            self.verify()

    def test_search_cannot_add_where_predicate_after_sort_join(self):
        choose = self.tree.getroot().find("./select[@id='search']/choose[1]")
        choose.tail = choose.tail.replace("WHERE 1=1", "WHERE 1=1 AND p.status='PUBLISHED'", 1)
        with self.assertRaises(AssertionError):
            self.verify()

    def test_count_cannot_use_sort_join(self):
        search_choose = copy.deepcopy(self.tree.getroot().find("./select[@id='search']/choose[1]"))
        count = self.tree.getroot().find("./select[@id='count']")
        count.text = count.text.replace("WHERE 1=1", "")
        count.insert(0, search_choose)
        with self.assertRaises(AssertionError):
            self.verify()


if __name__ == "__main__":
    unittest.main()
