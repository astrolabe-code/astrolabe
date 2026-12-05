#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★★ **db worker 进程**（唯一持有数据库的进程）

由 core 通过 `worker_host.Worker("db")` 启动。

## 职责

✅ 全部持久化：SQLite（`index.db`）、LadybugDB（`graph.lbug`）、
   项目数据文件（`notes/` `imitations/` `boards/` `qa/`）
❌ 不做：LLM 调用、源码解析、图算法 —— 那些各有各的进程

## 为什么只有它能碰数据库

嵌入式数据库（SQLite / LadybugDB）是**单写者**的：多个进程同时打开会锁冲突，
崩溃时还可能留下半截状态。所以数据库只能有一个"主人"，
其他进程一律通过 IPC 请求它。

## 协议

core → `{"id": 1, "op": "call", "args": {"target": "store.find_note", "args": [...], "kwargs": {...}}}`
worker → `{"id": 1, "ok": true, "data": {...}}`

用**一个通用 `call` op**（而不是给 100 多个函数各注册一个）：
模块名 + 函数名本来就是天然的标识，注册表只会是它的重复抄写。
"""

from __future__ import annotations

import atexit
from collections import OrderedDict
import os
import sqlite3
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from workers import worker_host  # noqa: E402

# ★★ 显式注册表（标准 RPC 做法，对齐 gRPC / Flask / xmlrpc.server）
#   protocol 里的 "store" 等字符串**不变**（db_client 208 个方法不用动），
#   只在这里做「字符串 → 模块」的一次显式映射。
#   ✅ PyInstaller 静态分析看得见 ⇒ 不会再漏 hiddenimports（踩过 gstore/board 的坑）
#   ✅ 划分子目录时只改这里的 import，协议字符串不变
from notes import board  # noqa: E402
from parsing import graphdb  # noqa: E402
from data import gstore  # noqa: E402
from notes import imitation  # noqa: E402
from parsing import indexer  # noqa: E402
from notes import links  # noqa: E402
from notes import notefile  # noqa: E402
from notes import qa  # noqa: E402
from data import snapshot  # noqa: E402
from notes import source  # noqa: E402
from data import store  # noqa: E402

MODULES = {
    "board": board,
    "graphdb": graphdb,
    "gstore": gstore,
    "imitation": imitation,
    "indexer": indexer,
    "links": links,
    "notefile": notefile,
    "qa": qa,
    "snapshot": snapshot,
    "source": source,
    "store": store,
}


def _jsonable(value):
    """把返回值转成能过 JSON 的形状。

    ★ `sqlite3.Row` 不能序列化 —— 但它支持 `dict()`，
      转成 dict 后调用方的 `row["id"]` 照样能用。
    ★ tuple / list / dict 要递归处理（图查询常返回嵌套结构）。
    """
    if isinstance(value, sqlite3.Row):
        return {k: _jsonable(value[k]) for k in value.keys()}
    if isinstance(value, dict):
        return {str(k): _jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    # ★★ 其他类型**明确报错**：IPC 边界上传不过去就是传不过去，
    #   ⛔ 不要 str() 蒙混 —— 那会让调用方拿到看着正常、实际没用的东西。
    raise TypeError(f"db_worker: 无法通过 IPC 传递 {type(value).__name__}")


#: 连接哨兵前缀（core 侧没有真连接，传 "$db:conn:<data_dir>"）
CONN_SENTINEL = "$db:conn:"
#: ★ 有界连接池：最多同时打开 8 个项目的库（所有者 2026-12-04）
#:   超过就淘汰最久未用的连接 —— ⛔ 不能无限申请，否则句柄/内存爆炸。
_MAX_CONNS = 8
_CONNS: "OrderedDict[str, sqlite3.Connection]" = OrderedDict()
#: ★ db worker 开 workers=2：普通 DB 操作串行，scan_cancel 例外不拿锁
_DB_LOCK = threading.RLock()


def _conn_close(data_dir: str) -> None:
    c = _CONNS.pop(data_dir, None)
    if c is not None:
        try:
            c.close()
        except Exception:  # noqa: BLE001
            pass


def _conn_get(data_dir: str):
    """按 data_dir 取连接；MRU 置尾。调用方保证 data_dir 有效。"""
    c = _CONNS.get(data_dir)
    if c is None:
        raise RuntimeError(
            f"db_worker: 项目库还没连接：{data_dir}（core 没调 store.connect）"
        )
    _CONNS.move_to_end(data_dir)
    return c


def _conn_put(data_dir: str, conn) -> str:
    """登记一个连接；超过 _MAX_CONNS ⇒ 淘汰最久未用的。返回哨兵。"""
    if data_dir in _CONNS:
        _conn_close(data_dir)
    _CONNS[data_dir] = conn
    _CONNS.move_to_end(data_dir)
    while len(_CONNS) > _MAX_CONNS:
        oldest, _c = _CONNS.popitem(last=False)
        try:
            _c.close()
        except Exception:  # noqa: BLE001
            pass
    return CONN_SENTINEL + data_dir


def _decode(value):
    """把哨兵换成**本进程的真实连接**。哨兵带 data_dir ⇒ 多项目互不干扰。"""
    if isinstance(value, str) and value.startswith(CONN_SENTINEL):
        return _conn_get(value[len(CONN_SENTINEL):])
    if isinstance(value, list):
        return [_decode(v) for v in value]
    if isinstance(value, dict):
        return {k: _decode(v) for k, v in value.items()}
    return value


def _shutdown_conns() -> None:
    """worker 退出时关掉全部连接（⛔ 不留孤儿句柄）。"""
    for key in list(_CONNS):
        _conn_close(key)


atexit.register(_shutdown_conns)


def op_call(args: dict) -> dict:
    """按 `模块.函数` 分派一次数据调用。"""
    with _DB_LOCK:
        target = str(args.get("target") or "").strip()
        if "." not in target:
            raise ValueError(f"target 必须是「模块.函数」：{target!r}")
        mod_name, fn_name = target.split(".", 1)
        if fn_name.startswith("_"):
            raise ValueError(f"不允许调用私有函数：{target}")

        mod = MODULES.get(mod_name)
        if mod is None:
            raise ValueError(f"未知数据模块：{mod_name}")
        fn = getattr(mod, fn_name, None)
        if not callable(fn):
            raise AttributeError(f"{mod_name} 没有函数 {fn_name}")

        a = _decode(args.get("args") or [])
        kw = _decode(args.get("kwargs") or {})
        if not isinstance(a, list) or not isinstance(kw, dict):
            raise ValueError("args 必须是数组、kwargs 必须是对象")

        # ★★ 连接生命周期由**本进程**负责：
        #   connect 返回哨兵（⛔ 不把真连接传出去），disconnect 真正关闭。
        if target == "store.connect":
            data_dir = str(a[0] if a else kw.get("data_dir") or "")
            if not data_dir:
                raise ValueError("store.connect 需要 data_dir")
            return {"value": _conn_put(data_dir, mod.connect(*a, **kw))}

        if target == "store.disconnect":
            data_dir = str(a[0] if a else kw.get("data_dir") or "")
            if data_dir:
                _conn_close(data_dir)
            return {"value": True}

        return {"value": _jsonable(fn(*a, **kw))}


def op_fs_preview(args: dict) -> dict:
    """选目录后的「看一眼能解析多少」—— 在 IO worker 内遍历目录。

    ⛔ core 不直接扫磁盘；它只把 root 发给这里。
    """
    from parsing import filefilter

    root = str((args or {}).get("path") or "").strip()
    if not root or not os.path.isdir(root):
        raise ValueError("目录不存在或不可读")
    limit = int((args or {}).get("limit") or 200000)

    t0 = time.time()
    counts: dict[str, int] = {}
    other: dict[str, int] = {}
    total = 0
    other_total = 0
    for rel, _size in filefilter.iter_code_files(root):
        ext = os.path.splitext(rel)[1].lower()
        if ext in filefilter.PARSABLE_EXTS:
            counts[ext] = counts.get(ext, 0) + 1
            total += 1
        else:
            other[ext] = other.get(ext, 0) + 1
            other_total += 1
        if total + other_total >= limit:
            break
    return {
        "root": root,
        "files": total,
        "byExt": [{"ext": k, "n": v} for k, v in sorted(counts.items(), key=lambda x: -x[1])],
        "otherFiles": other_total,
        "otherByExt": [{"ext": k, "n": v} for k, v in sorted(other.items(), key=lambda x: -x[1])][:6],
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def op_stream_call(args: dict, emit) -> None:
    """db worker 的流式调用入口（目前只允许 snapshot.scan_start）。"""
    target = str((args or {}).get("target") or "").strip()
    if target != "snapshot.scan_start":
        raise ValueError(f"不支持的流式目标：{target}")
    a = _decode((args or {}).get("args") or [])
    if len(a) < 3:
        raise ValueError("snapshot.scan_start 需要 data_dir, root, options")
    data_dir, root, options = a[0], a[1], a[2]
    # ★ 持 DB 总锁：扫描期间普通 DB 请求排队；scan_cancel 不拿锁
    with _DB_LOCK:
        snapshot.scan_start(str(data_dir), str(root), options, emit)


def op_scan_cancel(args: dict) -> dict:
    """★ 不拿 DB 锁 —— 扫描占着锁时也要能取消。"""
    return snapshot.scan_cancel(str((args or {}).get("scan_id") or ""))


op_stream_call.streaming = True


HANDLERS = {
    "call": op_call,
    "fs_preview": op_fs_preview,
    "stream_call": op_stream_call,
    "scan_cancel": op_scan_cancel,
}


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    worker_host.serve(HANDLERS, workers=2)


if __name__ == "__main__":
    main()
