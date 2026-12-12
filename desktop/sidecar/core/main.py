#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ Astrolabe 个人版 · Python 边车（stdio 协议）

## 它是什么

```\n壳（Electron）── 换行分隔 JSON ──▶ 本进程\n           ◀──────────────────────\n```\n
**不监听任何端口**。这是"端口被占 / localhost 被安全策略封"这两类问题的根治办法。

## 协议

```json
→ {"id": 1, "method": "GET", "path": "/api/me/", "body": null}
← {"id": 1, "status": 200, "body": {"ok": true, "data": {...}}}
```

⚠ 一行一条，⛔ 不要格式化输出。
⚠ 任何异常都要**转成一行错误响应**，⛔ 不能抛到 stdout 里 —— 壳会解析失败。

## 数据在哪

```\n库根（vault）/            默认 <数据目录>/books/main，可用 ASTROLABE_LIBRARY 覆盖\n├─ .astrolabe/index.db    SQLite 索引（可删可重建）\n├─ flask/0001-xxx.md      笔记文件（真相源）\n└─ redis/…\n```\n
详见 `library.py` / `store.py` / `notefile.py` / `indexer.py` 各自的头部注释。
"""

from __future__ import annotations

import datetime
import json
import atexit
import os
import re
import sys
import time
import threading
import tempfile
import queue
from concurrent.futures import ThreadPoolExecutor
import urllib.parse

from notes import autotitle
from data import library
from data import db_client as db
# ★★ 数据访问全部走代理（拆 db 进程第 2 步）：
#   local 模式 = 直调本模块（行为与直接 import 完全一致）；
#   ipc 模式 = 转发给 db_worker，core 不再持有任何数据库句柄。
from data.db_client import (
    board,
    snapshot,
    gstore as projectstore,   # ★ 项目清单搬到全局库（程序数据目录），接口同名
    graphdb,
    imitation,
    indexer,
    links,
    notefile,
    qa,
    source,
    store,
)
import ai_core.client as ai

from parsing import contextpack
from workers import worker_host
from ai_core.concepts_prompt import build_concepts_messages, clean_concepts
from ai_core.log import _log
from ai_core import context as _ai_context
from ai_core.events import build_ask_context
from ai_core.tools import _make_tool_executor

# ★★ AI 内核（tools.py）的数据访问一律从 context 取 ——
#   注入的是 db_client 的代理，所以 ipc 模式下它会转发给 db worker，
#   ⛔ 不会在 core 里重新打开数据库。
_ai_context.bind_db(
    store=store, graphdb=graphdb, board=board, notefile=notefile,
    source=snapshot    # ★ 源码一律走冻结快照（source 名字保持兼容 AI 工具）
)

VERSION = "0.3.0"

# ★★★ 个人版**没有"库"这一层**（所有者 2026-10-30）：
#   一个源码目录 = 一本书，数据就在 `<源码>/.astrolabe/`。
# ★ 项目数据目录显式传参，⛔ 无全局 ROOT（并发会串）
# ★ 项目数据目录由每个请求显式传参（p["data"]），⛔ 不再用全局变量
# ★★ 连接哨兵是**线程局部**的：每个请求线程用自己的项目库连接，
#   多项目同时打开（未来：跨项目笔记引用）时互不干扰。
_activated_data = ""   # 仅用于 _activate 缓存判断
_ctx = threading.local()


def _conn():
    """当前线程的连接哨兵（由 _activate / _set_conn 设置）。"""
    c = getattr(_ctx, "conn", None)
    if c is None:
        raise RuntimeError("当前线程还没有项目库连接（忘了 _project/_activate？）")
    return c


def _set_conn(data_dir: str):
    """给当前线程绑定一个项目库连接（db worker 按 data_dir 复用池里的）。"""
    c = store.connect(data_dir)
    _ctx.conn = c
    return c

# ★★ 当前连接的库（仅用于 _activate 缓存判断）：
#   db worker 也只有一个 _CONN —— 并发请求必须串行过这段。

#   否则补全 1-3 秒会把保存请求全堵住（页面卡死的根因）。
#   RLock：complete/title handler 内部还要再进一次。
def _data_dir() -> str:
    """全局数据目录（exe 旁的 data/）：只放项目清单和空白结构的数据"""
    return library.data_dir()


def init() -> None:
    """启动：把清单里每个项目的索引跟磁盘对齐一遍（几百篇 = 几十毫秒）"""
    for entry in projectstore.list_all():
        try:
            _activate(entry)
        except Exception:  # noqa: BLE001 —— 某个项目坏了不能挡住启动
            continue
        # ⚠ 三件事各自兜底：索引重建失败不该把图库自愈也带走
        try:
            indexer.rescan(entry["data"], _conn(), entry.get("name") or "")
        except Exception:  # noqa: BLE001
            pass


class GraphSyncError(RuntimeError):
    """图库写入失败：SQLite 已经落库，但图不一致，提示用户重建。"""


def _parse_edge_id(eid) -> tuple[int, int, str, int]:
    """边的标识 = 全部属性 `src-dst-kind-line`（两点之间可有多条边）。"""
    parts = str(eid or "").split("-")
    if len(parts) < 4:
        raise ValueError("边 id 不合法（应为 src-dst-kind-line）")
    src, dst = int(parts[0]), int(parts[1])
    if not src or not dst:
        raise ValueError("边 id 不合法")
    return src, dst, parts[2] or "call", int(parts[3] or 0)


def _fill_note_nodes(notes, data: str) -> list[dict]:
    """笔记行里的节点信息（name / rel_path / line）从图库补。

    ★ 图库打不开时**不影响笔记本身**：只少了节点锚点信息，
      ⛔ 不能让「打开笔记」这种基本操作被图库故障拖垮。
    """
    for n in notes:
        vid = int(n.get("node_vid") or 0)
        if not vid:
            continue
        try:
            code = graphdb.get_code(data, vid)
        except Exception:  # noqa: BLE001
            code = None
        if code:
            n["node_name"] = code.get("name") or ""
            # ⚠ 不能写进 n["rel_path"]：那是**笔记文件**自己的路径
            #   （note 表的列），节点路径另给一个字段名
            n["node_rel_path"] = code.get("rel_path") or ""
            n["line"] = int(code.get("line") or 0)
        else:
            n.setdefault("node_name", "")
            n.setdefault("node_rel_path", "")
            n.setdefault("line", 0)
    return notes


def _orphan_notes(project) -> list[dict]:
    """扫描失锚笔记：`node_vid = 0`，或指向的节点已经不在图库里。

    ★ 只负责「找出来」，怎么重挂由用户自己决定（⛔ 不自动猜）。
    """
    rows = store.notes_of(_conn())
    try:
        alive = graphdb.code_vids(project["data"])
    except Exception:  # noqa: BLE001 —— 图库打不开时全部视为失锚
        alive = set()
    out: list[dict] = []
    for n in rows:
        vid = int(n.get("node_vid") or 0)
        if vid == 0:
            out.append({**n, "orphan_reason": "未挂到任何节点"})
        elif vid not in alive:
            out.append({**n, "orphan_reason": "原来挂的节点已不存在"})
    return out


NOTE_ORIGINS = ("human", "ai-draft", "ai-edited")


def _note_origin(v) -> str:
    """笔记来源白名单：不认识的值一律当手写（⛔ 不塞垃圾进库）。"""
    o = str(v or "").strip()
    return o if o in NOTE_ORIGINS else "human"


def _stats(project) -> dict:
    """项目规模：节点数来自图库，笔记统计来自 SQLite。"""
    # ★ 统计口径全部收在 store 里；单库单项目 ⇒ 不需要 pid

    by_kind = store.notes_by_kind(_conn())
    summary = store.summarized_node_count(_conn())
    c = graphdb.counts(project["data"])
    return {
        "nodes": c["code"] - c["dirs"],
        "summaryNodes": int(summary),
        "notesByKind": by_kind,
    }


def _graph_ready(project) -> None:
    """读图库前确认它能打开。

    ⚠ 代码图已不再有 SQLite 副本 ⇒ 图库丢了只能「重新解析源码」重建，
       这里不再自动重建（那会把空图当成功，掩盖故障）。
    """
    try:
        graphdb.available()
    except Exception as exc:  # noqa: BLE001
        raise GraphSyncError(f"图库不可用：{exc}") from None


def _activate(entry: dict) -> None:
    """★ 把全局上下文切到这个项目（单线程 stdio ⇒ 切换是安全的）

    ⚠★ 每次都校验**索引文件还在不在**：
      · 文件被删/被换掉 ⇒ 旧连接指向的是已删除的 inode（幽灵库），
        继续用它会"看起来有数据"，实际写进去的是没人读的鬼文件
      · 所以这里重连 + 重建索引 —— 这正是"索引可丢可重建"的兑现
    """
    global _activated_data
    # ★★ 清单里的绝对路径可能失效（换机器 / 目录被移动）。
    #   源码项目的真实位置是 `<源码目录>/.astrolabe` ⇒ 用 root 重算并写回清单，
    #   ⛔ 不要只报「目录不存在」让用户自己去改 projects.json。
    data = str(entry.get("data") or "")
    if data and not os.path.isdir(data):
        root = str(entry.get("root") or "").strip()
        if root:
            rebased = library.data_subdir(root)
            if os.path.isdir(rebased) or os.path.isdir(root):
                data = library.ensure_dir_at(rebased)
                entry["data"] = data
                try:
                    projectstore.upsert(entry)
                except Exception:  # noqa: BLE001
                    pass
    db = library.db_path(data)
    if _activated_data == data and os.path.exists(db):
        # 已连过这个库 ⇒ 给当前线程也绑上（线程局部）
        _set_conn(data)
        return
    _activated_data = data
    fresh = not os.path.exists(db)
    _set_conn(data)
    # ★ AI 内核的 data_dir 由每个请求的 project 显式传入（不再全局 bind）

    # ★★ 这里**不再补项目行**（所有者 2026-12-03）：
    #   项目清单只在全局库（gstore），项目库里根本没有 project 表。
    #   空白结构（root 为空）也没有「解析」这回事，不需要记状态。

    if fresh:
        try:
            indexer.rescan(data, _conn(), entry.get("name") or "")
        except Exception:  # noqa: BLE001
            pass


def ok(data) -> tuple[int, dict]:
    return 200, {"ok": True, "data": data}


def bad(msg: str, code: int = 400) -> tuple[int, dict]:
    return code, {"ok": False, "error": msg}


# ============================================================================
# worker 进程（2026-12-02：按功能拆分，保护数据库 + 不阻塞主循环）
# ============================================================================
# ★ AI 全部搬到独立进程：它不碰任何数据库，崩了也只是少了 AI 功能。
#   core 只负责「查上下文 → 交给 worker → 拿结果」，⛔ 不再自己调 LLM。
_AI_WORKER = worker_host.Worker("ai")

# ★ 非流式请求的线程池：主循环只读 stdin + 分派，⛔ 不再同步等 handle
_REQ_POOL = ThreadPoolExecutor(max_workers=8)
# ★ 解析耗时不可控（大项目几十秒）⇒ 超时放宽到 15 分钟
_PARSER_WORKER = worker_host.Worker("parser", timeout=900)
# ★ 图算法（Louvain）：纯计算，慢但不会几分钟 ⇒ 2 分钟够
_RECO_WORKER = worker_host.Worker("recommend", timeout=120)


def _shutdown_workers() -> None:
    """★ 退出时收掉所有 worker —— ⛔ 别在用户机器上留孤儿进程。"""
    for w in (_AI_WORKER, _PARSER_WORKER, _RECO_WORKER):
        try:
            w.close()
        except Exception:  # noqa: BLE001
            pass
    # ★ db worker 由 db_client 持有
    try:
        from data import db_client

        db_client.shutdown()
    except Exception:  # noqa: BLE001
        pass


atexit.register(_shutdown_workers)

# ---------------------------------------------------------------- 路由

R_PROJECT = re.compile(r"^/api/projects/([^/]+)/$")
R_PSET = re.compile(r"^/api/projects/([^/]+)/settings/$")
R_NODES = re.compile(r"^/api/projects/([^/]+)/nodes/$")
# ★★ 节点作用域 URL：projectRef + vid 都在 URL 上
R_N_NODE_NOTES = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/notes/$")
R_N_NODE_NOTE = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/notes/([0-9a-f]{12})/$")
R_N_NODE_IMITS = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/imitations/$")
R_N_NODE_IMIT = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/imitations/([0-9a-f]{12})/$")
R_N_NODE_BOARDS = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/boards/$")
R_N_NODE_BOARD = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/boards/([0-9a-f]{12})/$")
R_N_NODE_QA = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/qa/$")
R_N_NODE_AIASK = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/ai/ask/$")
R_N_NODE_AICANCEL = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/ai/cancel/$")
R_N_NODE_AICOMPLETE = re.compile(r"^/api/projects/([^/]+)/nodes/([^/]+)/ai/complete/$")
R_FIELDS = re.compile(r"^/api/projects/([^/]+)/fields/$")
R_PNOTES = re.compile(r"^/api/projects/([^/]+)/notes/$")
R_PORPHANS = re.compile(r"^/api/projects/([^/]+)/notes/orphans/$")
R_NOTE = re.compile(r"^/api/notes/([0-9a-f]{12})/$")
R_SCAN = re.compile(r"^/api/fs/scan$")
R_PARSE = re.compile(r"^/api/projects/([^/]+)/parse$")
R_WPROG = re.compile(r"^/api/projects/([^/]+)/writing-progress/$")
R_RPATH = re.compile(r"^/api/projects/([^/]+)/reading-path/$")
R_GRAPH = re.compile(r"^/api/projects/([^/]+)/graph/$")
R_GNEI = re.compile(r"^/api/projects/([^/]+)/graph/neighbors/$")
R_GNOTES = re.compile(r"^/api/projects/([^/]+)/graph/notes/$")
R_GPATH = re.compile(r"^/api/projects/([^/]+)/graph/path/$")
R_GFLOW = re.compile(r"^/api/projects/([^/]+)/graph/flows/$")
R_GCOMM = re.compile(r"^/api/projects/([^/]+)/graph/communities/$")
R_CURATE = re.compile(r"^/api/projects/([^/]+)/curate/$")
R_AICFG = re.compile(r"^/api/ai/config/$")
R_AIPROBE = re.compile(r"^/api/ai/probe/$")
R_AIMODELS = re.compile(r"^/api/ai/models/$")
R_AISTREAM = re.compile(r"^/api/ai/stream/$")
R_AICOMPLETE = re.compile(r"^/api/projects/([^/]+)/ai/complete/$")
R_AITITLE = re.compile(r"^/api/projects/([^/]+)/ai/title/$")
R_AIRECOMMEND = re.compile(r"^/api/projects/([^/]+)/ai/recommend/$")
R_AISCORE = re.compile(r"^/api/projects/([^/]+)/ai/score/$")
R_CONCEPTS = re.compile(r"^/api/projects/([^/]+)/concepts/$")
R_QUIZ = re.compile(r"^/api/projects/([^/]+)/quiz/$")
R_IMIT = re.compile(r"^/api/projects/([^/]+)/imitations/$")
R_PQA = re.compile(r"^/api/projects/([^/]+)/qa/$")
R_AIASK = re.compile(r"^/api/projects/([^/]+)/ai/ask/$")
R_AICANCEL = re.compile(r"^/api/projects/([^/]+)/ai/cancel/$")
R_EDGES = re.compile(r"^/api/projects/([^/]+)/edges/$")
R_TREE = re.compile(r"^/api/projects/([^/]+)/tree/$")
R_SOURCE = re.compile(r"^/api/projects/([^/]+)/source/$")
R_CARD_LINKS = re.compile(r"^/api/cards/links/$")
R_CARDS = re.compile(r"^/api/cards/$")
R_CARD_PARENT = re.compile(r"^/api/cards/parent/$")
R_CARD_REF = re.compile(r"^/api/cards/reference/$")
R_BOARD = re.compile(r"^/api/projects/([^/]+)/board/([0-9a-f]{12})/$")
R_BOARDS = re.compile(r"^/api/projects/([^/]+)/boards/$")


def _open_project(ref: str):
    """打开项目（`_activate`），把失败原因**原样带出来**。

    ★ 所有者 2026-12-03：「只有用户点击相应目录时，才去查相应的源码目录里的
      数据库，出错了，就弹出弹窗说明什么地方有问题，没有就打开。」

    ⇒ 返回 `(entry, error)`：
      · `error is None` ⇒ 打开成功；
      · `error` = `{"code", "error", "path"}` ⇒ 前端据此弹窗（说明是目录没了、
        还是库损坏、还是别的）。

    ⛔ 不要把它用在整个列表上 —— 列表只读全局库（见 GET /api/projects/）。
    """
    entry = projectstore.get(ref)
    if not entry:
        return None, {"code": "not_found", "error": "项目不存在"}
    data_dir = str(entry.get("data") or "")
    try:
        _activate(entry)
    except Exception as exc:  # noqa: BLE001
        return None, {
            "code": "unavailable",
            "error": f"打不开项目数据（{data_dir}）：{type(exc).__name__}: {exc}",
            "path": data_dir,
        }
    return entry, None


def _split_query(path: str) -> tuple[str, dict]:
    """拆出 query（⚠ 边车拿到的是 `/api/x/?a=1` 这种完整路径）"""
    if "?" not in path:
        return path, {}
    pure, qs = path.split("?", 1)
    q = urllib.parse.parse_qs(qs)
    return pure, {k: v[0] for k, v in q.items()}


def _freeze_source(data_dir: str, root: str, cancel: threading.Event) -> dict:
    """★ core 只下策略/取消；IO worker 遍历源码并冻结进 snapshot.db。

    core 不遍历目录、不读源码、不写库。
    """
    import secrets

    scan_id = "s_" + secrets.token_hex(8)
    stats = {"files": 0, "text": 0, "binary": 0, "skipped": 0, "bytes": 0}
    cancelled = False
    options = {
        "scan_id": scan_id,
        # ★ core 下发的批量策略（IO worker 执行）
        "batch_bytes": 20 * 1024 * 1024,
        "batch_files": 500,
        "max_files": 200_000,
        "max_depth": 64,
        "skip_hidden": True,
        "skip_symlink": True,
        "use_gitignore": True,
        "extra_ignore": [".astrolabe"],
    }
    for ev in db.stream_call(
        "snapshot", "scan_start", (data_dir, root, options), timeout=600
    ):
        if cancel.is_set() and not cancelled:
            # ★ 用户取消 ⇒ 指挥 IO worker 停（不碰磁盘）
            db.cancel_scan(scan_id)
            cancelled = True
        if ev.get("cancelled"):
            cancelled = True
        if ev.get("stats"):
            stats = dict(ev["stats"])
    return {"cancelled": cancelled, **stats}


def _parse_frozen_source(data_dir: str, max_seconds=None) -> dict:
    """★ core 中转解析所需源码：parser 不读 DB，只向 core 要数据。"""
    # ★ parser 每次向 core 请求 1~50 个文件正文（默认 50）
    args = {"data_dir": data_dir, "read_batch_size": 50}
    if max_seconds is not None:
        args["max_seconds"] = max_seconds

    result: dict = {}
    for evt in _PARSER_WORKER.stream("parse", args, timeout=900):
        if evt.get("event") == "source_request":
            request_id = str(evt.get("request_id") or "")
            op = str(evt.get("op") or "")
            try:
                if op == "list_paths":
                    value = db.snapshot.list_paths(data_dir)
                elif op == "read_text":
                    value = db.snapshot.read_text(data_dir, str(evt.get("path") or ""))
                elif op == "read_text_batch":
                    paths = evt.get("paths") or []
                    if not isinstance(paths, list):
                        paths = []
                    value = db.snapshot.read_text_batch(data_dir, paths)
                else:
                    raise ValueError(f"未知 source_request：{op}")
                reply = {"request_id": request_id, "result": value}
            except Exception as exc:  # noqa: BLE001
                reply = {"request_id": request_id, "error": str(exc)}
            _PARSER_WORKER.request("source_result", reply)
            continue
        if evt.get("event") == "result":
            result = dict(evt.get("data") or {})
    return result


def _project(ref: str):
    """按 ref 找到项目并把上下文切过去（数据跟着项目走）。

    ★★ 2026-12-03：项目清单已经搬到**全局库**（`gstore`）⇒
      这里先查全局库拿到 entry，再 `_activate` 切数据目录。
      ⛔ 不再从项目库的 project 表读业务字段（那份已经降级成"锚点"）。
    """
    entry = projectstore.get(ref)
    if not entry:
        return None
    try:
        _activate(entry)
    except Exception:  # noqa: BLE001
        return None
    # ★★ 项目库**没有 project 表**了（2026-12-03）⇒ 不再需要 id：
    #   一个数据目录只属于一个项目，note/imitation 都不按 project_id 过滤。
    return entry


def _normalize_node_scoped_path(path: str, body: dict, method: str = "") -> str:
    """把 project+vid 的 URL 转成现有 handler 的内部路径。

    ⚠ 只做路径归一化，不改变业务语义；vid 写进 body 供原 handler 使用。
    """
    m = R_N_NODE_NOTE.match(path)
    if m:
        body.setdefault("project", m.group(1))
        body.setdefault("vid", int(m.group(2) or 0))
        if method != "PATCH":
            body.setdefault("node_vid", int(m.group(2) or 0))
        return f"/api/notes/{m.group(3)}/"

    rules = [
        (R_N_NODE_NOTES, lambda g: f"/api/projects/{g[0]}/notes/"),
        (R_N_NODE_IMITS, lambda g: f"/api/projects/{g[0]}/imitations/"),
        (R_N_NODE_IMIT, lambda g: f"/api/projects/{g[0]}/imitations/"),
        (R_N_NODE_BOARDS, lambda g: f"/api/projects/{g[0]}/boards/"),
        (R_N_NODE_BOARD, lambda g: f"/api/projects/{g[0]}/board/{g[2]}/"),
        (R_N_NODE_QA, lambda g: f"/api/projects/{g[0]}/qa/"),
        (R_N_NODE_AIASK, lambda g: f"/api/projects/{g[0]}/ai/ask/"),
        (R_N_NODE_AICANCEL, lambda g: f"/api/projects/{g[0]}/ai/cancel/"),
        (R_N_NODE_AICOMPLETE, lambda g: f"/api/projects/{g[0]}/ai/complete/"),
    ]
    for rx, make in rules:
        m = rx.match(path)
        if m:
            g = m.groups()
            body.setdefault("project", g[0])
            body.setdefault("vid", int(g[1] or 0))
            # ★ PATCH 里的 node_vid 是「改锚点」语义；URL 上的 vid 只是作用域
            if method != "PATCH":
                body.setdefault("node_vid", int(g[1] or 0))
            if rx is R_N_NODE_IMIT:
                body.setdefault("ref", g[2])
            return make(g)
    return path


def _handle_no_lock(method: str, raw_path: str, body: dict | None) -> tuple[int, dict]:
    # ★ 换库要改这两个全局量 ⇒ global 声明必须放在函数最前面（Python 规则）
    body = dict(body or {})
    path, query = _split_query(raw_path)
    # ★ GET 没有 body ⇒ 把 query 合进 body，后面的分支只认 body 一种取法
    for k, v in query.items():
        body.setdefault(k, v)
    # ★ 新 URL 规范：projectRef + vid 都在 URL 上，这里归一化给旧 handler
    path = _normalize_node_scoped_path(path, body, method)

    # ------------------------------------------------ 固定几个
    if path == "/api/site-config/":
        return ok({"siteMode": "personal", "theme": "plain", "resumeDwellSeconds": 20})

    if path == "/api/me/":
        # ★ 个人版没有登录：永远是「本机用户」
        return ok({"authenticated": True, "username": "我", "display": "我", "is_staff": True})

    # ★★ 搜索（个人版：SQLite FTS5，进程内，无第二个服务）
    #   ⚠ 跨项目搜：笔记分散在各项目的 .astrolabe 里，逐个库查再合并
    if path == "/api/search/":
        q = str(body.get("q") or "").strip()
        if not q:
            return ok({"q": q, "notes": [], "nodes": []})

        notes: list[dict] = []
        nodes: list[dict] = []
        like = f"%{q}%"
        # ★ 限定项目：白板搜索只搜当前项目（⛔ 不跨项目）
        scope = str(body.get("project") or "").strip()
        # ★ 搜索对象：note=笔记 / node=节点；缺省时两边都搜（兼容旧调用）
        target = str(body.get("target") or "").strip()
        # ★ 类型过滤：target=note 时匹配笔记类型；target=node 时匹配节点类型。
        kind = str(body.get("kind") or "").strip()

        for entry in projectstore.list_all():
            if scope and entry.get("ref") != scope:
                continue
            try:
                _activate(entry)
            except Exception:  # noqa: BLE001
                continue
            try:
                # ★ 指定 kind 时多取一些，避免前面几条里没有该类型。
                note_limit = 50 if kind and target != "node" else 10
                if target != "node":
                    for h in store.fts_search(_conn(), q, note_limit):
                        n = _fill_note_nodes([store.find_note(_conn(), h["ref"])], data)[0]
                        if not n:
                            continue
                        if kind and target == "note" and str(n.get("kind") or "") != kind:
                            continue
                        notes.append(
                            {
                                "ref": n["ref"],
                                "no": n["no"],
                                "title": h["title"] or n["title"],
                                "kind": n["kind"],
                                "node": n.get("node_name") or "",
                                "node_vid": n["node_vid"],
                                "snippet": h["snippet"],
                                "project": entry.get("name") or "",
                                "project_ref": entry.get("ref") or "",
                            }
                        )
                if target != "note":
                    node_limit = 50 if kind and target == "node" else 8
                    for r in graphdb.search_code(entry["data"], like.strip("%"), node_limit):
                        if kind and target == "node" and str(r.get("kind") or "") != kind:
                            continue
                        nodes.append(
                            {
                                **dict(r),
                                "project": entry.get("name") or "",
                                "project_ref": entry.get("ref") or "",
                            }
                        )
            except Exception:  # noqa: BLE001
                continue

        return ok({"q": q, "notes": notes[:20], "nodes": nodes[:15]})

    if path == "/api/ping":
        return ok({"pong": True, "version": VERSION, "library": _data_dir(), "dataDir": _data_dir()})

    if path == "/api/library/":
        # ★ 个人版没有"库"：这里只回全局数据目录 + 项目清单（只记路径）
        items = projectstore.list_all()
        total_notes = 0
        for it in items:
            try:
                _activate(it)
                total_notes += store.all_note_count(_conn())
            except Exception:  # noqa: BLE001
                continue
        return ok({"dataDir": _data_dir(), "projects": items, "notes": total_notes})

    m = re.compile(r"^/api/projects/([^/]+)/rescan$").match(path)
    if m and method == "POST":
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        return ok(indexer.rescan(data, _conn(), p["name"]))

    # ------------------------------------------------ 扫描目录（建项目前先看一眼）
    if R_SCAN.match(path) and method == "POST":
        root = str(body.get("path") or "").strip()
        if not root:
            return bad("缺少目录")
        return ok(db.preview_scan(root))

    # ------------------------------------------------ 解析（把代码目录变成图）
    m = R_PARSE.match(path)
    if m and method == "POST":
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        if not (p["root"] or "").strip():
            return bad("这个项目没有源码目录（空白结构），不需要解析", 400)

        # ★★ 解析在独立进程（tree-sitter 是 C 扩展、CPU 密集）
        #   core ⛔ 不再 import parser_bridge：缺依赖时由 worker 回报中文错误

        # ★★★ 源码在建项目时就已冻结进 snapshot.db
        #   （所有者 2026-12-03：「项目源码不允许修改一点，完全定死」）
        #   ⚠ 这里**绝不读磁盘源码** —— 否则改了源码再重新解析，
        #     图按新源码建、笔记/源码查看还是旧快照，就成了两份真相。
        try:
            snap_meta = snapshot.meta(data)
            if not snap_meta.get("file_count"):
                return bad("源码快照不存在，无法解析（请重新导入项目）", 500)
        except Exception as exc:  # noqa: BLE001
            return bad(f"读取源码快照失败：{exc}", 500)

        # ★★★ 重新解析是**修复手段**，不是日常操作（所有者 2026-10-29）⚠
        #   「只有解析出错了、没出完整的图，才能重新解析」
        try:
            existing = graphdb.counts(data)["code"]
        except Exception:
            existing = 0
        if existing and not body.get("force"):
            return 409, {
                "ok": False,
                "code": "graph_exists",
                "nodes": int(existing),
                "error": (
                    f"这个项目已经解析出 {existing} 个节点了。"
                    "重新解析是用来修复「图不完整 / 解析出错」的，不是日常操作 —— "
                    "确实要重建吗？（人手补的节点和边会保留）"
                ),
            }

        # ★★ 每次解析都从**冻结快照**导出到临时目录给 parser
        # ★★ GitHub 模式：只把 data_dir 给 parser，
        #   它自己向 db worker 列目录 + 逐个取文件 —— ⛔ 不再导出临时目录
        try:
            res = _parse_frozen_source(data)
        except Exception as exc:  # noqa: BLE001
            msg = str(exc)
            code = 501 if "解析器不可用" in msg else 500
            return bad(msg, code)
        st = res["stats"]
        # ★★ 什么算「解析成功、图完整」：出节点 且 没有解析错误 ⚠
        #   ⇒ 不满足就置 failed，**写笔记会被拒**（见下面 POST notes 的门槛）
        if not res["nodes"] or st.get("parseErrors", 0) > 0:
            msg = (
                "没有解析出任何节点 —— 目录可能不含支持的源码，或缺 tree-sitter 语法包"
                if not res["nodes"]
                else f"解析有 {st['parseErrors']} 处错误，图不完整"
            )
            projectstore.set_parse_state(p["ref"], "failed", msg, st)
            return bad(msg, 422)
        projectstore.set_parse_state(p["ref"], "ok", "", st)
        # ★ 同步统计缓存（列表要用，⛔ 列表不该为此再开图库）
        try:
            projectstore.set_counts(p["ref"], node_count=int(st.get("nodes") or 0))
        except Exception:  # noqa: BLE001
            pass
        # ★★ 图是真相：解析产物直接进图库（SQLite 不再存 node / edge）
        try:
            sync = graphdb.sync_code(data, res["nodes"], res["edges"])
        except Exception as exc:  # noqa: BLE001
            return bad(f"图库写入失败：{exc}", 500)

        # ★ 重建要留痕（它是修复动作，半年后要能看出"哪天重来过"）
        if existing:
            try:
                store.log_curate(
                    _conn(),
                    "reparse",
                    "graph",
                    str(body.get("reason") or "重新解析（修复图不完整）"),
                    {"nodes": res["stats"]["nodes"], "edges": res["stats"]["edges"]},
                )
            except ValueError:
                pass
        return ok({"stats": res["stats"], "project": dict(projectstore.find_project(p["ref"]))})

    # ------------------------------------------------ 项目
    if path == "/api/projects/":
        if method == "GET":
            # ★★ 列表**只读全局库**（所有者 2026-12-03）：
            #   「全局目录表里有的项目就展示，不用去检查相应的源码目录……
            #     要是有成千上百个项目，那打开软件的瞬间，要做多少次数据库操作？」
            #
            #   ⛔ 这里绝不能 `_activate()` / `graphdb.counts()` ——
            #      那会为每个项目打开 SQLite + LadybugDB，100 个项目就是 200 次开库。
            #   ✅ 统计用全局库里的缓存（`note_count` / `node_count`），
            #      点进项目时重新计算并写回（见 GET /api/projects/<ref>/）。
            #
            #   ⚠ 项目库坏了也不会影响列表 —— 只有点进去才发现，
            #      那时会给出明确错误（前端弹窗）。
            items = [
                {
                    "ref": it.get("ref") or "",
                    "name": it.get("name") or "",
                    "root": it.get("root") or "",
                    "data": it.get("data") or "",
                    "created_at": it.get("created_at") or "",
                    "parsed_at": it.get("parsed_at"),
                    "parse_state": it.get("parse_state") or "none",
                    "parse_error": it.get("parse_error") or "",
                    "note_count": int(it.get("note_count") or 0),
                    "node_count": int(it.get("node_count") or 0),
                }
                for it in projectstore.list_all()
            ]
            return ok({"items": items})

        if method == "POST":
            code_root = str(body.get("path") or "").strip()
            blank = bool(body.get("blank")) or not code_root

            # ★★★ 空白结构：**不用源码，就是写节点**（`B184`）
            #   ⚠ 也必须**先选一个目录**当数据的家 —— 否则用户不知道笔记存哪了
            #   结构：<选中目录>/.astrolabe/{index.db, notes/, trash/}
            if blank:
                home = str(body.get("path") or body.get("data_dir") or "").strip()
                if not home:
                    return 400, {
                        "ok": False,
                        "code": "need_dir",
                        "error": "请先选一个目录，笔记会存在那个目录里",
                    }
                home = os.path.abspath(home)
                os.makedirs(home, exist_ok=True)
                data_dir = library.data_subdir(home)

                # ★ 和源码项目同一套规则：目录里已有 `.astrolabe/` ⇒ 问用户是否接管
                #   （全局库里有记录的项目在前面就复用了，走到这里说明它没有登记）
                if os.path.isdir(data_dir) and not body.get("adopt"):
                    return 409, {
                        "ok": False,
                        "code": "data_exists",
                        "path": data_dir,
                        "error": "这个目录里已经有一个 .astrolabe/ 了，要接管它里面的数据吗？",
                    }

                name = projectstore.unique_name(str(body.get("name") or "新结构"))
                # ★★ 顺序：**先把磁盘建好，最后写记录**（所有者 2026-12-03：
                #   「万一插入项目数据到一半，就因为某种原因，失败了，怎么办？」）
                #   反过来的话，中途失败会留下「记录在、数据没了」的幽灵项目。
                #   现在最坏情况是「磁盘多个孤儿目录」—— 下次建项目会被
                #   `data_exists` 检测到并询问是否接管，可以自愈。
                data_home = library.ensure_dir_at(data_dir)
                try:
                    _probe = store.connect(data_home)   # 建表 + 验证可写
                    store.disconnect(_probe)
                except Exception as exc:  # noqa: BLE001
                    return bad(f"创建数据目录失败：{exc}", 500)

                entry = projectstore.create(
                    {
                        "name": name,
                        "root": "",
                        "data": data_home,
                        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                    },
                    "b_",
                )
                try:
                    _activate(entry)
                except Exception as exc:  # noqa: BLE001
                    # 记录已经落库 ⇒ 项目存在；激活失败只影响索引，可重试
                    _log("create(blank): activate failed:", exc)
                # ★ 空白结构没有「解析」这回事，状态直接记 ok（全局库）
                projectstore.set_parse_state(entry["ref"], "ok", "")
                fresh = projectstore.find_project(entry["ref"]) or entry
                return ok({"project": {**dict(fresh), "root": "", "data": entry["data"]}})

            if not os.path.isdir(code_root):
                return bad("代码目录不存在")
            code_root = os.path.abspath(code_root)

            # ★ 同一个**源码目录**只建一次（数据就在那个目录里，天然唯一）
            for it in projectstore.list_all():
                if os.path.abspath(it.get("root") or "") == code_root:
                    _activate(it)
                    return ok({"project": dict(projectstore.find_project(it["ref"]))})

            # ★★★ 数据目录**强制**在源码目录下（所有者 2026-12-03）：
            #   「先强制数据目录在源码目录下吧。obsidian 的插件之类的目录都是这样做的。」
            #
            #   `<源码目录>/.astrolabe/` —— 和 Obsidian 的 `.obsidian/` 一样：
            #   拷走 / 移动 / 换机器时，笔记、图、仿写全部跟着走，不会脱节。
            #   ⛔ 不再接受 `body["data_dir"]`（曾经允许放到别处，代价是
            #      「拷走源码目录却带不走笔记」，换机器后还会自愈成一个空目录）。
            data_dir = library.data_subdir(code_root)
            # ★ 接管旧目录：全局库里没记录，但磁盘上已有 .astrolabe。
            adopting_existing = os.path.isdir(data_dir)
            if adopting_existing and not body.get("adopt"):
                return 409, {
                    "ok": False,
                    "code": "data_exists",
                    "path": data_dir,
                    "error": (
                        "这个源码目录里已经有一个 .astrolabe/ 了，"
                        "但看起来不是本程序为这个仓库建的 —— 要接管它里面的数据吗？"
                    ),
                }

            name = projectstore.unique_name(
                str(body.get("name") or os.path.basename(code_root.rstrip("/\\")) or "未命名")
            )
            # ★★ 顺序：先磁盘、再记录、最后激活（同空白结构）
            data_home = library.ensure_dir_at(data_dir)
            try:
                _probe = store.connect(data_home)
                store.disconnect(_probe)
            except Exception as exc:  # noqa: BLE001
                return bad(f"创建数据目录失败：{exc}", 500)

            entry = projectstore.create(
                {
                    "name": name,
                    "root": code_root,
                    # ★★ 数据就放在源码目录里的 `.astrolabe/`（⛔ 不占 `data/`）
                    "data": data_home,
                    "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                },
                "p_",
            )
            # ★★ 建项目时**立即冻结源码**（所有者：源码完全定死）
            #   core 侧扫描（可中断）→ 分批发给 db worker 写库
            ev = threading.Event()
            with _SCAN_LOCK:
                _SCAN_CANCELS[entry["ref"]] = ev
            try:
                snap_stats = _freeze_source(data_home, code_root, ev)
            finally:
                with _SCAN_LOCK:
                    _SCAN_CANCELS.pop(entry["ref"], None)
            if snap_stats.get("cancelled"):
                # ★ 用户取消扫描 ⇒ 项目保留；已写入的源码留在库里，
                #   下次重新扫描 begin() 会先 DELETE 清掉重写（所有者决定）。
                _log("snapshot: scan cancelled", entry["ref"])
                return ok({
                    "project": dict(projectstore.get(entry["ref"]) or entry),
                    "scan_cancelled": True,
                })
            try:
                _activate(entry)
            except Exception as exc:  # noqa: BLE001
                # 记录已落库 ⇒ 项目存在；激活失败只影响索引，用户可重新解析
                _log("create(project): activate failed:", exc)

            # ★★ 接管旧目录：parse_state 在全局库，不在 .astrolabe 里。
            #   旧图还在 ⇒ 直接恢复 ok + 统计缓存；图坏了/空了 ⇒ 明确要求重新解析。
            if adopting_existing:
                try:
                    g = graphdb.counts(data_home)
                    nodes = int(g.get("code") or 0)
                except Exception as exc:  # noqa: BLE001
                    nodes = 0
                    _log("adopt: graph check failed:", exc)
                try:
                    notes = store.note_count(_conn())
                except Exception:  # noqa: BLE001
                    notes = 0
                if nodes > 0:
                    projectstore.set_parse_state(
                        entry["ref"], "ok", "", {"nodes": nodes}
                    )
                    projectstore.set_counts(
                        entry["ref"], note_count=notes, node_count=nodes
                    )
                else:
                    msg = "接管的旧目录没有可用图，请重新解析"
                    projectstore.set_parse_state(entry["ref"], "failed", msg)
                    projectstore.set_counts(entry["ref"], note_count=notes, node_count=0)
            return ok({"project": dict(projectstore.get(entry["ref"]) or entry)})

    # ★★★ 卡片盒（D139）：全局 links.json、卡片 id 带项目、可跨项目 ⚠
    #   · 深入 = parent（树，防环）；参见 = 引用（多对多，双向可见）
    #   · ⛔ 仿写不进这张表
    m = R_CARD_LINKS.match(path)
    if m and method == "GET":
        ids = [x for x in str(body.get("ids") or "").split(",") if x]
        table = links.all_info()
        if ids:
            rel = set(links.related(ids))
            table = {k: v for k, v in table.items() if k in rel}
        return ok({"links": table, "related": sorted(table.keys())})

    m = R_CARD_PARENT.match(path)
    if m and method == "POST":
        try:
            return ok(
                links.set_parent(
                    str(body.get("child") or ""),
                    str(body.get("parent") or "").strip() or None,
                )
            )
        except links.LinkError as exc:
            return bad(f"{exc.message}（{exc.code}）", 400)

    m = R_CARD_REF.match(path)
    if m and method in ("POST", "DELETE"):
        try:
            a, b = str(body.get("a") or ""), str(body.get("b") or "")
            return ok(
                links.add_reference(a, b)
                if method == "POST"
                else links.remove_reference(a, b)
            )
        except links.LinkError as exc:
            return bad(f"{exc.message}（{exc.code}）", 400)

    # ★ 白板要显示跨节点 / 跨项目的卡：按全局 id 批量取元信息
    m = R_CARDS.match(path)
    if m and method == "GET":
        ids = [x for x in str(body.get("ids") or "").split(",") if x]
        cards: dict = {}
        for card in ids:
            try:
                pref, nref = links.parse_id(card)
            except links.LinkError:
                continue
            entry = projectstore.get(pref)
            if not entry:
                continue
            try:
                _activate(entry)
            except Exception:  # noqa: BLE001
                continue
            n = _fill_note_nodes([store.find_note(_conn(), nref)], data)[0]
            if n is None:
                continue
            cards[card] = {
                "id": card,
                "ref": nref,
                "project_ref": pref,
                "project": entry.get("name") or pref,
                "title": n.get("title") or "",
                "kind": n.get("kind") or "",
                "node": n.get("node_name") or "",
                "node_vid": n.get("node_vid") or 0,
            }
        return ok({"cards": cards})

    # ★★★ 思考白板：一个节点可挂多块白板，按**白板 id** 读写（见 sidecar/board.py）
    # ★★★ 思考白板：统一存取模型
    #   · SQLite board 表 = 元信息（name / node_vid / no / mtime ...）
    #   · JSON 文件       = 正文布局（pos / board / sizes / canvas）
    m = R_BOARD.match(path)
    if m:
        entry = projectstore.get(m.group(1))
        if not entry or not entry.get("data"):
            return bad("项目不存在", 404)
        try:
            bid = m.group(2)
            conn = _conn()
            meta = store.find_board(conn, bid)
            if method == "GET":
                if not meta:
                    return bad("白板不存在", 404)
                layout = board.load(entry["data"], bid)
                return ok({
                    **layout,
                    "id": bid,
                    "vid": meta.get("node_vid") or 0,
                    "no": meta.get("no") or 0,
                    "name": meta.get("name") or "",
                    "rel_path": meta.get("rel_path") or "",
                })
            if method in ("POST", "PUT"):
                if not meta:
                    return bad("白板不存在", 404)
                layout = body.get("layout") or {}
                board.save(entry["data"], bid, layout)
                p = os.path.join(entry["data"], f"boards/{bid}.json")
                try:
                    size = int(os.path.getsize(p))
                except OSError:
                    size = 0
                fields = {
                    "mtime": int(time.time()),
                    "size": size,
                    "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                }
                name = str(body.get("name") or (layout.get("name") if isinstance(layout, dict) else "") or "").strip()
                if name:
                    fields["name"] = name
                store.update_board(conn, bid, **fields)
                meta = store.find_board(conn, bid) or meta
                return ok({
                    "ok": True,
                    "id": bid,
                    "vid": meta.get("node_vid") or 0,
                    "no": meta.get("no") or 0,
                    "name": meta.get("name") or "",
                    "rel_path": meta.get("rel_path") or "",
                })
            if method == "PATCH":
                if not meta:
                    return bad("白板不存在", 404)
                name = str(body.get("name") or "").strip()
                if not name:
                    return bad("白板名字不能为空", 400)
                store.update_board(conn, bid, name=name, updated_at=time.strftime("%Y-%m-%dT%H:%M:%S"))
                return ok({"ok": True, "id": bid, "name": name})
            if method == "DELETE":
                board.delete_board(entry["data"], bid)
                store.delete_board(conn, bid)
                return ok({"deleted": bid})
            return bad("不支持的方法", 405)
        except Exception as exc:
            return bad(str(exc), 400)

    # ★★★ 白板列表 / 新建白板：元信息从 SQLite 读（节点名查索引补上）
    m = R_BOARDS.match(path)
    if m:
        entry = projectstore.get(m.group(1))
        if not entry or not entry.get("data"):
            return bad("项目不存在", 404)
        conn = _conn()
        if method == "POST":
            try:
                vid = int(body.get("node_vid") or body.get("vid") or 0)
                made = board.new_board(entry["data"], vid)
                bid = str(made["id"])
                no = store.next_board_no(conn)
                name = f"白板 {no}"
                stamp = time.strftime("%Y-%m-%dT%H:%M:%S")
                row = {
                    "ref": bid,
                    "node_vid": vid,
                    "no": no,
                    "name": name,
                    "rel_path": f"boards/{bid}.json",
                    "mtime": int(time.time()),
                    "size": 2,
                    "created_at": stamp,
                    "updated_at": stamp,
                }
                store.insert_board(conn, row)
                item = dict(row)
                item["id"] = bid
                item["vid"] = vid
                return ok({"item": item})
            except Exception as exc:
                return bad(str(exc), 400)
        if method != "GET":
            return bad("不支持的方法", 405)
        vid = int(body.get("vid") or 0)
        rows = store.boards_of(conn, vid if vid else None)
        items = []
        for r in rows:
            it = {
                "id": r.get("ref") or "",
                "vid": int(r.get("node_vid") or 0),
                "no": int(r.get("no") or 0),
                "name": r.get("name") or "",
                "rel_path": r.get("rel_path") or "",
                "mtime": int(r.get("mtime") or 0),
            }
            node = graphdb.get_code(entry["data"], it["vid"])
            it["node_name"] = node["name"] if node else f"节点 {it['vid']}"
            it["qname"] = node["qname"] if node else ""
            it["rel_path"] = node["rel_path"] if node else ""
            items.append(it)
        items.sort(key=lambda x: x["mtime"], reverse=True)
        return ok({"items": items})


    # ★★★ 代码展示：列文件树 / 读源码（见 sidecar/source.py）⚠
    #   · 文件树**全部显示**，⛔ 不按 .gitignore 过滤（所有者明确要求）
    #   · 读文件有三条硬边界：只在项目根内、只认 UTF-8、≤512KB
    m = R_TREE.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        try:
            return ok(snapshot.tree(data))
        except source.SourceError as exc:
            return bad(exc.message, 400)
        except Exception as exc:  # noqa: BLE001
            return bad(f"列文件树失败：{type(exc).__name__}", 400)

    m = R_SOURCE.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        try:
            return ok(snapshot.read(data, str(body.get("path") or "")))
        except source.SourceError as exc:
            return bad(f"{exc.message}（{exc.code}）", 400)
        except Exception as exc:  # noqa: BLE001
            return bad(f"读取失败：{type(exc).__name__}", 400)

    # ★★ 项目设置（个人版没有"权限/可见性"这些项，只有事实）
    m = R_PSET.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        entry = projectstore.get(m.group(1)) or {}
        # ★★ 设置页要能在**图库坏了**的情况下照样打开
        #   （否则用户连「项目存在哪、怎么删」都看不到）。
        #   ⇒ 统计与人工节点各自降级，⛔ 不让整页 500。
        try:
            st = _stats(p)
        except Exception:  # noqa: BLE001
            st = {"nodes": 0, "summaryNodes": 0, "notesByKind": {}}
        # ⚠ 这里曾经写 pstate[0] / pstate[1] —— parse_state_of 已改成
        #   具名 dict，对 dict 取 [0] 会 KeyError，对已取出的 str 取 [0]
        #   会得到首字母（"ok" → "o"）。统一用具名键。
        pst = projectstore.parse_state_of(p["ref"])
        try:
            notes = store.note_count(_conn())
        except Exception:  # noqa: BLE001
            notes = 0
        try:
            manual = graphdb.manual_ids(data)
        except Exception:  # noqa: BLE001
            manual = {"nodes": [], "edges": []}
        return ok(
            {
                "name": p["name"],
                "root": p["root"],
                "data": entry.get("data") or data,
                "nodes": st["nodes"],
                "notes": int(notes),
                "summary": st["summaryNodes"],
                "parseState": pst["state"],
                "parseError": pst["error"],
                "parsedAt": p["parsed_at"],
                "manualNodes": len(manual["nodes"]),
                "manualEdges": len(manual["edges"]),
                "curateLog": store.curate_history(_conn(), 30),
            }
        )

    # ★★ 用户主动中断源码扫描（个人版不用时间超时）
    m = re.match(r"^/api/projects/([^/]+)/scan-cancel/$", path)
    if m and method == "POST":
        with _SCAN_LOCK:
            ev = _SCAN_CANCELS.get(m.group(1))
        if ev is None:
            return bad("这个项目没有在扫描", 404)
        ev.set()
        return ok({"cancelled": True})

    m = R_PROJECT.match(path)
    if m:
        if method == "DELETE":
            # ★ 删除**不需要打开项目库**：只从全局清单里移走即可
            entry = projectstore.get(m.group(1)) or {}
            if not entry:
                return bad("项目不存在", 404)
            projectstore.remove(m.group(1))
            # ⚠ 只从清单里移走，笔记和索引**原样留在磁盘上**（绝不代用户删数据）
            return ok({"removed": m.group(1), "kept": entry.get("data") or ""})

        if method == "GET":
            # ★★ 用户点进项目 ⇒ 这时才打开它的数据库；失败给出**具体原因**
            p, err = _open_project(m.group(1))
            if err is not None:
                return (404 if err["code"] == "not_found" else 500), {
                    "ok": False,
                    **err,
                }
            assert p is not None
            st = projectstore.parse_state_of(p["ref"])
            d = dict(p)
            d["parse_state"] = st["state"]
            d["parse_error"] = st["error"]
            try:
                stats = _stats(p)
            except Exception as exc:  # noqa: BLE001
                return 500, {
                    "ok": False,
                    "code": "graph_unavailable",
                    "error": f"图库打不开：{type(exc).__name__}: {exc}",
                    "path": str(p.get("data") or ""),
                }
            # ★ 顺手把统计写回全局库缓存（下次列表直接读，不必再开库）
            try:
                projectstore.set_counts(
                    p["ref"],
                    note_count=store.note_count(_conn()),
                    node_count=int(stats.get("nodes") or 0),
                )
            except Exception:  # noqa: BLE001
                pass
            return ok({"project": d, "stats": stats})

    # ★ 写作进度：个人版没有"读者"，所以只有作者视角这一个数字
    m = R_WPROG.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        try:
            _graph_ready(p)
            c = graphdb.counts(data)
            # ★★ AI 草稿不算「写过」——口径定义在 store.progress_counts 里
            pc = store.progress_counts(_conn())
            return ok(
                {"nodes": c["code"] - c["dirs"], "noted": pc["noted"], "summary": pc["summary"]}
            )
        except GraphSyncError as exc:
            return bad(str(exc), 500)
        except Exception as exc:  # noqa: BLE001
            return bad(f"图库查询失败：{exc}", 500)

    # ★ 导读路径：个人版暂时没有排序功能 ⇒ 空列表（组件会显示"还没排"，不报错）
    m = R_RPATH.match(path)
    if m:
        if not _project(m.group(1)):
            return bad("项目不存在", 404)
        return ok({"total": 0, "items": [], "stale": []})

    # ★★ 整张图（一次给全）—— 图谱页用，⛔ 不分页（个人版一个项目最多几千节点）
    m = R_GRAPH.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        try:
            _graph_ready(p)
            return ok(graphdb.graph_full(data))
        except GraphSyncError as exc:
            return bad(str(exc), 500)
        except Exception as exc:  # noqa: BLE001
            return bad(f"图库查询失败：{exc}", 500)

    # ------------------------------------------------ 手工改图（六种动作）
    m = R_CURATE.match(path)
    if m and method == "POST":
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        action = str(body.get("action") or "")
        reason = str(body.get("reason") or "").strip()
        if not reason:
            return bad("必须填一句理由（改了什么、为什么）")
        try:
            if action == "add_node":
                name = str(body.get("name") or "").strip()
                if not name:
                    return bad("节点名不能为空")
                vid = graphdb.add_code(
                    data,
                    str(body.get("kind") or "function"),
                    name,
                    str(body.get("qname") or ""),
                    str(body.get("rel_path") or ""),
                    int(body.get("line") or 0),
                    int(body.get("line_end") if body.get("line_end") is not None else -1),
                )
                # ★★ vid 是哈希算的 ⇒ 补回一个「以前删过的同名同位置节点」时 vid 不变，
                #   但删节点时 Anchored 边已被 DETACH 清掉 ⇒ 这里按 note.node_vid 重挂，
                #   让孤儿笔记回到刚补的节点上。
                store.log_curate(
                    _conn(),
                    action,
                    str(vid),
                    reason,
                    {"name": body.get("name"), "line": body.get("line"), "line_end": body.get("line_end")},
                )
                return ok({"vid": vid})

            if action == "update_node":
                vid = int(body.get("vid") or 0)
                res = graphdb.update_code(
                    data,
                    vid,
                    {
                        "name": body.get("name"),
                        "kind": body.get("kind"),
                        "rel_path": body.get("rel_path"),
                        "line": body.get("line"),
                        "line_end": body.get("line_end"),
                    },
                )
                new_vid = int(res["vid"])
                # ★★ vid 变了 ⇒ 笔记 frontmatter 也要改（文件是恢复依据）
                if new_vid != vid:
                    node = graphdb.get_code(data, new_vid) or {}
                    for n in store.notes_of(_conn(), vid):
                        abs_md = os.path.join(data, n["rel_path"])
                        if not os.path.exists(abs_md):
                            continue
                        meta, text = notefile.read_file(abs_md)
                        meta["node_vid"] = new_vid
                        meta["node"] = node.get("name") or meta.get("node", "")
                        meta["anchor"] = f"{node.get('rel_path') or ''}:{node.get('line') or 0}"
                        notefile.write_file(abs_md, meta, text)
                        st = os.stat(abs_md)
                        # ★ 锚点只在 SQLite（node_vid）里，改名换了 vid 必须跟着改
                        store.update_note(
                            _conn(),
                            n["ref"],
                            node_vid=new_vid,
                            mtime=st.st_mtime,
                            size=st.st_size,
                        )
                store.log_curate(
                    _conn(),
                    action,
                    str(vid),
                    reason,
                    {"fields": list(body), "vidChanged": new_vid != vid, "newVid": new_vid},
                )
                return ok({"vid": new_vid, "oldVid": vid})

            if action == "remove_node":
                vid = int(body.get("vid") or 0)
                n = graphdb.remove_code(data, vid)
                store.log_curate(_conn(), action, str(vid), reason, {"edgesRemoved": n})
                return ok({"removed": vid, "edges": n})

            if action == "add_edge":
                src, dst = int(body.get("from") or 0), int(body.get("to") or 0)
                if not src or not dst or src == dst:
                    return bad("两端的节点不对")
                kind = str(body.get("type") or "call")
                graphdb.add_rel(data, src, dst, kind)
                # ★ 标识含全部属性：两点之间可以有不同 kind / line 的多条边
                eid = f"{src}-{dst}-{kind}-0"
                store.log_curate(_conn(), action, eid, reason, {"from": src, "to": dst})
                return ok({"id": eid})

            if action == "update_edge":
                # ⚠ 只允许改类型（改端点 = 删了重加，语义更清楚）
                src, dst, old_kind, line = _parse_edge_id(body.get("id"))
                kind = str(body.get("type") or "call")
                graphdb.update_rel(data, src, dst, old_kind, kind, line)
                eid = f"{src}-{dst}-{kind}-{line}"
                store.log_curate(_conn(), action, eid, reason, {"type": kind})
                return ok({"id": eid})

            if action == "remove_edge":
                src, dst, kind, line = _parse_edge_id(body.get("id"))
                n = graphdb.remove_rel(data, src, dst, kind, line)
                store.log_curate(_conn(), action, str(body.get("id")), reason)
                return ok({"removed": body.get("id"), "ok": n > 0})

            return bad(f"不认识的动作：{action}")
        except ValueError as exc:
            return bad(str(exc))
        except Exception as exc:  # noqa: BLE001
            return bad(f"{type(exc).__name__}: {exc}", 500)

    # ★★ 图库：N 跳上下游（服务端图查询，前端不用再自己算）
    m = R_GNEI.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        try:
            vid = int(body.get("vid") or 0)
            depth = int(body.get("depth") or 1)
        except (TypeError, ValueError):
            return bad("vid / depth 不合法")
        if not vid:
            return bad("缺少 vid")
        try:
            return ok(graphdb.neighbors(data, vid, depth))
        except Exception as exc:  # noqa: BLE001
            return bad(f"图库查询失败：{exc}", 500)

    # ★★ 图库：某个代码节点上的笔记（含白板）
    m = R_GNOTES.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        try:
            vid = int(body.get("vid") or 0)
        except (TypeError, ValueError):
            return bad("vid 不合法")
        try:
            items = store.notes_of(_conn(), vid)
            return ok(
                {
                    "items": [
                        {
                            "ref": n["ref"],
                            "title": n["title"],
                            "kind": n["kind"],
                            "rel_path": n["rel_path"],
                        }
                        for n in items
                    ]
                }
            )
        except Exception as exc:  # noqa: BLE001
            return bad(f"图库查询失败：{exc}", 500)

    # ★★ 图库：从 SQLite 重建（图库损坏 / 想强制对齐时）
    # ★★ 图库：两点之间的最短调用路径
    # ★★ 社区聚类：按关系把节点聚成「一伙的」，现算不存库
    m = R_GCOMM.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        if method != "GET":
            return bad("不支持的方法", 405)
        try:
            _graph_ready(p)
            # ★★ 图算法在独立进程：core 只负责把图取出来（它才握有 graph.lbug）
            #   Louvain（纯 Python）几千节点要跑到秒级，留在 core 会卡住保存请求
            snap = graphdb.graph_snapshot(data)
            return ok(
                _RECO_WORKER.request(
                    "communities",
                    {"nodes": snap["nodes"], "edges": snap["edges"]},
                )
            )
        except Exception as exc:  # noqa: BLE001
            return bad(f"聚类失败：{exc}", 500)

    # ★★ 执行流：某节点所在的调用链（入口 → … → 终点），现算不存库
    m = R_GFLOW.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        if method != "GET":
            return bad("不支持的方法", 405)
        try:
            _graph_ready(p)
            vid = int(body.get("vid") or 0)
            if not vid:
                return bad("缺少 vid")
            return ok(graphdb.flows_of(data, vid))
        except Exception as exc:  # noqa: BLE001
            return bad(f"查询失败：{exc}", 500)

    m = R_GPATH.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        try:
            a = int(body.get("from") or 0)
            b = int(body.get("to") or 0)
            depth = int(body.get("depth") or 10)
        except (TypeError, ValueError):
            return bad("from / to / depth 不合法")
        if not a or not b:
            return bad("需要 from 和 to")
        try:
            _graph_ready(p)
            return ok(graphdb.shortest_path(data, a, b, depth))
        except GraphSyncError as exc:
            return bad(str(exc), 500)
        except Exception as exc:  # noqa: BLE001
            return bad(f"图库查询失败：{exc}", 500)

    # ★ 哪些是人手补的（图上打标）+ 修补历史
    # ★★ AI：配置读写与连通性探测（⛔ key 明文永不出这个进程）
    m = R_AICFG.match(path)
    if m:
        try:
            if method == "GET":
                return ok(_AI_WORKER.request("config_get"))
            if method == "POST":
                # ★ 配置写在 ai.json（不是数据库），worker 自己保会话即可
                return ok(_AI_WORKER.request("config_save", {"patch": body}))
        except Exception as exc:  # noqa: BLE001
            return bad(f"保存失败：{ai.redact(exc)}", 500)
        return bad("不支持的方法", 405)

    # ★★ AI：拉模型列表（前端「模型」下拉用；失败不报错，允许手输）
    m = R_AIMODELS.match(path)
    if m:
        if method != "POST":
            return bad("不支持的方法", 405)
        try:
            return ok(
                _AI_WORKER.request("models", {"provider": str(body.get("provider") or "")})
            )
        except Exception as exc:  # noqa: BLE001
            return bad(f"拉取失败：{ai.redact(exc)}", 500)

    # ★★ 问答历史：一个节点下的一串问答，存成 <data>/qa/<vid>.json
    m = R_PQA.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        try:
            vid = int(body.get("vid") or 0)
            if not vid:
                return bad("缺少 vid")
            # ★ 两份历史：main=问答 tab / challenge=节点浮窗
            scope = str(body.get("scope") or "main")
            if method == "GET":
                return ok(qa.list_items(data, vid, scope))
            if method == "POST":
                return ok(
                    qa.append(
                        data,
                        vid,
                        str(body.get("q") or ""),
                        str(body.get("a") or ""),
                        str(body.get("model") or ""),
                        int(body.get("tokens_in") or 0),
                        int(body.get("tokens_out") or 0),
                        int(body.get("ms") or 0),
                        body.get("usage") if isinstance(body.get("usage"), dict) else None,
                        str(body.get("think") or ""),
                        body.get("trace") if isinstance(body.get("trace"), list) else None,
                        body.get("steps") if isinstance(body.get("steps"), list) else None,
                        scope,
                        str(body.get("id") or ""),  # ★ 前端生成的 id，后端照用
                    )
                )
            if method == "DELETE":
                item_id = str(body.get("id") or "")
                return ok(
                    qa.remove_item(data, vid, item_id, scope) if item_id else qa.clear(data, vid, scope)
                )
            return bad("不支持的方法", 405)
        except qa.QaError as exc:
            return bad(str(exc), 400)
        except Exception as exc:  # noqa: BLE001
            return bad(f"问答历史读写失败：{exc}", 500)

    # ★★ 停止正在进行的 AI 回答（真断 LLM 连接，不是只断浏览器）
    m = R_AICANCEL.match(path)
    if m:
        if method != "POST":
            return bad("不支持的方法", 405)
        token = str(body.get("token") or "")
        if not token:
            return bad("缺少 token")
        # ★ 取消令牌现在在 ai worker 里（LLM 连接/Event 都在那边）
        hit = _AI_WORKER.request("cancel", {"token": token})
        return ok({"cancelled": bool(hit.get("cancelled"))})

    # ★★ 起标题：正文够，不读图（省一截 token）
    m = R_AITITLE.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        if method != "POST":
            return bad("不支持的方法", 405)
        text = str(body.get("body") or "").strip()
        if not text:
            return bad("正文为空")
        # ★ 调 AI（无锁）
        try:
            return ok(
                _AI_WORKER.request(
                    "title", {"body": text, "kind": str(body.get("kind") or "")}
                )
            )
        except Exception as exc:  # noqa: BLE001
            return bad(f"起标题失败：{ai.redact(exc)}", 500)

      # ★★ 学习路径：从候选里挑下一个该学的节点（非流式、结构化输出）
    m = R_AIRECOMMEND.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        if method != "POST":
            return bad("不支持的方法", 405)
        try:
            _graph_ready(p)
            # ★ 候选由后端查图（前端没有图数据）
            # 兼容两种格式：数字 或 {vid,name,summary}
            learned_vids = []
            for it in (body.get("learned") or []):
              v = int(it.get("vid") or 0) if isinstance(it, dict) else int(it or 0)
              if v:
                learned_vids.append(v)
            cur_vid = int(body.get("vid") or 0) or None
            direction = str(body.get("direction") or "down")
            if direction not in ("down", "up"):
                direction = "down"
            if cur_vid is None:
                candidates = graphdb.entry_candidates(data, limit=25)
            else:
                candidates = graphdb.learning_candidates(
                    data, cur_vid, learned_vids, direction=direction, limit=12,
                )
            if not candidates:
                return ok({"vid": None, "reason": "没有更多可学的候选了"})
            vids = [int(c.get("vid") or 0) for c in candidates]
            vids = [v for v in vids if v]

            # 已学节点：前端直接传 {vid,name,summary}，不再查库
            learned: list[dict] = []
            for it in (body.get("learned") or []):
              if isinstance(it, dict):
                learned.append({
                  "vid": int(it.get("vid") or 0),
                  "name": str(it.get("name") or "")[:120],
                  "summary": str(it.get("summary") or "")[:300],
                })
              else:
                learned.append({"vid": int(it or 0), "name": "", "summary": ""})


            # 候选附源码（60 行）
            rich: list[dict] = []
            for c in candidates:
                cc = dict(c)
                rel = str(c.get("rel_path") or "")
                snippet = "(读不到源码)"
                if rel:
                    try:
                        txt = str(snapshot.read(data, rel).get("text") or "")
                        lines = txt.splitlines()
                        start = max(0, int(c.get("line") or 1) - 1)
                        end = int(c.get("line_end") or 0)
                        if end <= start:
                            end = start + 60
                        end = min(end, start + 60, len(lines))
                        if end > start:
                            snippet = "\n".join(lines[start:end])
                    except Exception:
                        pass
                cc["snippet"] = snippet
                rich.append(cc)

            messages = ai.build_recommend_messages(learned, rich)
            text = ai.chat_once(messages, max_tokens=500)
            result = ai.parse_recommend(text, vids)
            # AI 输出格式不稳时重试一次（强调只输出 JSON）
            if result.get("vid") is None and "不是合法 JSON" in str(result.get("reason") or ""):
              retry = messages + [{"role": "user", "content":
                "刚才的回答不是合法 JSON。现在只输出一个 JSON 对象："
                "{\"vid\": 数字, \"reason\": \"一句话\"}。不要任何其它文字，不要代码围栏。"}]
              text2 = ai.chat_once(retry, max_tokens=300)
              result2 = ai.parse_recommend(text2, vids)
              if result2.get("vid") is not None:
                  result = result2
            if result.get("vid") is not None:
                hit = next((c for c in candidates if int(c.get("vid") or 0) == result["vid"]), None)
                if hit:
                    result["name"] = str(hit.get("name") or hit.get("qname") or "")
                    result["qname"] = str(hit.get("qname") or "")
            return ok(result)
        except Exception as exc:  # noqa: BLE001
            return bad(f"推荐失败：{ai.redact(exc)}", 500)

    # ★★ 学习路径：给小结打分（证据锚点 → 固定权重算分）
    m = R_AISCORE.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        if method != "POST":
            return bad("不支持的方法", 405)
        try:
            _graph_ready(p)
            body_text = str(body.get("body") or "").strip()
            if not body_text:
                return bad("小结为空")
            vid = int(body.get("vid") or 0)
            name, snippet = "", "(读不到源码)"
            if vid:
                try:
                    # ★ 按 vid 精确取（⛔ 不拉 2000 个再遍历；
                    #   原代码 .get("nodes") 的键也不存在，导致这里恒空）
                    hit = graphdb.get_code(data, vid)
                    if hit:
                        name = str(hit.get("name") or hit.get("qname") or "")
                        rel = str(hit.get("rel_path") or "")
                        if rel:
                            txt = str(snapshot.read(data, rel).get("text") or "")
                            lines = txt.splitlines()
                            start = max(0, int(hit.get("line") or 1) - 1)
                            end = int(hit.get("line_end") or 0)
                            if end <= start:
                                end = start + 80
                            end = min(end, start + 80, len(lines))
                            if end > start:
                                snippet = "\n".join(lines[start:end])
                except Exception:
                    pass
            messages = ai.build_score_messages(body_text, snippet, name)
            text = ai.chat_once(messages, max_tokens=200)
            return ok(ai.parse_score(text))
        except Exception:
            # AI 失败降级：写了小结就算合格（不阻断学习）
            return ok({"score": 60, "level": "pass", "label": "合格",
                       "comment": "(AI 打分不可用，按写了小结计)", "evidence": {}})

  # ★★ 知识点标注：读节点源码 → AI 列知识点 → 按单位截断 → 存 Code.concepts
    # ★★ 出题结果：纯存取（AI 调用走 /ai/ask/，这里只管 Code.quiz 这个属性）
    m = R_QUIZ.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        vid = int(body.get("vid") or 0)
        if not vid:
            return bad("缺少 vid")
        if method == "GET":
            return ok({"vid": vid, "quiz": graphdb.get_quiz(data, vid)})
        if method == "POST":
            saved = graphdb.set_quiz(data, vid, str(body.get("quiz") or ""))
            return ok({"vid": vid, "saved": bool(saved)})
        return bad("不支持的方法", 405)

    # ★★ 仿写：文件在 `<数据目录>/imitations/0001-main.go`，SQLite 只做索引
    m = R_IMIT.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        # ★★ 数据目录必须取 projectstore 的 `data`（绝对路径）。
        #   ⛔ 不能用 p["dir"]：那是 library.project_dir_name() 生成的**目录名**
        #      （如「我的项目」），拼上 imitations/ 会落到进程工作目录，
        #      磁盘上自然看不到 —— 踩过。
        entry = projectstore.get(m.group(1))
        if not entry:
            return bad("项目不存在", 404)
        data_dir = str(entry["data"])
        imit_ref = str(body.get("ref") or "").strip()

        # ── 读一份内容：GET /imitations/<ref>/
        if method == "GET" and imit_ref:
            row = store.find_imitation(_conn(), imit_ref)
            if not row:
                return bad("仿写不存在", 404)
            ap = os.path.join(data_dir, str(row["rel_path"]).replace("/", os.sep))
            try:
                text = imitation.read(ap)
            except OSError:
                # ⚠ 文件没了（用户手工删了）⇒ 索引该失效，说清楚而不是返回空
                return bad("文件读不到（索引与目录不一致，可重新解析）", 500)
            return ok({**row, "text": text})

        # ── 列表：GET [?vid=]
        if method == "GET":
            vid = int(body.get("vid") or 0)
            return ok({"items": store.imitations_of(_conn(), vid or None)})

        # ── 新建：POST {vid, name, text?}
        if method == "POST" and not imit_ref:
            vid = int(body.get("vid") or 0)
            name = str(body.get("name") or "").strip()
            if not vid:
                return bad("缺少 vid（仿写要挂在某个节点下）")
            if not name:
                return bad("文件名不能为空")
            import secrets
            new_no = store.next_imitation_no(_conn())
            for _ in range(50):
                imit_ref = secrets.token_hex(6)
                if store.find_imitation(_conn(), imit_ref) is None:
                    break
            else:
                raise RuntimeError("无法分配唯一的仿写编号，请重试")
            rel = imitation.rel_path(imit_ref, name)
            ap = os.path.join(data_dir, rel.replace("/", os.sep))
            size = imitation.write(ap, str(body.get("text") or ""))
            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            store.insert_imitation(
                _conn(),
                {
                    "ref": imit_ref,
                    "node_vid": vid,
                    "no": new_no,
                    "name": imitation.safe_file_name(name),
                    "rel_path": rel,
                    "lang": imitation.lang_of(name),
                    "size": size,
                    "created_at": now,
                    "updated_at": now,
                },
            )
            _log("imitation: created", rel, "vid=", vid)
            return ok(store.find_imitation(_conn(), imit_ref))

        # ── 重命名：POST {ref, name}（公开 ref 不变，只换用户文件名/后缀）
        if method == "POST" and imit_ref and body.get("name"):
            row = store.find_imitation(_conn(), imit_ref)
            if not row:
                return bad("仿写不存在", 404)
            new_name = imitation.safe_file_name(str(body.get("name") or ""))
            if new_name == row["name"]:
                return ok(row)
            # ⚠ 同一节点内不允许重名（其他节点可以有同名文件 —— 编号不同）
            siblings = store.imitations_of(_conn(), int(row["node_vid"]))
            if any(
                x["ref"] != imit_ref and str(x["name"]).lower() == new_name.lower()
                for x in siblings
            ):
                return bad(f"已存在同名文件：{new_name}")
            old_rel = str(row["rel_path"])
            new_rel = imitation.rel_path(imit_ref, new_name)
            try:
                imitation.rename(
                    os.path.join(data_dir, old_rel.replace("/", os.sep)),
                    os.path.join(data_dir, new_rel.replace("/", os.sep)),
                )
            except OSError as exc:
                return bad(f"改名失败：{exc}", 500)
            store.update_imitation(
                _conn(), imit_ref,
                name=new_name,
                rel_path=new_rel,
                lang=imitation.lang_of(new_name),
                updated_at=time.strftime("%Y-%m-%dT%H:%M:%S"),
            )
            _log("imitation: renamed", old_rel, "->", new_rel)
            return ok(store.find_imitation(_conn(), imit_ref))

        # ── 保存：POST /imitations/<ref>/ {text}
        if method == "POST":
            row = store.find_imitation(_conn(), imit_ref)
            if not row:
                return bad("仿写不存在", 404)
            ap = os.path.join(data_dir, str(row["rel_path"]).replace("/", os.sep))
            size = imitation.write(ap, str(body.get("text") or ""))
            store.update_imitation(
                _conn(), imit_ref,
                size=size, updated_at=time.strftime("%Y-%m-%dT%H:%M:%S"),
            )
            return ok({"ref": imit_ref, "saved": True, "size": size})

        # ── 删除：DELETE /imitations/<ref>/
        if method == "DELETE":
            row = store.find_imitation(_conn(), imit_ref)
            if row:
                imitation.delete(
                    os.path.join(data_dir, str(row["rel_path"]).replace("/", os.sep))
                )
                store.delete_imitation(_conn(), imit_ref)
                _log("imitation: deleted", row.get("rel_path"))
            return ok({"ref": imit_ref, "deleted": True})

        return bad("不支持的方法", 405)

    m = R_CONCEPTS.match(path)
    if m:
      p = _project(m.group(1))
      data = p["data"] if p else ""
      if not p:
        return bad("项目不存在", 404)
      vid = int(body.get("vid") or 0)
      if not vid:
        return bad("缺少 vid")
      # GET 直接读已有标注
      if method == "GET":
        return ok({"vid": vid, "concepts": graphdb.get_concepts(data, vid)})
      if method != "POST":
        return bad("不支持的方法", 405)
      try:
        _graph_ready(p)
        # ★ 按 vid 精确取节点 + 读源码（⛔ 不拉全量再遍历）
        snippet = "(读不到源码)"
        name = ""
        hit = graphdb.get_code(data, vid)
        if hit:
          name = str(hit.get("name") or hit.get("qname") or "")
          rel = str(hit.get("rel_path") or "")
          if rel:
            txt = str(snapshot.read(data, rel).get("text") or "")
            ls = txt.splitlines()
            st = max(0, int(hit.get("line") or 1) - 1)
            en = int(hit.get("line_end") or 0)
            if en <= st: en = st + 80
            en = min(en, st + 80, len(ls))
            if en > st: snippet = "\n".join(ls[st:en])
        messages = build_concepts_messages(snippet, name)
        # ★ 120 太小：推理模型的思考也算在 max_tokens 里，
        #   思考完就没额度输出正文 ⇒ concepts 恒为空（2026-11-29 实测）
        raw = ai.chat_once(messages, max_tokens=800)
        # ★★ 先截断（按知识点为单位，不切半截），再存
        concepts = clean_concepts(raw)
        saved = graphdb.set_concepts(data, vid, concepts)
        # ★ 诊断：AI 原始输出 / 清理后 / 存库结果（查「点了标注没显示」用）
        try:
            _log(f"[CONCEPTS] vid={vid} name={name!r} raw={str(raw)[:200]!r} "
                 f"clean={concepts!r} saved={saved} snippetLen={len(snippet)}")
        except Exception:
            pass
        return ok(
            {
                "vid": vid,
                "concepts": concepts,
                "saved": saved,
                # ★ 诊断用：AI 原始输出（前端忽略，DevTools 里能看到为什么空）
                "raw": str(raw or "")[:200],
            }
        )
      except Exception as exc:  # noqa: BLE001
        return bad(f"知识点标注失败：{ai.redact(exc)}", 500)


      # ★★ 行内补全（非流式）：短文本，一次返回
    m = R_AICOMPLETE.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        if method != "POST":
            return bad("不支持的方法", 405)
        try:
            _graph_ready(p)
            vid = int(body.get("vid") or 0)
            if not vid:
                return bad("缺少 vid")
            before = str(body.get("before") or "")
            if not before.strip():
                return bad("还没有可续写的内容")
            # 上下文由 core 查好（worker 不碰库），再交给 AI 进程
            node = graphdb.get_code(data, vid)
            if not node:
                return bad("节点不存在", 404)
            snippet, lang, up, down, _samples = _node_context(p, node)
            ctx = {
                "node": node,
                "snippet": snippet,
                "lang": lang,
                "up": up,
                "down": down,
                "doc": str(body.get("doc") or ""),
                "before": before,
                "kind": str(body.get("kind") or ""),
            }
        except Exception as exc:  # noqa: BLE001
            return bad(f"补全失败：{ai.redact(exc)}", 500)

        # ★ 锁外：等 LLM 1-3 秒，期间别的请求照常处理
        try:
            return ok(_AI_WORKER.request("complete", ctx))
        except Exception as exc:  # noqa: BLE001
            return bad(f"补全失败：{ai.redact(exc)}", 500)

    # ★★ AI：连通性测试（本地会提示 ollama serve）
    m = R_AIPROBE.match(path)
    if m:
        if method != "POST":
            return bad("不支持的方法", 405)
        try:
            return ok(
                _AI_WORKER.request("probe", {"provider": str(body.get("provider") or "")})
            )
        except Exception as exc:  # noqa: BLE001
            return bad(f"探测失败：{ai.redact(exc)}", 500)



    # ★ 某节点的出入边（改图面板用）
    m = R_EDGES.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        vid = int(body.get("vid") or 0)
        if not vid:
            return bad("缺少 vid")
        return ok(graphdb.edges_of(data, vid))

    # ★ 某节点的字段（结构体/类成员）—— 只给详情面板用，⛔ 不进图
    m = R_FIELDS.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        vid = int(body.get("vid") or 0)
        return ok({"vid": vid, "items": store.fields_of(_conn(), vid)})

    m = R_NODES.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        limit = min(int(body.get("limit") or 500), 20000)
        offset = int(body.get("offset") or 0)
        try:
            _graph_ready(p)
            return ok(graphdb.nodes(data, limit, offset))
        except GraphSyncError as exc:
            return bad(str(exc), 500)
        except Exception as exc:  # noqa: BLE001
            return bad(f"图库查询失败：{exc}", 500)

    # ------------------------------------------------ 笔记
    # ★★ 失锚笔记：让用户自己扫、自己重挂（不靠系统猜）
    m = R_PORPHANS.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)
        if method != "GET":
            return bad("不支持的方法", 405)
        try:
            items = _orphan_notes(p)
        except Exception as exc:  # noqa: BLE001
            return bad(f"扫描失败：{exc}", 500)
        return ok({"items": items, "total": len(items)})

    m = R_PNOTES.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            return bad("项目不存在", 404)

        if method == "GET":
            nv = body.get("node_vid") or body.get("node_id")
            kind = (body.get("kind") or "").strip()
            items = _fill_note_nodes(
                store.notes_of(_conn(), int(nv) if nv else None), data
            )
            if kind:
                items = [n for n in items if n["kind"] == kind]
            # ★ 卡片盒的链（全局 links.json）：parent / 引用 / 子代
            infos = links.all_info()
            for n in items:
                n["card_id"] = links.note_id(p["ref"], n["ref"])
                li = infos.get(n["card_id"]) or {}
                n["parent"] = li.get("parent")
                n["links"] = li.get("links") or []
                n["children"] = li.get("children") or []
            return ok({"items": items, "total": len(items)})

        if method == "POST":
            # ★★★ **解析没成功就不许写**（所有者 2026-10-29）——
            #   图不完整时的笔记会挂在不存在的锚点上，等于白写
            st = projectstore.parse_state_of(p["ref"])
            pstate, perr = st["state"], st["error"]
            if pstate != "ok":
                return 409, {
                    "ok": False,
                    "code": "parse_not_ok",
                    "error": (
                        "这个项目还没解析成功，先修好图再写笔记"
                        + (f"：{perr}" if perr else "")
                    ),
                }
            node_vid = int(body.get("node_vid") or 0)
            node = graphdb.get_code(data, node_vid)
            if node is None:
                return bad("必须指定 node_vid（笔记挂在哪个节点下）")
            text = str(body.get("body") or "")
            # ★★ 允许空正文（所有者 2026-12-02）：
            #   侧栏「新建小结」是**先建空文件、再进编辑器写** ——
            #   和仿写（新建空文件）保持同一套保存逻辑：
            #   分配编号 → 定文件位置 → 写文件 → 写索引，只是目录不同。
            #   ⛔ 之前用「正文不能为空」挡住，导致笔记和仿写两套流程。

            # ★★ 新口径（所有者 2026-12-05）：
            #   ref = 12 位十六进制；文件名 = `<ref>.md`。
            #   ⛔ 平铺目录里不再暴露 `0007-标题.md` 这种顺序号/笔记名。
            #   `no` 只留在数据库/front matter，给软件界面显示 №007。
            import secrets

            no = store.next_no(_conn())
            for _ in range(50):
                ref = secrets.token_hex(6)      # 12 位十六进制
                rel = f"notes/{ref}.md"
                # ★ note 表是唯一凭证：DB 没记录 ⇒ 即使磁盘有孤儿文件也当作不存在
                if store.find_note(_conn(), ref) is None:
                    break
            else:
                raise RuntimeError("无法分配唯一的笔记编号，请重试")
            abs_path = os.path.join(data, rel)

            meta = {
              "no": no,
              # ★ ref 也写进文件：否则索引重建后 ref 会变（URL 全失效）
              "ref": ref,
              "kind": str(body.get("kind") or "flash"),
              "node": node["name"] or "",
              "anchor": f"{node['rel_path']}:{node['line']}" if node["rel_path"] else "",
              # ★ 名字留空 ⇒ 从正文推（`D112`）；用户写了就用用户的
              "title": (
                  str(body.get("title") or "").strip()
                  or autotitle.auto_title(text)
                  or "未命名"      # 空正文 + 没给标题（侧栏新建时就是这种）
              ),
              "time": time.strftime("%Y-%m-%dT%H:%M:%S"),
              # ⚠ 原先是 p["dir"]（目录名，已废弃）⇒ 改用项目名，人读更有意义
              "project": str(p["name"] or ""),
              "node_vid": node_vid,
              # ★ 来源：AI 草稿必须能跟手写区分开（写作进度要排除它）
              "origin": _note_origin(body.get("origin")),
            }
            # ★ 先写文件（真相），再写索引 —— 顺序不能反
            notefile.write_file(abs_path, meta, text)
            st = os.stat(abs_path)
            # ★ 深入：新卡挂到父卡下（全局 links.json）；参见不产生新卡
            parent = str(body.get("parent") or "").strip() or None
            try:
                links.set_parent(links.note_id(p["ref"], ref), parent)
            except links.LinkError:
                # 坏 id 不该让笔记保存失败：先落盘，链以后再连
                pass
            store.fts_sync(_conn(), ref, meta["title"], text)
            store.insert_note(
                _conn(),
                {
                    "ref": ref,
                    "node_vid": node_vid,
                    "kind": meta["kind"],
                    "no": no,
                    "title": meta["title"],
                    "rel_path": rel,
                    "mtime": st.st_mtime,
                    "size": st.st_size,
                    "created_at": meta["time"],
                    "origin": meta["origin"],
                },
            )
            # ★ 同步统计缓存（列表要用）
            try:
                projectstore.set_counts(
                    p["ref"], note_count=store.note_count(_conn())
                )
            except Exception:  # noqa: BLE001
                pass
            return ok({"note": {**store.find_note(_conn(), ref), "node_name": node["name"]}})

    m = R_NOTE.match(path)
    if m:
        ref = m.group(1)
        # ★★ 链路要求：单篇笔记必须带明确 projectRef。
        #   node-scoped URL 会归一化出 body["project"]；⛔ 不再遍历所有项目库。
        hint = str(body.get("project") or "").strip()
        if not hint:
            return bad("缺少 projectRef，不能定位笔记", 400)
        entry = projectstore.get(hint)
        if entry is None:
            return bad("项目不存在", 404)
        try:
            _activate(entry)
        except Exception as exc:  # noqa: BLE001
            return bad(f"项目库无法打开：{exc}", 500)
        note = store.find_note(_conn(), ref)
        if note is None:
            return bad("笔记不存在", 404)
        owner = entry
        _fill_note_nodes([note], owner["data"])
        abs_path = os.path.join(owner["data"], note["rel_path"])

        if method == "GET":
            meta, text = notefile.read_file(abs_path) if os.path.exists(abs_path) else ({}, "")
            return ok({"note": note, "body": text, "meta": meta})

        if method == "PATCH":
            meta, text = notefile.read_file(abs_path)
            if "body" in body:
                text = str(body.get("body") or "")
            # ★ `title` 传空串 = **回到自动**（`D124`），⛔ 不是变成空标题
            if "title" in body:
                t = str(body.get("title") or "").strip()
                meta["title"] = t or autotitle.auto_title(text)
            for k in ("kind",):
                if k in body:
                    meta[k] = str(body.get(k) or "")
            # ★ 来源可改：AI 草稿改完确认后可以升成 ai-edited
            if "origin" in body:
                meta["origin"] = _note_origin(body.get("origin"))
            # ★ 改锚点：自动挂靠挂错了，用户手工改到另一个节点（传 0 = 解除锚定）
            if "node_vid" in body:
                new_vid = int(body.get("node_vid") or 0)
                target = graphdb.get_code(owner["data"], new_vid) if new_vid else None
                if new_vid and target is None:
                    return bad("目标节点不存在")
                meta["node_vid"] = new_vid
                meta["node"] = (target or {}).get("name") or ""
                meta["anchor"] = (
                    f"{(target or {}).get('rel_path') or ''}:"
                    f"{(target or {}).get('line') or 0}"
                    if target
                    else ""
                )
            notefile.write_file(abs_path, meta, text)
            st = os.stat(abs_path)
            upd = {"mtime": st.st_mtime, "size": st.st_size}
            if "title" in body:
                upd["title"] = meta.get("title") or ""
            if "kind" in body:
                upd["kind"] = str(body.get("kind") or "")
            if "node_vid" in body:
                upd["node_vid"] = int(meta.get("node_vid") or 0)
            if "origin" in body:
                upd["origin"] = meta["origin"]
            store.update_note(_conn(), ref, **upd)
            if "body" in body:
                try:
                    meta2, text2 = notefile.read_file(abs_path)
                    store.fts_sync(_conn(), ref, str(meta2.get("title") or ""), text2)
                except OSError:
                    pass
            return ok({"note": _fill_note_nodes([store.find_note(_conn(), ref)], owner["data"])[0]})

        if method == "DELETE":
            # ★ 删除 = 移到 trash/（可恢复），不是抹掉
            #   （磁盘 IO 走 db worker，⛔ core 不直接碰文件）
            notefile.to_trash(owner["data"], note["rel_path"])
            # ★★ 删卡不删链：子卡接到父卡上，指向它的参见一并清掉
            if owner and owner.get("ref"):
                try:
                    links.on_delete(links.note_id(owner["ref"], ref))
                except links.LinkError:
                    pass
            store.delete_note(_conn(), ref)
            store.fts_remove(_conn(), ref)
            # ★ 同步统计缓存
            try:
                if owner and owner.get("ref"):
                    projectstore.set_counts(
                        owner["ref"], note_count=store.note_count(_conn())
                    )
            except Exception:  # noqa: BLE001
                pass
            return ok({"deleted": ref})

    return bad(f"未实现：{method} {path}", 404)


# ---------------------------------------------------------------- 主循环
# ---------------------------------------------------------------- 主循环

# ---------------------------------------------------------------- 流式
# ★★ 流式协议（与一次性响应并存，靠路径区分）：
#   同一 id 发多条消息，最后一条是 closed
#     {"id":7,"event":"delta","text":"..."}
#     {"id":7,"event":"usage","in":820,"out":156}
#     {"id":7,"event":"error","message":"..."}
#     {"id":7,"event":"closed"}
#   ⚠ 为什么不用「一次返回后前端自己切」：模型要 3-10 秒才出完，
#     不流式的话界面会像卡死。




def _is_stream(path: str) -> bool:
    return (
        path.startswith("/api/ai/stream")
        or bool(R_AIASK.match(path))
    )


def _node_context(project, node: dict) -> tuple[str, str, list, list, list]:
    """收集一个节点的 AI 上下文：(源码片段, 语言, 上游, 下游, 作者小结样例)。

    ★ 所有者原话（2026-11-18）：
      「是不是上下文传多了？选中节点附近的节点信息都传过去了，有必要吗？
        ai可以调工具，自己决定读什么的，很多我传过去的信息，可能都没有用。」

    ⇒ 只给**当前节点的源码**（≤120 行）。上下游签名、别人的笔记一律不发：
      模型需要时用 list_neighbors / read_file 自己读，比我们猜「它可能需要」
      更准，也省 token。

    ⚠ 为什么连「签名」也不给：签名的信息量极低（只有一个名字 + 参数类型），
      而它占的位置会挤掉真正有用的东西；要看名字，一次 list_neighbors 就够了。
    """
    lang = ""
    snippet = "（源码读不到）"
    try:
        f = snapshot.read(project["data"], node["rel_path"])
        lang = str(f.get("lang") or "")
        all_lines = str(f.get("text") or "").splitlines()
        start = max(0, int(node["line"] or 1) - 1)
        end_line = int(node["line_end"] or 0)
        end = end_line if end_line > start else start + 60
        end = min(end, start + 120, len(all_lines))
        if end > start:
            snippet = "\n".join(all_lines[start:end])
    except Exception:  # noqa: BLE001 —— 读不到也要能生成（只是质量差些）
        pass

    return snippet, lang, [], [], []


# ---------------------------------------------------------------- 只读工具
# ★ 所有者原话（2026-11-17 / 11-18）：
#   「阅读工具调用是要的，这样ai才能准确，不过，调用轮数要有限制」
#   「你要写个工具，传某个节点下的笔记或白板这些，还有一根搜索工具给ai，
#     这样ai才能更方便地找到信息」
# ⛔ 全部只读：不写文件、不改图、不执行代码。















def _learned_notes(project, pack: dict, vid: int) -> list[dict]:
    """找出「用户之前在附近写过的笔记」，供复习式提问使用。

    ★ 引用**原话**（正文前 200 字），⛔ 不含 ai-draft（那不是用户自己的理解）。
    ★ 关系只描述图上能指出的三种：它调用了 / 被它调用 / 同一片代码。
    """
    down = {int(x["vid"]): str(x.get("name") or "") for x in (pack.get("downstream") or [])}
    up = {int(x["vid"]): str(x.get("name") or "") for x in (pack.get("upstream") or [])}
    vids = [int(vid), *down.keys(), *up.keys()]
    try:
        rows = store.notes_at_vids(_conn(), vids)
    except Exception:  # noqa: BLE001
        return []

    now = datetime.datetime.now()
    out: list[dict] = []
    for r in rows:
        if str(r.get("origin") or "human") == "ai-draft":
            continue
        nv = int(r.get("node_vid") or 0)
        if nv in down:
            rel = f"它调用了 {down[nv]}"
        elif nv in up:
            rel = f"{up[nv]} 调用了它"
        elif nv == int(vid):
            rel = "就是这个节点"
        else:
            rel = "同一片代码"

        body = ""
        try:
            _meta, txt = notefile.read_file(os.path.join(project["data"], str(r.get("rel_path") or "")))
            body = " ".join(str(txt or "").split())[:200]
        except Exception:  # noqa: BLE001
            body = ""
        if not body:
            continue

        age = -1
        try:
            dt = datetime.datetime.fromisoformat(str(r.get("created_at")))
            age = max(0, (now - dt).days)
        except Exception:  # noqa: BLE001
            age = -1

        out.append(
            {
                "name": str(r.get("title") or "") or "（无标题）",
                "kind_label": ai.KIND_LABELS.get(str(r.get("kind") or ""), "笔记"),
                "age_days": age,
                "text": body,
                "relation": rel,
                "_k": (0 if rel != "同一片代码" else 1, age if age >= 0 else 999),
            }
        )

    out.sort(key=lambda x: x["_k"])
    for x in out:
        x.pop("_k", None)
    return out[:3]







def _complete(project, vid: int, before: str, doc: str, kind: str = "") -> dict:
    """行内补全：给「作者正在写的半句」续写十几到三十个字。

    ★ 上下文 = 节点源码/邻居 + **这篇笔记已写的内容**（学语气）+ 光标前半句。
    ★ 非流式：这么短的文本流式反而闪，一次性返回更干净。
    ⛔ 不写库、不改任何状态，纯粹是给作者的一个提示。
    """
    node = graphdb.get_code(project["data"], vid)
    if not node:
        raise ValueError("节点不存在")
    snippet, lang, up, down, _samples = _node_context(project, node)
    messages = ai.build_complete_messages(node, snippet, lang, up, down, doc, before, kind)
    # ★ 生成允许它写够，但只回「一眼能看完」的开头（十几个字）
    # ★ after=作者已写的尾部：模型常把它抄一遍，由 brief 剥掉
    return {
        "text": ai.brief(ai.chat_once(messages, max_tokens=60), after=before[-30:])
    }


def _stream_events(method: str, path: str, body) -> "object":
    """流式端点的事件生成器（目前只有回显，用于验证三层链路）。"""
    body = body if isinstance(body, dict) else {}

    m = R_AIASK.match(path)
    if m:
        p = _project(m.group(1))
        data = p["data"] if p else ""
        if not p:
            raise ValueError("项目不存在")
        vid = int(body.get("vid") or 0)
        if not vid:
            raise ValueError("缺少 vid")
        # ★★ 上下文由 core 组装（core 有 IO 授权）；AI 进程不查库。
        system = str(body.get("system") or "ask")
        messages = build_ask_context(
            p, vid, str(body.get("question") or ""), system=system
        )

        # ★ 工具执行器放在 core：AI 只发 tool_call，core 执行后回 tool_result。
        #   ⚠ tools.py 里少数函数用 context.conn() ⇒ 先绑当前线程连接哨兵。
        _ai_context.bind_conn(_conn())
        tool_exec = _make_tool_executor(p)

        # ★★ LLM 流式在 ai worker 里跑；core 只转发事件 + 中转工具结果。
        for evt in _AI_WORKER.stream(
            "chat", {"messages": messages}, timeout=190
        ):
            if evt.get("event") == "tool_call":
                call_id = str(evt.get("tool_call_id") or "")
                name = str(evt.get("name") or "")
                args = evt.get("args") or {}
                try:
                    result = tool_exec(name, args if isinstance(args, dict) else {})
                    reply = {"tool_call_id": call_id, "result": str(result)}
                except Exception as exc:  # noqa: BLE001
                    reply = {"tool_call_id": call_id, "error": str(exc)}
                _AI_WORKER.request("tool_result", reply)
                # tool_call 是内部事件，不发给前端
                continue
            yield evt
        return

    if R_AISTREAM.match(path):
        text = str(body.get("text") or "流式回显：边车 → 主进程 → 前端")
        # 按 4 字一块吐，模拟模型逐字输出
        for i in range(0, len(text), 4):
            yield {"event": "delta", "text": text[i : i + 4]}
        yield {"event": "usage", "in": 0, "out": len(text)}
        return

    raise ValueError(f"不是流式路由：{path}")


# ★★ stdout 是全进程唯一的协议通道，必须串行写（否则两行 JSON 交错）。
#
# ⛔ 不能直接用锁包住 sys.stdout.write()：管道缓冲区满时 write 会阻塞，
#   锁就一直被流式线程占着 —— 主循环的响应也进不来（实测 ping 卡 1 秒）。
# ⇒ 改成单写者线程：调用方只往队列里放对象（永不阻塞），
#   真正的 write/flush 由一个专门的线程做，它阻塞也只挡自己。
_out_queue: "queue.Queue[dict]" = queue.Queue()

# ★★ 流式问答并发上限：每点一次就起一个线程，⛔ 不能无限开。
#   上限 4：超出的请求**在主循环排队**（背压），而不是堆一堆线程
#   —— 每个线程还会经 db worker 的串行队列查图，开太多只是一起堵。
_STREAM_SLOTS = threading.BoundedSemaphore(4)

# ★★ 源码冻结扫描的「用户主动中断」（个人版不需要时间超时）
#   key = 项目 ref；value = Event。取消请求只 set event，不碰 db worker。
_SCAN_CANCELS: dict[str, threading.Event] = {}
_SCAN_LOCK = threading.Lock()


def _stdout_writer() -> None:
    while True:
        obj = _out_queue.get()
        try:
            sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except Exception:  # noqa: BLE001 —— 壳断了就别让写线程炸掉
            pass


def _write_json(obj: dict) -> None:
    _out_queue.put(obj)


def _run_stream(rid, method: str, path: str, body) -> None:
    """把生成器的事件逐条写到 stdout；⛔ 任何异常都转成 error 事件，不带 key。"""

    def emit(obj: dict) -> None:
        _write_json({"id": rid, **obj})

    try:
        for evt in _stream_events(method, path, body):
            emit(evt)
    except Exception as exc:  # noqa: BLE001 —— 流式里不能把半截连接留着
        emit({"event": "error", "message": ai.redact(f"{type(exc).__name__}: {exc}")})
    emit({"event": "closed"})


# ---------------------------------------------------------------- 主循环


def main() -> None:
    # ★★ 打包后靠 exe 自调用启动 worker（⛔ 不用 multiprocessing，避开 freeze_support）
    #   `Astrolabe.exe --worker=ai` ⇒ 本进程变成 AI worker
    for arg in sys.argv[1:]:
        if arg.startswith("--worker="):
            import importlib

            name = arg.split("=", 1)[1].strip()
            mod = importlib.import_module(f"workers.{name}_worker")
            mod.main()
            return

    # ★ 强制 utf-8：Windows 控制台默认 cp936，中文会乱码
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")

    init()

    # ★ 唯一的 stdout 写者（见 _stdout_writer 的说明）
    threading.Thread(target=_stdout_writer, daemon=True, name="stdout-writer").start()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            print("[sidecar] 坏 JSON：%r" % line[:200], file=sys.stderr, flush=True)
            continue

        rid = req.get("id")
        method = str(req.get("method") or "GET")
        path = str(req.get("path") or "/")
        if _is_stream(path):
            # ★★ 流式问答最长 180 秒：⛔ 绝不能在主循环里同步跑完，
            #   否则这段时间 core 读不到下一条 stdin ——
            #   「边问边写」时连补全请求都转发不出去（原始体验问题）。
            #   放到独立线程里，主循环继续读、继续调度。
            # ★ 先占一个槽位：满了就在主循环排队（有意的背压，
            #   让同时最多 4 个流线程，⛔ 不无限开）
            _STREAM_SLOTS.acquire()

            def _stream_thread(_rid=rid, _method=method, _path=path, _body=req.get("body")):
                try:
                    _run_stream(_rid, _method, _path, _body)
                except Exception as exc:  # noqa: BLE001 —— 兜底，别让线程死掉
                    _write_json(
                        {
                            "id": _rid,
                            "event": "error",
                            "message": ai.redact(str(exc)),
                        }
                    )
                finally:
                    _STREAM_SLOTS.release()   # ★ 不管成功/失败都还槽位

            threading.Thread(
                target=_stream_thread, daemon=True, name=f"stream-{rid}"
            ).start()
            continue

        # ★★ 非流式请求也丢线程池：主循环立刻回去读下一条 stdin。
        #   之前同步等 handle（complete 1-3 秒）⇒ 期间保存请求进不来 ⇒ 界面卡死。
        def _run_regular(
            _rid=rid, _method=method, _path=path, _body=req.get("body")
        ) -> None:
            try:
                # ★ 所有请求真正并行（项目 data_dir 显式传参 ⇒ 无全局 ROOT）
                status, payload = _handle_no_lock(_method, _path, _body)
            except Exception as exc:  # noqa: BLE001 —— 边车不能因为一个请求死掉
                status, payload = 500, {
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                }
            _write_json({"id": _rid, "status": status, "body": payload})

        _REQ_POOL.submit(_run_regular)


if __name__ == "__main__":
    main()
