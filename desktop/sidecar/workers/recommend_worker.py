#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ **推荐 / 图算法 worker 进程**（纯计算，不碰数据库）

由 core 通过 `worker_host.Worker("recommend")` 启动。

## 为什么单独一个进程

| 理由 | 说明 |
|---|---|
| **CPU 密集** | Louvain（纯 Python）× 几千节点 × 20 轮 ⇒ 秒级，留在 core 会卡界面 |
| **纯函数** | `{nodes, edges}` 进 → `{items}` 出，无状态、无 IO |
| **数据由 core 提供** | 它不打开 `graph.lbug`（那个库只能 `db` 进程持有） |

⚠ 输入可能几十 KB～几百 KB（几千条边），JSON 传输量比 ai/parser 大，
  但远小于一次 LLM 调用的耗时，可接受。

## 操作表

| op | 入参 | 出参 |
|---|---|---|
| `communities` | nodes / edges / min_size / max_items / max_nodes / max_iter | `{items, total}` |
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from parsing import graph_algo  # noqa: E402
from workers import worker_host  # noqa: E402


def op_communities(args: dict) -> dict:
    nodes = args.get("nodes") or []
    edges = args.get("edges") or []
    if not isinstance(nodes, list) or not isinstance(edges, list):
        raise ValueError("nodes / edges 必须是数组")
    return graph_algo.communities(
        nodes,
        edges,
        min_size=int(args.get("min_size") or 2),
        max_items=int(args.get("max_items") or 8),
        max_nodes=int(args.get("max_nodes") or 300),
        max_iter=int(args.get("max_iter") or 20),
    )


HANDLERS = {"communities": op_communities}


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    worker_host.serve(HANDLERS)


if __name__ == "__main__":
    main()
