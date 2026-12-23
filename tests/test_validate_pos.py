"""离线检查修订库的分级、标题、标记及执行范围。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import validate_pos as pos


def sample(scenario="正常场景", priority="🟠【P1】", suffix=""):
    fields = ["前置：已登录", "操作：输入星⭐️", "预期：1) 消息 ｜ 对方只收到一条"]
    case = dict(id="c", title=priority + " 重新发送消息" + suffix, parent="s", icons=["ok"],
                children=[dict(id=str(i), title=f, parent="c") for i, f in enumerate(fields)])
    return dict(id="root", title="测试", children=[
        dict(id="s", title=scenario, parent="root", children=[case])])


def audit(tree):
    return pos.audit_cases(pos.walk_tree(tree)["cases"], None)


class RevisionChecks(unittest.TestCase):
    def test_priority(self):
        for scenario in ("异常场景", "边界场景（4）"):
            for i, priority in enumerate(("🔴【P0】", "🟠【P1】", "🟡【P2】")):
                issues = audit(sample(scenario, priority))["priority_rule_issues"]
                self.assertEqual(bool(issues), i != 2)
        self.assertFalse(audit(sample())["priority_rule_issues"])

    def test_identifiers(self):
        for suffix in ("〔TC-030〕", "〔CASE-新建〕", "【QA-011】", "[IM-030]", " TC-032"):
            self.assertTrue(audit(sample(suffix=suffix))["title_noise_issues"], suffix)
        for suffix in (" 256 字节", " 100 MiB", " WebP", "第 3 页"):
            self.assertFalse(audit(sample(suffix=suffix))["title_noise_issues"], suffix)

    def test_same_icon_count_different_mark(self):
        tree = sample()
        before = pos.walk_tree(tree)
        self.assertEqual(before["icon_node_ids"], {"c"})
        tree["children"][0]["children"][0]["icons"] = ["error"]
        diff = pos.compare_with_host(before, pos.walk_tree(tree))
        self.assertEqual([x["id"] for x in diff["changed_original_marks"]], ["c"])

    def test_archive_keeps_structural_checks(self):
        tree = sample()
        tree["title"] = "历史记录（不计入执行集）"
        tree["children"][0]["parent"] = "wrong"
        report = pos.walk_tree(tree)
        self.assertEqual(report["cases"], [])
        self.assertEqual(report["icon_node_ids"], {"c"})
        self.assertEqual(len(report["parent_mismatches"]), 1)

    def test_project_terms_are_local_to_one_run(self):
        tree = sample(suffix=" OrderDesk")
        cases = pos.walk_tree(tree)["cases"]
        self.assertFalse(pos.audit_cases(cases, None, ("OrderDesk",))["title_noise_issues"])
        self.assertTrue(pos.audit_cases(cases, None)["title_noise_issues"])
        self.assertTrue(pos.detect_title_noise("🟠【P1】 OrderDesk 生成报表〔TC-033〕", ("OrderDesk",)))

    def test_project_archive_matches_only_the_selected_group(self):
        tree = sample()
        tree["title"] = "已退役流程"
        self.assertEqual(len(pos.walk_tree(tree, ("已退役",))["cases"]), 1)
        self.assertEqual(len(pos.walk_tree(tree, ("已退役流程",))["cases"]), 0)
        self.assertEqual(len(pos.walk_tree(tree)["cases"]), 1)

    def test_data_cannot_replace_required_field(self):
        tree = sample()
        fields = tree["children"][0]["children"][0]["children"]
        fields.append(dict(id="data", parent="c", title="测试数据：一条消息"))
        self.assertFalse(audit(tree)["field_issues"])
        fields.pop(1)
        self.assertTrue(audit(tree)["field_issues"])
