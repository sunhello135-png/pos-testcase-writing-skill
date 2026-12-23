#!/usr/bin/env python3
"""ProcessOn .pos 思维导图用例库离线结构与 7 项量化自检门禁校验脚本。

零第三方依赖（仅 Python 3 标准库）。
支持：
1. 独立新建 .pos 离线结构校验与量化门禁校验；
2. 合并进宿主 .pos 后的保护对比校验（原节点 ID/标题/图标保护、重挂载清单、新旧统计与仅对新增/改动用例严格门禁）。

注意：本脚本仅完成离线 JSON 结构与编写规范校验，不代表已完成 ProcessOn 实际导入验证。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

PRIORITY_PREFIX_RE = re.compile(r"^(🔴【P0】|🟠【P1】|🟡【P2】)\s*")
PRIORITY_LEVEL_RE = re.compile(r"^🔴【(P0)】|^🟠【(P1)】|^🟡【(P2)】")
EXTRA_PRIORITY_RE = re.compile(r"(🔴【P0】|🟠【P1】|🟡【P2】|【P[012]】|\[P[012]\])")
SCENARIO_NODE_RE = re.compile(r"^(正常场景|异常场景|边界场景)([（(]\d+[)）])?$")

# 只匹配用例编号形态，保留标题正文中的业务值（例如 256 字节）。
CASE_SUFFIX_RE = re.compile(
    r"(?:[〔【［\[]\s*(?:[A-Z][A-Z0-9_]*[-_][\w.-]+|[A-Z]{2,}\d+|\d+)\s*[〕】］\]]|\s+[A-Z]{2,}-\d{2,})$"
)
ARCHIVE_SUFFIXES = ("（不计入执行集）", "(不计入执行集)")
MARK_FIELDS = ("icon", "icons", "markers", "tag", "tags")


PLACEHOLDER_PATTERNS = [
    re.compile(r"暂无标题"),
    re.compile(r"是否适用待评审"),
    re.compile(r"待补充"),
    re.compile(r"\bTBD\b", re.IGNORECASE),
    re.compile(r"\bTODO\b", re.IGNORECASE),
    re.compile(r"^0\s*条$"),
]

# 标题噪音规则
PARAM_OR_LOCATION_NOISE_PATTERNS = [
    re.compile(r"[（(]\s*(参数|位置|路径|入口|枚举)\s*[:：]"),
    re.compile(r"根目录\s*/\s*子目录"),
]

SOURCE_FILE_LINE_RE = re.compile(
    r"\b[\w./-]+\.(?:tsx|ts|jsx|js|vue|svelte|go|py|java|kt|rs|rb|php|cs|cpp|c|h|json|yaml|yml)\s*:\s*\d+",
    re.IGNORECASE,
)

# 常见业务/产品缩写与词项白名单，避免把正常中文业务标题里的英文产品词误报为代码标识符
ALLOWED_ENGLISH_TERMS = {
    "WebP", "KiB", "MiB", "GiB", "TiB",
    "AI", "API", "APP", "App", "BVA", "CLI", "CSV", "DB", "DOC", "DOCX",
    "E2E", "EP", "ESC", "Esc", "Excel", "Feishu", "Git", "GitHub", "Google",
    "HTML", "HTTP", "HTTPS", "ID", "iOS", "JSON", "JWT", "Lark", "Linux",
    "Mac", "macOS", "Markdown", "MCP", "MD", "Notion", "OAuth", "OS",
    "P0", "P1", "P2", "PDF", "PNG", "POS", "PR", "PRD", "PPT", "PPTX",
    "QR", "RBAC", "SDK", "SQL", "SSO", "SVG", "Tab", "Token", "TXT",
    "UI", "URL", "UTF", "UX", "Web", "Webhook", "Windows", "XLS", "XLSX",
    "XML", "YAML", "ZIP", "Agent", "Agents", "ProcessOn", "Slack", "Teams",
    "Outlook", "Drive", "Inbox", "Workspace", "Cloud", "Browser", "Prompt",
    "Skill", "Skills", "Emoji", "emoji", "Toast", "toast", "Token", "trim",
}

CAMEL_OR_PASCAL_CODE_RE = re.compile(r"\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*)\b")
UPPER_SNAKE_CONST_RE = re.compile(r"\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b")
LOWER_SNAKE_ENUM_RE = re.compile(r"\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b")

A_NOTATION_RE = re.compile(r"(?:^|<br\s*/?>|\n)\s*1\)\s*[^|｜\n<]+?\s*[|｜]\s*\S+")


def extract_root(data: Any) -> dict[str, Any]:
    """Support both direct root-node .pos and ProcessOn wrapped diagram.elements .pos."""
    if not isinstance(data, dict):
        raise ValueError("顶层 JSON 必须是对象")
    if "diagram" in data and isinstance(data["diagram"], dict):
        elements = data["diagram"].get("elements")
        if isinstance(elements, dict) and "title" in elements:
            return elements
    if "root" in data and isinstance(data["root"], dict) and "title" in data["root"]:
        return data["root"]
    if "title" in data and "children" in data:
        return data
    raise ValueError("未识别到 ProcessOn 根节点结构（需包含 title/children 或 diagram.elements）")


def get_children(node: dict[str, Any]) -> list[dict[str, Any]]:
    children = node.get("children")
    if children is None:
        return []
    if not isinstance(children, list):
        return []
    return [c for c in children if isinstance(c, dict)]


def get_title(node: dict[str, Any]) -> str:
    raw = node.get("title")
    return raw if isinstance(raw, str) else ""


def inline_marks(title: str) -> list[str]:
    # 正文中的表情可能只是输入样本，只有标题开头的标记参与宿主对账。
    return re.findall(r"[✅❌⭐]", re.match(r"^[✅❌⭐️\s]*", title).group())


def has_icons(node: dict[str, Any]) -> bool:
    for key in MARK_FIELDS:
        val = node.get(key)
        if val:
            return True
    title = get_title(node)
    return bool(inline_marks(title))


def is_field_node(title: str) -> bool:
    return bool(re.match(r"^(前置|操作|预期|备注)\s*[:：]", title.strip()))


def is_case_node(node: dict[str, Any], parent_title: str) -> bool:
    title = get_title(node).strip()
    if PRIORITY_PREFIX_RE.match(title.lstrip("✅❌⭐️ ")):
        return True
    if SCENARIO_NODE_RE.match(parent_title.strip()) and not is_field_node(title) and not title.startswith(("说明：", "逻辑：")):
        return True
    children = get_children(node)
    if children and any(re.match(r"^(前置|操作|预期)\s*[:：]", get_title(c).strip()) for c in children):
        return True
    return False


def walk_tree(root: dict[str, Any], archive_titles: tuple[str, ...] = ()) -> dict[str, Any]:
    """Walk the entire tree and collect nodes, structural errors, scenarios, and cases."""
    nodes_by_id: dict[str, dict[str, Any]] = {}
    id_counts: Counter[str] = Counter()
    parent_mismatches: list[dict[str, str]] = []
    empty_titles: list[dict[str, str]] = []
    placeholders: list[dict[str, str]] = []
    empty_scenario_groups: list[dict[str, str]] = []
    scenario_with_count: list[dict[str, str]] = []
    cases: list[dict[str, Any]] = []
    icon_node_ids: set[str] = set()
    total_nodes = 0

    def dfs(node: dict[str, Any], expected_parent_id: str | None, ancestors: list[dict[str, Any]]) -> None:
        nonlocal total_nodes
        total_nodes += 1

        node_id = str(node.get("id", ""))
        title = get_title(node)
        title_stripped = title.strip()
        declared_parent = node.get("parent")
        path_titles = [get_title(a).strip() for a in ancestors] + [title_stripped]
        archived = any(
            title in archive_titles or title.endswith(ARCHIVE_SUFFIXES)
            for title in path_titles
        )
        path_str = " → ".join(t for t in path_titles if t)

        if node_id:
            id_counts[node_id] += 1
            if node_id not in nodes_by_id:
                nodes_by_id[node_id] = {
                    "id": node_id,
                    "title": title,
                    "parent": declared_parent,
                    "actual_parent": expected_parent_id,
                    "path": path_str,
                    "has_icon": has_icons(node),
                    "marks": {k: node[k] for k in (*MARK_FIELDS, "style", "callout") if node.get(k)},
                    "inline_marks": inline_marks(title),
                }
        else:
            parent_mismatches.append({"id": "(missing)", "path": path_str, "reason": "节点缺少 id"})

        if expected_parent_id is not None and declared_parent != expected_parent_id:
            parent_mismatches.append(
                {
                    "id": node_id,
                    "path": path_str,
                    "reason": f"parent={declared_parent!r} 与实际父节点 {expected_parent_id!r} 不一致",
                }
            )

        if not title_stripped:
            empty_titles.append({"id": node_id, "path": path_str})

        if has_icons(node) and node_id:
            icon_node_ids.add(node_id)

        for pat in PLACEHOLDER_PATTERNS:
            if not archived and pat.search(title_stripped):
                placeholders.append({"id": node_id, "title": title_stripped, "path": path_str})
                break

        children = get_children(node)

        scen_match = SCENARIO_NODE_RE.match(title_stripped)
        if scen_match and not archived:
            if scen_match.group(2):
                scenario_with_count.append({"id": node_id, "title": title_stripped, "path": path_str})
            if len(children) == 0:
                empty_scenario_groups.append({"id": node_id, "title": title_stripped, "path": path_str})

        parent_title = get_title(ancestors[-1]) if ancestors else ""
        if ancestors and not archived and is_case_node(node, parent_title):
            scenario_name = parent_title.strip() if SCENARIO_NODE_RE.match(parent_title.strip()) else ""
            if scenario_name and len(ancestors) >= 2:
                small_module_node = ancestors[-2]
            elif ancestors:
                small_module_node = ancestors[-1]
            else:
                small_module_node = root
            cases.append(
                {
                    "id": node_id,
                    "title": title_stripped.lstrip("✅❌⭐️ "),
                    "path": path_str,
                    "scenario": scenario_name,
                    "small_module_id": str(small_module_node.get("id", "")),
                    "small_module_title": get_title(small_module_node).strip(),
                    "children": children,
                }
            )

        next_ancestors = ancestors + [node]
        for child in children:
            dfs(child, node_id or None, next_ancestors)

    dfs(root, None, [])

    duplicate_ids = [nid for nid, cnt in id_counts.items() if cnt > 1]
    return {
        "total_nodes": total_nodes,
        "nodes_by_id": nodes_by_id,
        "duplicate_ids": duplicate_ids,
        "parent_mismatches": parent_mismatches,
        "empty_titles": empty_titles,
        "placeholders": placeholders,
        "empty_scenario_groups": empty_scenario_groups,
        "scenario_with_count": scenario_with_count,
        "cases": cases,
        "icon_node_ids": icon_node_ids,
    }


def detect_title_noise(raw_title: str, business_terms: tuple[str, ...] = ()) -> list[str]:
    reasons: list[str] = []
    m = PRIORITY_PREFIX_RE.match(raw_title)
    bare = raw_title[m.end():].strip() if m else raw_title.strip()

    if not m:
        reasons.append("缺少标准优先级前缀（🔴【P0】/🟠【P1】/🟡【P2】）")
    else:
        if EXTRA_PRIORITY_RE.search(bare):
            reasons.append("标题中存在重复的优先级标签")

    for pat in PARAM_OR_LOCATION_NOISE_PATTERNS:
        if pat.search(bare):
            reasons.append("标题含参数或位置尾巴")
            break

    if CASE_SUFFIX_RE.search(bare):
        reasons.append("标题末尾含用例编号")

    if SOURCE_FILE_LINE_RE.search(bare):
        reasons.append("标题含源码文件名或行号")

    # Check code identifiers while respecting product-term whitelist
    bad_identifiers: list[str] = []
    for regex in (CAMEL_OR_PASCAL_CODE_RE, UPPER_SNAKE_CONST_RE, LOWER_SNAKE_ENUM_RE):
        for token in regex.findall(bare):
            if token not in ALLOWED_ENGLISH_TERMS and token not in business_terms:
                bad_identifiers.append(token)
    if bad_identifiers:
        reasons.append(f"标题疑似含代码标识符/原始枚举: {', '.join(sorted(set(bad_identifiers)))}")

    return reasons


def normalize_case_title(raw_title: str) -> str:
    bare = PRIORITY_PREFIX_RE.sub("", raw_title.strip()).strip()
    return re.sub(r"\s+", "", bare)


def get_priority(raw_title: str) -> str | None:
    m = PRIORITY_LEVEL_RE.match(raw_title.strip())
    if not m:
        return None
    return m.group(1) or m.group(2) or m.group(3)


def audit_cases(
    cases: list[dict[str, Any]],
    scope_case_ids: set[str] | None,
    business_terms: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Run quantitative case quality checks on in-scope cases (all or newly added/changed)."""
    title_noise_issues: list[dict[str, Any]] = []
    long_title_warnings: list[dict[str, Any]] = []
    field_issues: list[dict[str, Any]] = []
    per_case_note_issues: list[dict[str, Any]] = []
    a_notation_warnings: list[dict[str, Any]] = []
    priority_rule_issues: list[dict[str, Any]] = []
    priority_dist: Counter[str] = Counter()

    # Duplicate check grouped by small module across all scenario groups
    by_small_module: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for c in cases:
        by_small_module[c["small_module_id"] or c["small_module_title"]].append(c)

    duplicate_in_small_module: list[dict[str, Any]] = []
    for sm_key, sm_cases in by_small_module.items():
        norm_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for c in sm_cases:
            norm_groups[normalize_case_title(c["title"])].append(c)
        for norm_title, group in norm_groups.items():
            if len(group) > 1:
                # In host-merge mode, only flag if at least one duplicate is in scope (newly added/modified)
                if scope_case_ids is None or any(c["id"] in scope_case_ids for c in group):
                    duplicate_in_small_module.append(
                        {
                            "small_module": group[0]["small_module_title"],
                            "normalized_title": norm_title,
                            "cases": [{"id": x["id"], "title": x["title"], "scenario": x["scenario"]} for x in group],
                        }
                    )

    scoped_count = 0
    for c in cases:
        prio = get_priority(c["title"])
        priority_dist[prio or "MISSING"] += 1

        if scope_case_ids is not None and c["id"] not in scope_case_ids:
            continue
        scoped_count += 1

        noise = detect_title_noise(c["title"], business_terms)
        if noise:
            title_noise_issues.append({"id": c["id"], "title": c["title"], "reasons": noise})

        bare_len = len(PRIORITY_PREFIX_RE.sub("", c["title"]).strip())
        if bare_len > 30:
            long_title_warnings.append({"id": c["id"], "title": c["title"], "length": bare_len})

        if c["scenario"].startswith(("异常场景", "边界场景")) and prio != "P2":
            priority_rule_issues.append(
                {"id": c["id"], "title": c["title"], "reason": f"异常和边界场景固定归 P2，当前为 {prio}"}
            )

        child_titles = [get_title(ch).strip() for ch in c["children"]]
        note_children = [t for t in child_titles if re.match(r"^备注\s*[:：]", t)]
        if note_children:
            per_case_note_issues.append({"id": c["id"], "title": c["title"], "reason": "单条用例下存在「备注」节点"})

        non_note_children = [t for t in child_titles if not re.match(r"^备注\s*[:：]", t)]
        expected_labels = ["前置", "操作", "预期"]
        found_labels: list[str] = []
        empty_fields: list[str] = []
        expect_text = ""

        # 三字段仍须位于最前面。兼容旧库中已有的样本和核对材料。
        for child in reversed(c["children"][3:]):
            label = get_title(child).strip()
            if not re.fullmatch(r"(测试数据|核对说明|补充)(?:[:：].*)?", label, re.DOTALL):
                break
            if not get_children(child) and not re.search(r"[:：]\s*\S", label):
                break
            non_note_children.pop()
        for t in non_note_children:
            fm = re.match(r"^(前置|操作|预期)\s*[:：]\s*(.*)$", t, flags=re.DOTALL)
            if fm:
                lbl, val = fm.group(1), fm.group(2).strip()
                found_labels.append(lbl)
                if not val:
                    empty_fields.append(lbl)
                if lbl == "预期":
                    expect_text = val

        missing = [lbl for lbl in expected_labels if lbl not in found_labels]
        order_ok = found_labels == expected_labels and len(non_note_children) == 3
        if missing or empty_fields or not order_ok:
            reasons: list[str] = []
            if missing:
                reasons.append(f"缺少字段: {', '.join(missing)}")
            if empty_fields:
                reasons.append(f"空字段: {', '.join(empty_fields)}")
            if not missing and not order_ok:
                reasons.append(f"子节点非严格有序三字段（当前: {found_labels}，共 {len(non_note_children)} 个）")
            field_issues.append({"id": c["id"], "title": c["title"], "reasons": reasons})

        if expect_text and not A_NOTATION_RE.search(expect_text):
            a_notation_warnings.append(
                {"id": c["id"], "title": c["title"], "reason": "预期字段未检测到标准 A 记法（1) 维度 ｜ 内容）"}
            )

    complete_fields = scoped_count - len(field_issues)
    completeness_pct = 100.0 if scoped_count == 0 else round(complete_fields * 100.0 / scoped_count, 2)

    return {
        "scoped_case_count": scoped_count,
        "total_case_count": len(cases),
        "priority_distribution": dict(priority_dist),
        "title_noise_issues": title_noise_issues,
        "long_title_warnings": long_title_warnings,
        "duplicate_in_small_module": duplicate_in_small_module,
        "field_issues": field_issues,
        "per_case_note_issues": per_case_note_issues,
        "a_notation_warnings": a_notation_warnings,
        "priority_rule_issues": priority_rule_issues,
        "three_field_completeness_pct": completeness_pct,
    }


def compare_with_host(host_walk: dict[str, Any], target_walk: dict[str, Any]) -> dict[str, Any]:
    host_nodes = host_walk["nodes_by_id"]
    target_nodes = target_walk["nodes_by_id"]

    missing_ids = [
        {"id": nid, "title": info["title"], "path": info["path"]}
        for nid, info in host_nodes.items()
        if nid not in target_nodes
    ]
    modified_titles = [
        {
            "id": nid,
            "before": info["title"],
            "after": target_nodes[nid]["title"],
        }
        for nid, info in host_nodes.items()
        if nid in target_nodes and info["title"] != target_nodes[nid]["title"]
    ]
    reparented_nodes = [
        {
            "id": nid,
            "title": info["title"],
            "before_parent": info["actual_parent"],
            "after_parent": target_nodes[nid]["actual_parent"],
        }
        for nid, info in host_nodes.items()
        if nid in target_nodes and info["actual_parent"] != target_nodes[nid]["actual_parent"]
    ]
    lost_icons = [
        {"id": nid, "title": host_nodes[nid]["title"]}
        for nid in host_walk["icon_node_ids"]
        if nid not in target_walk["icon_node_ids"]
    ]

    changed_marks = [
        {"id": nid, "title": info["title"]}
        for nid, info in host_nodes.items()
        if (info["marks"] or info["inline_marks"])
        and (nid not in target_nodes or any(
            info[key] != target_nodes[nid][key] for key in ("marks", "inline_marks")
        ))
    ]

    host_ids = set(host_nodes.keys())
    new_node_ids = {nid for nid in target_nodes if nid not in host_ids}
    modified_ids = {m["id"] for m in modified_titles}

    return {
        "host_total_nodes": host_walk["total_nodes"],
        "target_total_nodes": target_walk["total_nodes"],
        "host_total_cases": len(host_walk["cases"]),
        "target_total_cases": len(target_walk["cases"]),
        "host_icon_count": len(host_walk["icon_node_ids"]),
        "target_icon_count": len(target_walk["icon_node_ids"]),
        "missing_original_nodes": missing_ids,
        "modified_original_titles": modified_titles,
        "reparented_original_nodes": reparented_nodes,
        "lost_original_icons": lost_icons,
        "changed_original_marks": changed_marks,
        "new_node_ids": new_node_ids,
        "modified_ids": modified_ids,
    }


def render_text_report(result: dict[str, Any]) -> str:
    gates = result["gates"]
    passed = result["passed"]
    lines = [
        "# ProcessOn `.pos` 离线校验报告",
        "",
        f"- **目标文件**：`{result['target_file']}`",
    ]
    if result.get("host_file"):
        lines.append(f"- **宿主对照文件**：`{result['host_file']}`")
    lines.append(f"- **总体结论**：{'✅ 通过离线校验' if passed else '❌ 未通过离线校验（存在阻塞项）'}")
    lines.append(
        f"- **节点与用例统计**：节点 {result['stats']['total_nodes']} 个，用例 {result['stats']['total_cases']} 条，"
        f"图标节点 {result['stats']['icon_nodes']} 个"
    )
    pdist = result["case_audit"]["priority_distribution"]
    lines.append(
        f"- **优先级分布**：P0={pdist.get('P0', 0)} / P1={pdist.get('P1', 0)} / P2={pdist.get('P2', 0)}"
        + (f" / 缺失={pdist['MISSING']}" if pdist.get("MISSING") else "")
    )
    lines.append("")

    if result.get("host_diff"):
        hd = result["host_diff"]
        lines.extend(
            [
                "## 宿主合并保护对照",
                "",
                "| 检查项 | 变更前（宿主） | 变更后（目标） | 校验结果 |",
                "| --- | --- | --- | --- |",
                f"| 总节点数 | {hd['host_total_nodes']} | {hd['target_total_nodes']} | Δ {hd['target_total_nodes'] - hd['host_total_nodes']:+d} |",
                f"| 总用例数 | {hd['host_total_cases']} | {hd['target_total_cases']} | Δ {hd['target_total_cases'] - hd['host_total_cases']:+d} |",
                f"| 图标节点数 | {hd['host_icon_count']} | {hd['target_icon_count']} | 丢失 {len(hd['lost_original_icons'])} |",
                f"| 原节点丢失数 | - | - | {len(hd['missing_original_nodes'])} |",
                f"| 原节点标题改动数 | - | - | {len(hd['modified_original_titles'])} |",
                f"| 原节点重挂载数（仅改 parent） | - | - | {len(hd['reparented_original_nodes'])} |",
                "",
            ]
        )

    lines.extend(
        [
            "## 结构完整性与量化自检门禁",
            "",
            "| 检查项 | 当前值 | 合格门槛 | 状态 |",
            "| --- | --- | --- | --- |",
        ]
    )
    for g in gates:
        mark = "✅" if g["ok"] else "❌"
        lines.append(f"| {g['name']} | {g['actual']} | {g['expected']} | {mark} |")
    lines.append("")

    # Details for any failures or warnings
    details = result["details"]
    detail_sections = [
        ("重复 ID", details["duplicate_ids"]),
        ("Parent 引用错误", details["parent_mismatches"]),
        ("空标题节点", details["empty_titles"]),
        ("新增/范围内空场景分组", details["empty_scenario_groups"]),
        ("占位文案命中", details["placeholders"]),
        ("标题噪音命中", details["title_noise_issues"]),
        ("同小模块重名（忽略优先级前缀）", details["duplicate_in_small_module"]),
        ("三字段不完整或顺序异常", details["field_issues"]),
        ("单条用例挂备注违规", details["per_case_note_issues"]),
        ("优先级规则冲突（如异常和边界场景非 P2）", details["priority_rule_issues"]),
        ("提醒：标题超过 30 字（非阻塞，建议精简至 12–25 字）", details["long_title_warnings"]),
        ("提醒：预期未命中标准 A 记法（建议核查）", details["a_notation_warnings"]),
        ("提醒：场景节点带用例数括号（建议仅写场景名）", details["scenario_with_count"]),
    ]
    if result["host_diff"]:
        detail_sections.extend([
            ("原标记丢失", result["host_diff"]["lost_original_icons"]),
            ("原标记内容变化", result["host_diff"]["changed_original_marks"]),
        ])
    for sec_title, items in detail_sections:
        if not items:
            continue
        lines.append(f"### {sec_title}（{len(items)}）")
        lines.append("")
        for item in items[:20]:
            lines.append(f"- `{json.dumps(item, ensure_ascii=False)}`")
        if len(items) > 20:
            lines.append(f"- … 其余 {len(items) - 20} 条已省略，可使用 `--format json` 查看全量。")
        lines.append("")

    lines.append("> **验证范围声明**：本报告仅为离线 JSON 结构与编写规范校验结果，不代表已完成 ProcessOn 实际导入验证。实际导入验证需在授权的 ProcessOn 环境中导入确认。")
    return "\n".join(lines).rstrip() + "\n"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="对 ProcessOn .pos 用例库执行离线结构完整性、宿主合并保护与 7 项量化自检门禁校验。"
    )
    parser.add_argument("--target", required=True, help="待校验的 .pos 文件路径")
    parser.add_argument("--host", help="可选：合并前的宿主 .pos 文件路径，用于校验原节点保护与新增差异")
    parser.add_argument(
        "--check-all",
        action="store_true",
        help="即使提供了 --host，也对全库所有用例（而非仅新增/改动用例）执行标题/三字段/备注严格校验",
    )
    parser.add_argument(
        "--allow-host-mutations",
        action="store_true",
        help="已获用户授权删改宿主节点时传入：仍报告原节点丢失/改名清单，但不因此返回非零退出码",
    )
    parser.add_argument("--archive-title", action="append", default=[],
                        help="排除执行统计的归档分组全名，可重复传入。保留结构与标记校验")
    parser.add_argument("--business-term", action="append", default=[],
                        help="本项目实际使用的业务专名，跳过该词的代码标识符误报，可重复传入")
    parser.add_argument("--format", choices=("text", "json"), default="text", help="输出格式（默认 text）")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    target_path = Path(args.target)
    if not target_path.exists():
        print(f"[ERROR] 目标文件不存在: {target_path}", file=sys.stderr)
        return 1

    try:
        target_data = json.loads(target_path.read_text(encoding="utf-8"))
        target_root = extract_root(target_data)
    except Exception as exc:
        print(f"[ERROR] 目标 .pos 解析失败: {exc}", file=sys.stderr)
        return 1

    target_walk = walk_tree(target_root, tuple(args.archive_title))

    host_diff: dict[str, Any] | None = None
    scope_node_ids: set[str] | None = None
    scope_case_ids: set[str] | None = None

    if args.host:
        host_path = Path(args.host)
        if not host_path.exists():
            print(f"[ERROR] 宿主文件不存在: {host_path}", file=sys.stderr)
            return 1
        try:
            host_data = json.loads(host_path.read_text(encoding="utf-8"))
            host_root = extract_root(host_data)
        except Exception as exc:
            print(f"[ERROR] 宿主 .pos 解析失败: {exc}", file=sys.stderr)
            return 1
        host_walk = walk_tree(host_root, tuple(args.archive_title))
        host_diff = compare_with_host(host_walk, target_walk)
        if not args.check_all:
            scope_node_ids = host_diff["new_node_ids"] | host_diff["modified_ids"]
            scope_node_ids.update(item["id"] for item in host_diff["reparented_original_nodes"])
            # A case is in scope if the case node itself or any of its direct children is new/modified
            scope_case_ids = set()
            for c in target_walk["cases"]:
                parent_id = target_walk["nodes_by_id"].get(c["id"], {}).get("actual_parent")
                if (c["id"] in scope_node_ids or parent_id in scope_node_ids
                        or any(str(ch.get("id", "")) in scope_node_ids for ch in c["children"])):
                    scope_case_ids.add(c["id"])

    case_audit = audit_cases(target_walk["cases"], scope_case_ids, tuple(args.business_term))

    # Filter empty scenario groups & placeholders to in-scope nodes when comparing against host (unless --check-all)
    if scope_node_ids is not None:
        scoped_empty_groups = [g for g in target_walk["empty_scenario_groups"] if g["id"] in scope_node_ids]
        scoped_placeholders = [p for p in target_walk["placeholders"] if p["id"] in scope_node_ids]
        scoped_scenario_counts = [s for s in target_walk["scenario_with_count"] if s["id"] in scope_node_ids]
    else:
        scoped_empty_groups = target_walk["empty_scenario_groups"]
        scoped_placeholders = target_walk["placeholders"]
        scoped_scenario_counts = target_walk["scenario_with_count"]

    gates: list[dict[str, Any]] = [
        {"name": "重复 ID", "actual": len(target_walk["duplicate_ids"]), "expected": "= 0", "ok": len(target_walk["duplicate_ids"]) == 0},
        {"name": "Parent 引用错误", "actual": len(target_walk["parent_mismatches"]), "expected": "= 0", "ok": len(target_walk["parent_mismatches"]) == 0},
        {"name": "空标题节点", "actual": len(target_walk["empty_titles"]), "expected": "= 0", "ok": len(target_walk["empty_titles"]) == 0},
        {"name": "空场景分组（0 条）", "actual": len(scoped_empty_groups), "expected": "= 0", "ok": len(scoped_empty_groups) == 0},
        {"name": "占位文案", "actual": len(scoped_placeholders), "expected": "= 0", "ok": len(scoped_placeholders) == 0},
        {"name": "标题噪音", "actual": len(case_audit["title_noise_issues"]), "expected": "= 0", "ok": len(case_audit["title_noise_issues"]) == 0},
        {"name": "同小模块重名（去优先级前缀）", "actual": len(case_audit["duplicate_in_small_module"]), "expected": "= 0", "ok": len(case_audit["duplicate_in_small_module"]) == 0},
        {"name": "三字段完整率（前置/操作/预期）", "actual": f"{case_audit['three_field_completeness_pct']}%", "expected": "= 100%", "ok": len(case_audit["field_issues"]) == 0},
        {"name": "单条用例备注节点", "actual": len(case_audit["per_case_note_issues"]), "expected": "= 0", "ok": len(case_audit["per_case_note_issues"]) == 0},
        {"name": "异常和边界场景非 P2 冲突", "actual": len(case_audit["priority_rule_issues"]), "expected": "= 0", "ok": len(case_audit["priority_rule_issues"]) == 0},
    ]

    if host_diff is not None:
        gates.append({"name": "原标记丢失", "actual": len(host_diff["lost_original_icons"]), "expected": "= 0", "ok": not host_diff["lost_original_icons"]})
        gates.append({"name": "原标记内容变化", "actual": len(host_diff["changed_original_marks"]), "expected": "= 0", "ok": not host_diff["changed_original_marks"]})

    if host_diff is not None and not args.allow_host_mutations:
        gates.extend(
            [
                {"name": "宿主原节点丢失", "actual": len(host_diff["missing_original_nodes"]), "expected": "= 0", "ok": len(host_diff["missing_original_nodes"]) == 0},
                {"name": "宿主原节点标题被改", "actual": len(host_diff["modified_original_titles"]), "expected": "= 0", "ok": len(host_diff["modified_original_titles"]) == 0},
            ]
        )

    passed = all(g["ok"] for g in gates)

    serializable_host_diff = None
    if host_diff is not None:
        serializable_host_diff = {k: v for k, v in host_diff.items() if k not in ("new_node_ids", "modified_ids")}

    result = {
        "target_file": str(target_path),
        "project_options": {"archive_titles": args.archive_title, "business_terms": args.business_term},
        "host_file": args.host,
        "passed": passed,
        "verification_scope": "offline_only_not_processon_import_verified",
        "stats": {
            "total_nodes": target_walk["total_nodes"],
            "total_cases": len(target_walk["cases"]),
            "scoped_cases": case_audit["scoped_case_count"],
            "icon_nodes": len(target_walk["icon_node_ids"]),
        },
        "host_diff": serializable_host_diff,
        "case_audit": {
            "priority_distribution": case_audit["priority_distribution"],
            "three_field_completeness_pct": case_audit["three_field_completeness_pct"],
        },
        "gates": gates,
        "details": {
            "duplicate_ids": target_walk["duplicate_ids"],
            "parent_mismatches": target_walk["parent_mismatches"],
            "empty_titles": target_walk["empty_titles"],
            "empty_scenario_groups": scoped_empty_groups,
            "placeholders": scoped_placeholders,
            "title_noise_issues": case_audit["title_noise_issues"],
            "duplicate_in_small_module": case_audit["duplicate_in_small_module"],
            "field_issues": case_audit["field_issues"],
            "per_case_note_issues": case_audit["per_case_note_issues"],
            "priority_rule_issues": case_audit["priority_rule_issues"],
            "long_title_warnings": case_audit["long_title_warnings"],
            "a_notation_warnings": case_audit["a_notation_warnings"],
            "scenario_with_count": scoped_scenario_counts,
        },
    }

    if args.format == "json":
        sys.stdout.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    else:
        sys.stdout.write(render_text_report(result))

    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
