#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ **源码解析 worker 进程**（纯计算，不碰数据库、不写文件）

由 core 通过 `worker_host.Worker("parser")` 启动。

## 为什么单独一个进程

1. **tree-sitter 是 C 扩展**：解析几万行时内存和崩溃风险都在它身上，
   ⛔ 不能和数据库同进程（会把库一起带崩）。
2. **CPU 密集、耗时长**（大项目几十秒）：留在 core 里会把保存等快请求堵死。
3. **它是纯函数**：`源码目录 → {nodes, edges}`，不写库、不改状态
   ⇒ 崩了重启即可，`core` 拿到结果再调 `graphdb.sync_code` 写图。

## 操作表

| op | 入参 | 出参 |
|---|---|---|
| `parse` | root / max_seconds | `{nodes, edges, stats}` |

⚠ 一份图可能有几万个节点，JSON 会比较大（几十 MB 级别）。
  这是「把 CPU 密集任务隔离出去」的必要代价；`paths` 等大字段已由
  parser_bridge 控制，不会无限膨胀。
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import worker_host  # noqa: E402


def op_parse(args: dict) -> dict:
    """跑一次完整解析。

    ⚠ 延迟 import：缺 tree-sitter 时给**中文**的明确错误，
      而不是让 worker 起不来（那样 core 只会看到「进程已退出」）。
    """
    try:
        import parser_bridge
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"解析器不可用：{type(exc).__name__}: {exc}") from exc

    root = str(args.get("root") or "").strip()
    if not root:
        raise ValueError("缺少源码目录")
    if not os.path.isdir(root):
        raise ValueError(f"源码目录不存在：{root}")

    max_seconds = args.get("max_seconds")
    if max_seconds:
        return parser_bridge.parse_project(root, max_seconds=float(max_seconds))
    return parser_bridge.parse_project(root)


HANDLERS = {"parse": op_parse}


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    worker_host.serve(HANDLERS)


if __name__ == "__main__":
    main()
