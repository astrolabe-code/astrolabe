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

import importlib
import os
import sqlite3
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import worker_host  # noqa: E402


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


def op_call(args: dict) -> dict:
    """按 `模块.函数` 分派一次数据调用。"""
    target = str(args.get("target") or "").strip()
    if "." not in target:
        raise ValueError(f"target 必须是「模块.函数」：{target!r}")
    mod_name, fn_name = target.split(".", 1)
    if fn_name.startswith("_"):
        raise ValueError(f"不允许调用私有函数：{target}")

    mod = importlib.import_module(mod_name)
    fn = getattr(mod, fn_name, None)
    if not callable(fn):
        raise AttributeError(f"{mod_name} 没有函数 {fn_name}")

    a = args.get("args") or []
    kw = args.get("kwargs") or {}
    if not isinstance(a, list) or not isinstance(kw, dict):
        raise ValueError("args 必须是数组、kwargs 必须是对象")
    return {"value": _jsonable(fn(*a, **kw))}


HANDLERS = {"call": op_call}


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    worker_host.serve(HANDLERS)


if __name__ == "__main__":
    main()
