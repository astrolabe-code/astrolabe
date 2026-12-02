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

import importlib
import os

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
        return getattr(_local(self._name), fn)

    def __repr__(self) -> str:  # 便于日志里认出来
        return f"<db_client {self._name} mode={MODE}>"


def _ipc_callable(module: str, fn: str):
    """（第 3 步实现）把一次调用转发给 db_worker。"""

    def call(*args, **kwargs):  # pragma: no cover —— 第 3 步才启用
        raise NotImplementedError(
            "db_client: ipc 模式还没接通（第 3 步）；"
            "请用 ASTROLABE_DB_MODE=local 或等待后续提交"
        )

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
