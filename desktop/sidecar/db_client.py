#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★★ **数据访问代理**（拆 db 进程的第 2 步）

## 为什么要有这一层

所有者（2026-12-02）：「提供接口，进程之间的联系要越少越好，
这样才不会一个进程拖累另一个进程。」

core 里 157 处数据调用要能搬到一个独立进程后面，但又**不该改这 157 处**。
做法：代理模块暴露和 `store` / `graphdb` / `notefile` … **同名**的对象，
core 只把 `import store` 换成 `from db_client import store`。

```
main.py  ──>  db_client.store.find_note(...)
                    │
        ┌───────────┴───────────┐
     local 模式              ipc 模式
   （直调本模块）        （转发给 db_worker）
```

## 两种模式

| 模式 | 环境变量 | 用途 |
|---|---|---|
| `local`（默认） | `ASTROLABE_DB_MODE=local` | 第 2 步：**行为与直接 import 完全一致**，用来验证代理层没接错 |
| `ipc` | `ASTROLABE_DB_MODE=ipc` | 第 3 步：真正走 db_worker 进程 |

先把 local 跑通，再切 ipc —— 这样出问题能立刻分清是「接口层」还是「传输层」。

## 硬规则

1. **代理只转发，不加逻辑**：任何加工都会让 local 和 ipc 行为分叉。
2. **只代理数据模块**（碰 SQLite / LadybugDB / 数据文件的）：
   `store` `graphdb` `notefile` `imitation` `board` `links` `indexer` `source`。
3. ⛔ `library` / `projectstore` / `autotitle` / `filefilter` 等**纯路径与本地清单**
   不算数据访问，继续在 core 里直接 import。
"""

from __future__ import annotations

import functools
import importlib
import os
import sqlite3
from typing import Callable

#: 被代理的模块（都是「碰数据库或项目数据目录」的）
DATA_MODULES = (
    "store",
    "graphdb",
    "notefile",
    "imitation",
    "board",
    "links",
    "indexer",
    "source",
)

#: `local` = 直调本模块；`ipc` = 转发给 db_worker
MODE = os.environ.get("ASTROLABE_DB_MODE", "local").strip().lower() or "local"

_cache: dict[str, object] = {}


def _local(name: str):
    """取本地模块（带缓存，避免重复 import 开销）"""
    mod = _cache.get(name)
    if mod is None:
        mod = importlib.import_module(name)
        _cache[name] = mod
    return mod


def _normalize(value):
    """★ 把返回值统一成 **dict / list / 标量**（所有者 2026-12-02：
    「就做成字典就行，我以前就想改，不过当时各种返回形式散落在各处，
    太麻烦，这次正好统一」）。

    | 原始类型 | 变成 |
    |---|---|
    | `sqlite3.Row` | `dict`（`row["id"]` 照样可用）|
    | `tuple` | `list`（IPC 友好；下标访问不变）|
    | `set` | `list`（JSON 不支持 set）|
    | dict / list | 递归处理 |
    | 标量 | 原样 |

    ⚠ **local 模式也要走这里** —— 否则 local 返回 Row、ipc 返回 dict，
      调用方在两种模式下行为不同，等于埋雷。
    """
    if isinstance(value, sqlite3.Row):
        return {k: _normalize(value[k]) for k in value.keys()}
    if isinstance(value, dict):
        return {str(k): _normalize(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_normalize(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return [_normalize(v) for v in value]
    # ★★ 其他对象（sqlite3.Connection / datetime…）**原样返回**。
    #   ⛔ 千万不要 `return str(value)`：那会把连接变成字符串，
    #      调用方拿到一个看起来正常、实际完全不能用的对象（静默坏掉）。
    return value


class _Proxy:
    """某个数据模块的代理对象。

    · `local` 模式：`getattr` 直接返回本地模块的同名属性（函数 / 常量都一样）
    · `ipc` 模式：返回一个转发函数，把调用送给 db_worker

    ⚠ 下划线开头的名字不代理（`__name__`、`_SCHEMA` 之类只在进程内用）
    """

    __slots__ = ("_name",)

    def __init__(self, name: str) -> None:
        self._name = name

    def __getattr__(self, fn: str):
        if fn.startswith("__"):
            raise AttributeError(fn)
        if MODE == "ipc":
            return _ipc_callable(self._name, fn)
        # local：归一化后再返回（保证两种模式的返回值形状一致）
        fn_obj = getattr(_local(self._name), fn)
        if not callable(fn_obj):
            return fn_obj          # 常量（SCHEMA 之类）原样透传
        return _wrap_local(fn_obj)

    def __repr__(self) -> str:  # 便于日志里认出来
        return f"<db_client {self._name} mode={MODE}>"


def _wrap_local(f: Callable):
    """给本地函数加一层归一化（⛔ 不缓存闭包以外的状态）"""

    @functools.wraps(f)
    def call(*args, **kwargs):
        return _normalize(f(*args, **kwargs))

    return call


#: 与 db_worker 约定的连接哨兵（core 侧没有真连接）
CONN = "$db:conn"

_worker = None


def _db_worker():
    """懒启动 db worker（第一次调用时才 spawn，避免启动就多一个进程）"""
    global _worker
    if _worker is None:
        import worker_host

        _worker = worker_host.Worker("db", timeout=180)
    return _worker


def shutdown() -> None:
    """收掉 worker（main 退出时调）"""
    global _worker
    if _worker is not None:
        try:
            _worker.close()
        finally:
            _worker = None


def _encode(value):
    """把参数编成能过 JSON 的形状。

    ★ `sqlite3.Connection`（哨兵）→ 固定字符串，由 db 进程换回真连接。
    ★ Row / tuple 一般不会出现在**参数**里，但为了稳妥也一并处理。
    """
    if isinstance(value, str) and value == CONN:
        return CONN
    if isinstance(value, (list, tuple)):
        return [_encode(v) for v in value]
    if isinstance(value, set):
        return [_encode(v) for v in value]
    if isinstance(value, dict):
        return {str(k): _encode(v) for k, v in value.items()}
    if isinstance(value, sqlite3.Row):
        return {k: _encode(value[k]) for k in value.keys()}
    return value


def _ipc_callable(module: str, fn: str):
    """把一次调用转发给 db_worker。"""

    def call(*args, **kwargs):
        payload = {
            "target": f"{module}.{fn}",
            "args": [_encode(a) for a in args],
            "kwargs": {str(k): _encode(v) for k, v in kwargs.items()},
        }
        res = _db_worker().request("call", payload)
        value = res.get("value")
        # ★ 反向也要归一化：worker 回来的是 JSON，但 set/tuple 已经被
        #   db_worker._jsonable 转过，这里补一层兜底不亏
        return _normalize(value)

    call.__name__ = f"{module}.{fn}"
    return call


# ---------------------------------------------------------------- 对外
store = _Proxy("store")
graphdb = _Proxy("graphdb")
notefile = _Proxy("notefile")
imitation = _Proxy("imitation")
board = _Proxy("board")
links = _Proxy("links")
indexer = _Proxy("indexer")
source = _Proxy("source")
