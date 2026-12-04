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

import inspect
import os
import sqlite3
import sys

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


#: 连接哨兵（core 侧没有真连接，只能传这个字符串）
CONN_SENTINEL = "$db:conn"

#: 本进程持有的 SQLite 连接（**只有这一个**：串行处理请求，不需要锁）
_CONN = None


def _decode(value):
    """把 core 传来的哨兵换成**本进程的真实连接**。

    ★ core 在 ipc 模式下拿到的 `CONN` 就是这个字符串 ——
      它不能序列化一个 `sqlite3.Connection`，也没必要：
      数据库的主人本来就是本进程。
    """
    global _CONN
    if value == CONN_SENTINEL:
        if _CONN is None:
            raise RuntimeError("db_worker: 还没连接数据库（core 没调 connect）")
        return _CONN
    if isinstance(value, list):
        return [_decode(v) for v in value]
    if isinstance(value, dict):
        return {k: _decode(v) for k, v in value.items()}
    return value


def op_call(args: dict) -> dict:
    """按 `模块.函数` 分派一次数据调用。"""
    global _CONN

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
        if _CONN is not None:
            try:
                _CONN.close()
            except Exception:  # noqa: BLE001
                pass
        _CONN = mod.connect(*a, **kw)
        return {"value": CONN_SENTINEL}

    if target == "store.disconnect":
        if _CONN is not None:
            try:
                _CONN.close()
            except Exception:  # noqa: BLE001
                pass
            _CONN = None
        return {"value": True}

    # ★★ 只拦**真的需要连接**的函数。
    #   `store.peek_root(data_dir)` 是自己开只读连接的探测函数 ——
    #   解析前判断「这个 .astrolabe 是不是我们的」时还没 connect，
    #   一刀切地要求 _CONN 会把它挡住（点解析就报「还没连接数据库」）。
    #   按签名判断最准：形参里有 conn 才需要。
    try:
        sig = inspect.signature(fn)
        needs_conn = any(
            p.name == "conn" and p.default is inspect.Parameter.empty
            for p in sig.parameters.values()
        )
    except (TypeError, ValueError):  # 内建函数拿不到签名 ⇒ 保守放行
        needs_conn = False
    if needs_conn and _CONN is None:
        raise RuntimeError(f"db_worker: 还没连接数据库就调用 {target}")

    return {"value": _jsonable(fn(*a, **kw))}


HANDLERS = {"call": op_call}


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    worker_host.serve(HANDLERS)


if __name__ == "__main__":
    main()
