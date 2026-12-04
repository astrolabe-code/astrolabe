#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ **解析器桥** —— 把 `codeparser` 的产出变成索引里能落库的节点与边

## 为什么是"桥"而不是"重写"

```\n * `codeparser/`（892 行）不依赖 Django ⇒ **原样复用**，一行不改\n * `graph/identity.py`（vid 算法）也不依赖 Django ⇒ 直接 import\n * `graph/writer.py` 依赖 ORM ⇒ **不复用**，这里重写一份「纯字典」版本\n ```\n *
⚠★ vid 必须和社区版**完全一致**（同一段代码算出来的 vid 相同），
  所以只能调 `identity.canonical` / `identity.assign_vids`，⛔ 不要自己算哈希。

## 边怎么解析

沿用 `graph/writer.py::_resolve` 的口径（三种引用形态），但**更保守**：

```
unresolved#call#<name>   同名只有 1 个 ⇒ 连；⚠ 同名多个 ⇒ **不连**（宁可漏不要错）
unresolved#include#<x>   按文件名/模块名分层匹配，唯一才连
```

⚠ 社区版是"同名取路径最短者"，会**连错**；个人版没有人工兜底（用户不会去改图），
  错边比漏边伤害大得多 ⇒ 这里选择"唯一才连"。
"""

from __future__ import annotations

from pathlib import Path

import os
import sys

import paths  # noqa: F401 —— ★ 统一把 `app/` 挂到 sys.path（见 paths.py）

import filefilter  # noqa: E402
from codeparser.imports import resolve_imports  # noqa: E402
from codeparser.postpass import reparent_contains  # noqa: E402
from codeparser.scanner import scan_and_parse  # noqa: E402
from graph import identity  # noqa: E402

_UNRESOLVED = "unresolved#"


def _index(nodes_with_vid):
    by_uid: dict[str, int] = {}
    by_name: dict[str, list[tuple[int, str, int]]] = {}
    by_qname: dict[str, list[int]] = {}
    # ★★ 末段 → [(qname, vid)]：限定调用的"后缀匹配"以前要遍历**全部** qname ⚠
    #   实测 fmt：38,690,889 次 endswith / 14.9 秒 ⇒ 用一个普通对手就能拖住解析
    #   现在只在"同名末段"的小桶里比，量级从 O(边×节点) 降到 O(边×同名数)
    by_qtail: dict[str, list[tuple[str, int]]] = {}
    by_basename: dict[str, list[int]] = {}
    by_stem: dict[str, list[int]] = {}

    for rec, uid in nodes_with_vid:
        vid = rec["vid"]
        by_uid.setdefault(uid, vid)
        if rec.get("qname"):
            qn = rec["qname"]
            by_qname.setdefault(qn, []).append(vid)
            for sep in ("::", "."):
                if sep in qn:
                    by_qtail.setdefault(qn.rpartition(sep)[2], []).append((qn, vid))
                    break
            else:
                by_qtail.setdefault(qn, []).append((qn, vid))
        by_name.setdefault(rec["name"], []).append((vid, rec["rel_path"], rec["line"]))
        base = os.path.basename(rec["rel_path"] or "")
        if base:
            by_basename.setdefault(base, []).append(vid)
            by_stem.setdefault(os.path.splitext(base)[0], []).append(vid)
    return by_uid, by_name, by_qname, by_basename, by_stem, by_qtail


def _resolve(
    ref: str, idx, stats: dict, caller_qname: str = "", caller_lang: str = "", lang_of=None
) -> int | None:
    by_uid, by_name, by_qname, by_basename, by_stem, by_qtail = idx
    if not ref:
        return None

    if not ref.startswith(_UNRESOLVED):
        vid = by_uid.get(ref)
        if vid is None:
            stats["unresolvedUid"] += 1
        return vid

    parts = ref.split("#", 2)
    what = parts[1] if len(parts) > 1 else ""
    value = parts[2] if len(parts) > 2 else ""

    if what == "qcall":
        # ★★ 带限定的调用（`A.run()` / `ns::f()` / `self.run()`）⚠
        #   只在**限定名能精确对上**时才连；对不上就当作没解析出来（宁可漏，不要错）
        #   ⛔ 不做类型推断：`a.run()` 里 a 是什么类型，静态看不出来 ⇒ 一律不连
        q = value.strip().replace("->", "::")
        sep = "::" if "::" in q else "."

        head, _, tail = q.rpartition(sep)
        if not head:
            head, tail = q.rpartition(".")
        if not tail:
            stats["unresolvedCall"] += 1
            return None

        # `self.run()` / `this->run()` ⇒ 调用者自己所在的类（这个是确定的，不算猜）
        if head in ("self", "this"):
            if not caller_qname:
                stats["unresolvedCall"] += 1
                return None
            parent = caller_qname.rpartition(sep)[0]
            head = parent
            if not head:
                stats["unresolvedCall"] += 1
                return None

        target = f"{head}{sep}{tail}"
        cands = by_qname.get(target) or []
        if len(cands) == 1:
            return cands[0]

        # 次级：限定名是路径后缀（`mod.A.run` 对 `A.run`），唯一才算
        # ★ 只在"末段同名"的桶里比后缀（⛔ 不再遍历全部 qname）
        bucket = by_qtail.get(tail) or []
        suffix = [v for qn, v in bucket if qn.endswith(sep + target)]
        if len(suffix) == 1:
            return suffix[0]

        # ★★ 兜底：退回"名字全局唯一"这条判准 ⚠
        #   限定名只是**更强的约束**，不是**必需的前提**：
        #   全项目只有一个 `run` 时，`a.run()` 指的必然是它 —— 这不是猜。
        #   ⛔ 仍然不按类型推断（`a` 是什么类型，静态看不出来）。
        plain = by_name.get(tail) or []
        if len(plain) == 1:
            return plain[0][0]

        n = len(cands) + len(suffix) + len(plain)
        stats["ambiguousCall" if n > 1 else "unresolvedCall"] += 1
        return None

    if what == "type":
        # ★★ 基类 / 接口（`extends` / `implements` 的目标）⚠
        #   只认"能确定的"：限定名精确匹配，或名字唯一
        #   ★★ 而且**必须同语言**：Java 的 `extends Base` 绝不能连到 C 的 `struct Base`
        #      （踩过：跨语言按名字唯一匹配，连出了一条完全错误的继承边）
        same = (lambda v: lang_of.get(v, "") == caller_lang) if lang_of else (lambda v: True)
        cands = [v for v in (by_qname.get(value) or []) if same(v)]
        if len(cands) == 1:
            return cands[0]
        plain = [t for t in (by_name.get(value) or []) if same(t[0])]
        if len(plain) == 1:
            return plain[0][0]
        key = "ambiguousType" if (len(cands) + len(plain)) > 1 else "unresolvedType"
        stats[key] = stats.get(key, 0) + 1
        return None

    if what == "call":
        cands = by_name.get(value) or []
        if len(cands) == 1:
            return cands[0][0]
        # ⚠ 0 个 = 库里没这段（外部函数）；多个 = 同名歧义 ⇒ 都不连
        stats["ambiguousCall" if len(cands) > 1 else "unresolvedCall"] += 1
        return None

    if what == "include":
        # ★★ 导入/包含已经在 `codeparser/imports.py` 里统一解析过了（两版共用）⚠
        #   走到这里说明"语料里没有 / 多候选" ⇒ 如实计一条未解析，⛔ 不再自己猜名字
        stats["unresolvedInclude"] += 1
        return None

    if what == "in":
        raw = value.strip()
        vids = by_basename.get(raw) or []
        return vids[0] if len(vids) == 1 else None

    return None


def parse_project(
    root: str,
    max_files: int = 20000,
    max_seconds: float | None = 120.0,
    max_total_bytes: int = 256 << 20,
) -> dict:
    """解析一个代码目录 ⇒ {nodes, edges, stats}

    ⚠ 节点、边的字段名与 `store.replace_graph` 对齐；调用方只管落库。
    """
    # ★★★ 文件过滤（移植所有者那份 `ignore.py` + `code_scanner.py`）⚠
    #   · 默认忽略 + 仓库 .gitignore + 隐藏项 + 软链/硬链 + 300KB 上限 + 扩展名白名单
    #   · ⛔ 不改变节点身份（vid 只由 kind|file|name|line|line_end 决定）
    accept_dir, accept_file = filefilter.make_acceptors(root)
    result, scan = scan_and_parse(
        root,
        max_files=max_files,
        accept_dir=accept_dir,
        accept_file=accept_file,
        # ★ 硬预算：恶意仓库（几十万文件 / GB 单文件 / 深层嵌套）必须能被中断 ⚠
        max_seconds=max_seconds,
        max_total_bytes=max_total_bytes,
    )

    return _finalize(result, scan)


def parse_sources(
    paths: list[str],
    read_text,                      # Callable[[str], str] —— 按路径取正文（db_client.snapshot.read_text）
    max_files: int = 20000,
    max_seconds: float | None = 120.0,
    max_total_bytes: int = 256 << 20,
) -> dict:
    """★ 解析**已冻结的源码**（GitHub 模式）。

    调用方（parser worker）：
      ① `snapshot.list_paths(data_dir)` 拿到路径列表；
      ② 对每个路径调 `read_text(path)` 取正文。

    ⚠ 这里**只做语言判定 + tree-sitter 解析** ——
      扫描 / 过滤 / 大小限制/ 二进制判定**全在 snapshot.build 时做完了**，
      ⛔ 不重复。
    """
    import time

    from codeparser.base import ParseResult
    from codeparser.registry import build_parsers, detect_lang
    from codeparser.scanner import ScanStats

    merged = ParseResult()
    stats = ScanStats()
    t_end = (time.monotonic() + max_seconds) if max_seconds else None
    stats.deadline_at = t_end or 0.0
    parsers = build_parsers()

    # ★ C++ 项目里 .h 要按 cpp 解析（这是**解析口径**，不属于扫描过滤）
    cpp_project = any(
        str(Path(p).suffix).lower() in {".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx"}
        for p in paths
    )

    read_bytes = 0
    total = min(len(paths), max_files)
    for idx, rel in enumerate(paths[:max_files], start=1):
        if t_end is not None and time.monotonic() > t_end:
            stats.stop_reason = f"超过时间预算，剩余 {total - idx + 1} 个文件未处理"
            break

        lang = detect_lang(rel)
        if lang == "c" and cpp_project and str(Path(rel).suffix).lower() == ".h":
            lang = "cpp"
        parser = parsers.get(lang) if lang else None
        if parser is None:
            stats.skip(f"无解析器:{lang or 'unknown'}")
            continue

        try:
            src = str(read_text(rel) or "")
        except Exception as exc:  # noqa: BLE001
            merged.errors.append(f"读取失败 {rel}：{exc}")
            stats.skip("读取失败")
            continue

        raw = src.encode("utf-8")
        read_bytes += len(raw)
        if read_bytes > max_total_bytes:
            stats.stop_reason = "累计读取超过上限"
            break

        set_timeout = getattr(parser, "set_parse_timeout", None)
        if set_timeout is not None:
            try:
                set_timeout(5.0)
            except Exception:  # noqa: BLE001
                pass
        try:
            one = parser.parse(raw, rel)
        except ValueError:
            stats.skip("单文件解析超时")
            continue
        if getattr(parser, "last_timed_out", False):
            stats.skip("单文件解析超时")
            continue
        merged.nodes.extend(one.nodes)
        merged.edges.extend(one.edges)
        merged.fields.extend(getattr(one, "fields", []) or [])
        if len(merged.errors) < 200:
            merged.errors.extend(one.errors)

    stats.files_parsed = total
    stats.files_seen = len(paths)
    return _finalize(merged, stats)


def _finalize(result, scan) -> dict:
    # ★★ 类外定义归位（C++: `void C::f(){}` 挂回 C 下）—— 两版共用同一份规则 ⚠
    #   必须在这里做：类在 .h、方法在 .cc ⇒ 只有整项目解析完才查得到那个类
    _deadline = getattr(scan, "deadline_at", 0.0) or None
    scope_stats = reparent_contains(result, deadline=_deadline)
    # ★★ 导入/包含按**文件级**解析（两版共用 `codeparser/imports.py`）⚠
    #   · 只在"项目里存在且唯一"时连；外部依赖连不上 = 正确
    #   · 同一对文件只留一条边（import 五次不该画五条线）
    import_stats = resolve_imports(result, deadline=_deadline)

    records: list[tuple[dict, str]] = []
    canons: list[str] = []
    for pn in result.nodes:
        canon = identity.canonical(pn.kind, pn.rel_path, pn.name, pn.line, pn.line_end)
        canons.append(canon)
        records.append(
            (
                {
                    "kind": str(pn.kind) if not isinstance(pn.kind, int) else str(pn.kind),
                    "name": pn.name or "",
                    "qname": getattr(pn, "qname", "") or "",
                    "rel_path": pn.rel_path or "",
                    "line": int(pn.line or 0),
                    "line_end": int(pn.line_end if pn.line_end is not None else -1),
                    # ★ 签名（`static int f(int a)`）—— 读源码用，⛔ 不进 canonical
                    "signature": getattr(pn, "signature", "") or "",
                    # ★ 只用于"同语言才连"的判定（⛔ 不进 node 表）
                    "lang": getattr(pn, "lang", "") or "",
                },
                pn.uid,
            )
        )

    vids = identity.assign_vids(canons)
    for (rec, _uid), canon in zip(records, canons):
        rec["vid"] = vids[canon]

    idx = _index(records)
    stats = {
        "nodes": len(records),
        "edges": 0,
        "ambiguousCall": 0,
        "unresolvedType": 0,
        "ambiguousType": 0,
        "unresolvedCall": 0,
        "unresolvedInclude": 0,
        "unresolvedUid": 0,
        "parseErrors": len(result.errors),
        # ★ 截断（时间/文件数/累计字节）≠ 解析失败：
        #   图可能不完整，但用户照样能写笔记 ⇒ 单独报，⛔ 不要混进 parseErrors
        "truncated": getattr(scan, "stop_reason", "") or "",
        "scanFiles": getattr(scan, "parsed", 0) if hasattr(scan, "parsed") else 0,
    }

    edges: list[dict] = []
    seen: set[tuple[int, int, str]] = set()
    uid_to_qname = {u: rec.get("qname") or rec["name"] for rec, u in records}
    lang_of = {rec["vid"]: rec.get("lang") or "" for rec, _u in records}
    lang_of_uid = {u: rec.get("lang") or "" for rec, u in records}

    for pe in result.edges:
        src = _resolve(pe.from_uid, idx, stats)
        dst = _resolve(
            pe.to_uid,
            idx,
            stats,
            uid_to_qname.get(pe.from_uid, ""),
            lang_of_uid.get(pe.from_uid, ""),
            lang_of,
        )
        if src is None or dst is None or src == dst:
            continue
        key = (src, dst, str(pe.type))
        if key in seen:
            continue
        seen.add(key)
        edges.append(
            {
                "src_vid": src,
                "dst_vid": dst,
                "kind": str(pe.type),
                # ★ 调用点行号（读源码时"这一行调了它"）
                "line": int(getattr(pe, "line", 0) or 0),
            }
        )

    # ---------------------------------------------------------------- 路径节点
    # ★★ 目录树也是结构（所有者那份 `process_path_struct.py` 的做法）⚠
    #   用途：在图上能顺着文件夹走，而不是一屏散落的函数
    #   · 每个中间目录一个 `dir` 节点，父子之间一条 `contains` 边
    #   · vid 仍走 canonical（kind=dir，name=相对目录，无文件无行号）⇒ 确定性
    dir_nodes: dict[str, dict] = {}
    tree_edges: list[dict] = []

    def _ensure_dir(rel_dir: str) -> int | None:
        """建（或取）一个目录节点，返回 vid；rel_dir 为空表示根，返回 None"""
        if not rel_dir:
            return None
        if rel_dir in dir_nodes:
            return dir_nodes[rel_dir]["vid"]
        canon = identity.canonical("dir", "", rel_dir, 0, -1)
        vid = identity.hash53(canon)
        dir_nodes[rel_dir] = {
            "kind": "dir",
            "name": os.path.basename(rel_dir),
            # ★ dir 没有「限定名」：名字就是目录名，完整路径在 rel_path
            #   （所有者 2026-11-18：「没有限定名，比如dir节点等，就为空」）
            "qname": "",
            # ★ 相对路径：所有节点都有，不再叫 file（那个名字有迷惑性）
            "rel_path": rel_dir,
            "line": 0,
            "line_end": -1,
            "vid": vid,
        }
        parent = rel_dir.rsplit("/", 1)[0] if "/" in rel_dir else ""
        pv = _ensure_dir(parent)
        if pv is not None:
            tree_edges.append({"src_vid": pv, "dst_vid": vid, "kind": "contains", "line": 0})
        return vid

    file_vid: dict[str, int] = {}
    for rec, _uid in records:
        if rec["kind"] == "file" and rec["rel_path"]:
            file_vid.setdefault(rec["rel_path"], rec["vid"])

    for path in sorted(file_vid):
        parent = path.rsplit("/", 1)[0] if "/" in path else ""
        pv = _ensure_dir(parent)
        if pv is not None:
            tree_edges.append(
                {"src_vid": pv, "dst_vid": file_vid[path], "kind": "contains", "line": 0}
            )

    for e in tree_edges:
        key = (e["src_vid"], e["dst_vid"], e["kind"])
        if key in seen:
            continue
        seen.add(key)
        edges.append(e)

    # ---------------------------------------------------------------- 字段
    # ★ 字段只进「节点详情」，⛔ 不建节点、不建边（图要保持能看）
    uid_to_vid = {u: rec["vid"] for rec, u in records}
    fields_out = []
    for f in getattr(result, "fields", []) or []:
        vid = uid_to_vid.get(f.owner_uid)
        if vid is None:
            continue
        fields_out.append(
            {
                "owner_vid": int(vid),
                "name": f.name,
                "type_text": f.type_text,
                "line": int(f.line or 0),
            }
        )
    stats["fields"] = len(fields_out)
    # ★ 作用域归位的三个数（挪了多少 / 多候选没动 / 查不到类）
    stats["importsResolved"] = import_stats["resolved"]
    stats["importsExternal"] = import_stats["external"]
    stats["importsMerged"] = import_stats["merged"]
    stats["scopeMoved"] = scope_stats["moved"]
    stats["scopeAmbiguous"] = scope_stats["ambiguous"]
    stats["scopeUnresolved"] = scope_stats["unresolved"]

    stats["dirNodes"] = len(dir_nodes)
    stats["treeEdges"] = len(tree_edges)
    stats["edges"] = len(edges)
    return {
        "nodes": [r for r, _u in records] + list(dir_nodes.values()),
        "edges": edges,
        "fields": fields_out,
        "stats": stats,
    }
