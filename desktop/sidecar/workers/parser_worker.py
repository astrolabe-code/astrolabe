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
import threading

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from workers import worker_host  # noqa: E402


def op_parse(args: dict) -> dict:
    """跑一次完整解析。

    ⚠ 延迟 import：缺 tree-sitter 时给**中文**的明确错误，
      而不是让 worker 起不来（那样 core 只会看到「进程已退出」）。
    """
    try:
        from parsing import parser_bridge
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"解析器不可用：{type(exc).__name__}: {exc}") from exc

    # ★★ GitHub 模式：parser 不读磁盘源码，向 db worker 要数据
    #   ① list_paths(data_dir)    —— 列目录（过滤已在冻结时做完）
    #   ② read_text(data_dir,rel) —— 逐个取文件
    data_dir = str(args.get("data_dir") or "").strip()
    if not data_dir:
        raise ValueError("缺少数据目录（snapshot.db 所在位置）")

    from data import db_client

    paths = db_client.snapshot.list_paths(data_dir)
    if not paths:
        raise ValueError("源码快照里没有可解析的文件")

    def read_one(rel: str) -> str:
        return str(db_client.snapshot.read_text(data_dir, rel) or "")

    max_seconds = args.get("max_seconds")
    if max_seconds:
        return parser_bridge.parse_sources(paths, read_one, max_seconds=float(max_seconds))
    return parser_bridge.parse_sources(paths, read_one)


# ★★ 源码扫描的取消表（scan_id → Event；所有者：用户主动中断代替超时）
_scans: dict[str, threading.Event] = {}
_scans_lock = threading.Lock()


def op_scan(args: dict, emit) -> None:
    """流式扫描源码目录，每 ~20MB 发一批给 core（core 再转给 db worker 写库）。

    ⚠ 这是**建项目时唯一需要读磁盘**的地方，从 core 移到这里 ——
      core 从此零磁盘访问，只做调度。
    """
    from parsing import scan_snapshot

    root = str(args.get("root") or "").strip()
    scan_id = str(args.get("scan_id") or "")
    if not root or not os.path.isdir(root):
        raise ValueError(f"源码目录不存在：{root}")

    ev = threading.Event()
    with _scans_lock:
        _scans[scan_id] = ev
    try:
        for batch, batch_stats in scan_snapshot.scan_source_dir(root, cancel=ev):
            if ev.is_set():
                break
            # ★ 二进制的 blob 是 bytes —— msgpack 原生支持，不用 base64！
            emit({"batch": batch, "stats": dict(batch_stats)})
    finally:
        with _scans_lock:
            _scans.pop(scan_id, None)
        if ev.is_set():
            emit({"cancelled": True})


def op_scan_cancel(args: dict) -> dict:
    scan_id = str(args.get("scan_id") or "")
    with _scans_lock:
        ev = _scans.get(scan_id)
    if ev is None:
        return {"found": False}
    ev.set()
    return {"found": True}


op_scan.streaming = True      # ★ 告诉 serve：这是流式 handler

HANDLERS = {
    "parse": op_parse,
    "scan": op_scan,
    "scan_cancel": op_scan_cancel,
}


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    worker_host.serve(HANDLERS, workers=2)


if __name__ == "__main__":
    main()
