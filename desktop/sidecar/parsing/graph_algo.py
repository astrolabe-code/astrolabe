#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ **图算法（纯函数）** —— 不碰数据库、不做 IO

所有者（2026-12-02）：「推荐算法单独一个进程」，理由：

· Louvain 是**纯 Python 实现**（不引 igraph，绿色版不背几十 MB）；
· 几千节点 × 20 轮迭代能跑到秒级，留在 core 里界面就卡住了；
· 它是纯函数：`{nodes, edges}` 进 → `{items}` 出，崩了重启即可。

所以这些函数只接受**内存里的图**，⛔ 不 import graphdb / sqlite。
数据由 `core` 从 `graphdb.graph_snapshot()` 取好、经 IPC 传进来。

⚠ 输入格式（和 `graph_snapshot` 约定）：
```json
{ "nodes": [{"vid": 1, "rel_path": "a.py", "name": "foo"}, ...],
  "edges": [[1, 2], [2, 3], ...] }
```
"""

from __future__ import annotations

from collections import Counter


def louvain(adj: dict[int, set[int]], max_iter: int = 20) -> dict[int, int]:
    """Louvain 的**移动阶段**：返回 `{节点: 社区 id}`。

    ⚠ 原实现从 `graphdb._louvain` 原样搬来（行为不变），
      只是现在跑在独立进程里，不再占用 core 的时间片。

    步骤：
    1. 每个节点先当独立社区；
    2. 反复把节点挪到「让模块度增益最大」的邻居社区；
    3. 没有节点愿意挪就停（或到 max_iter）。
    """
    if not adj:
        return {}

    # 无向图的度（自环算两次的近似：这里原样沿用旧实现）
    deg = {n: len(adj[n]) for n in adj}
    m2 = sum(deg.values()) or 1  # 2m
    community = {n: n for n in adj}

    # 每个社区的「总度」
    total = dict(deg)

    for _ in range(max(1, int(max_iter))):
        moved = False
        for node in sorted(adj):
            cur = community[node]
            neighbors = adj[node]
            if not neighbors:
                continue
            # 邻居社区的度
            link: dict[int, int] = {}
            for nb in neighbors:
                c = community[nb]
                link[c] = link.get(c, 0) + 1

            k_i = deg[node]
            # 先把自己从原社区摘出来
            total[cur] -= k_i
            best_c = cur
            best_gain = (link.get(cur, 0) / m2) - (total[cur] * k_i) / (m2 * m2)

            for c, links in link.items():
                gain = (links / m2) - (total[c] * k_i) / (m2 * m2)
                if gain > best_gain + 1e-12:
                    best_gain, best_c = gain, c

            total[best_c] += k_i
            if best_c != cur:
                community[node] = best_c
                moved = True
        if not moved:
            break

    return community


def _key_of(rel_path: str) -> str:
    """文件名/目录 → 分组关键词（取第一段，或去掉扩展名）"""
    parts = str(rel_path).replace("\\", "/").split("/")
    return parts[0] if len(parts) > 1 else parts[0].rsplit(".", 1)[0]


def communities(
    nodes: list[dict],
    edges: list[list[int]],
    *,
    min_size: int = 2,
    max_items: int = 8,
    max_nodes: int = 300,
    max_iter: int = 20,
) -> dict:
    """把节点聚成「一伙的」（Louvain 移动阶段），并算出凝聚力。

    返回 `{"items": [{id, label, keywords, size, cohesion, nodes}], "total"}`；
    `cohesion` = 社区内部的**无向密度**（内部边数 / 可能边数），0~1。

    ⚠ 只按 `vid` 排序遍历 ⇒ 同一份图每次算出同样的分组（不抖）。
    """
    adj: dict[int, set[int]] = {}
    for pair in edges or []:
        a, b = int(pair[0]), int(pair[1])
        if a == b:
            continue
        adj.setdefault(a, set()).add(b)
        adj.setdefault(b, set()).add(a)
    if not adj:
        return {"items": [], "total": 0}

    meta = {
        int(n.get("vid") or 0): (str(n.get("rel_path") or ""), str(n.get("name") or ""))
        for n in nodes or []
    }

    order = sorted(adj)
    deg = {n: len(adj[n]) for n in order}
    comm = louvain(adj, max_iter)

    groups: dict[int, list[int]] = {}
    for n in order:
        groups.setdefault(comm[n], []).append(n)

    items: list[dict] = []
    for members in groups.values():
        size = len(members)
        if size < min_size:
            continue
        ms = set(members)
        inner = sum(len(adj[v] & ms) for v in members) // 2
        possible = size * (size - 1) / 2 or 1
        words = Counter(_key_of(meta.get(v, ("", ""))[0]) for v in members)
        top = [w for w, _ in words.most_common(3) if w]
        label = top[0] if top else meta.get(max(members, key=lambda v: deg[v]), ("", ""))[1]
        items.append(
            {
                "id": f"comm:{min(members)}",
                "label": label or "未命名",
                "keywords": top,
                "size": size,
                "cohesion": round(inner / possible, 4),
                "nodes": members[:max_nodes],
            }
        )

    items.sort(key=lambda x: -x["size"])
    return {"items": items[:max_items], "total": len(items)}
