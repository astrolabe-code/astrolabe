#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AI 内核的运行时上下文（由 main 启动时注入，⛔ 内核不自己推导）。

抽内核时发现的隐藏依赖：events.py 原本直接读 main.py 的 ROOT / CONN
两个模块级全局。若让内核反向 import main 会成环，因此把这两个值
放进一个独立的、无依赖的小模块，由 main 在启动时设置一次。

用法（main.py 启动时）：
    from ai_core import context
    context.bind(ROOT, CONN)
"""

import threading
from typing import Any

# ---------------------------------------------------------------- 数据模块
# ★★ 为什么需要这层：拆完 db 进程后，**core 手里没有真连接**了
#   （ipc 模式下 `conn()` 只是个哨兵字符串）。
#   `tools.py` 原本直接 `import store` / `graphdb` —— 那会绕过代理、
#   在 core 里重新打开数据库，等于把刚拆掉的耦合接回去。
#   ⇒ 由 main 注入 `db_client` 的代理对象，tools 一律通过这里访问。
_db: dict[str, Any] = {}
#: ★ 连接哨兵是线程局部的（多项目/多请求互不干扰）
_ctx = threading.local()


def bind_conn(conn: Any) -> None:
    """给当前线程绑定一个项目库连接哨兵（db_client.sconnect 返回值）。"""
    _ctx.conn = conn


def conn() -> Any:
    """当前线程的连接哨兵。"""
    c = getattr(_ctx, "conn", None)
    if c is None:
        raise RuntimeError("ai_core.context: 当前线程还没绑定项目库连接")
    return c


def bind_db(**mods: Any) -> None:
    """注入数据访问模块（`store=store, graphdb=graphdb, board=board, …`）"""
    _db.update(mods)


def db(name: str) -> Any:
    """取注入的数据模块（未注入时给出明确错误，⛔ 不要静默返回 None）"""
    mod = _db.get(name)
    if mod is None:
        raise RuntimeError(f"ai_core.context: 还没注入数据模块 {name!r}")
    return mod
