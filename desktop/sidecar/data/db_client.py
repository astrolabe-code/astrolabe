#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★★ **数据访问接口**（core → db worker，唯一通道）

所有者（2026-12-02）：「不要切换了，直接按五个分类做，**不要代理层，直接对接**。」

所以这里没有：

· ❌ 模式开关（不再有 local / ipc 两种行为）
· ❌ `__getattr__` 动态代理（看不出有哪些能力，打错名字要到运行时才炸）

只有：

· ✅ 每个数据函数一个**显式方法**，方法体就是一次 IPC 调用
· ✅ 连接用哨兵字符串（core 不持有数据库）

```
core ──store.find_note(...)──▶ 一次 IPC ──▶ db worker（唯一持有数据库）
```

⚠ 数据文件（`notes/` `imitations/`）也由 db worker 读写 ——
  它们和 SQLite 是一份数据的两面，分开会让崩溃恢复变复杂。
"""

from __future__ import annotations

import sqlite3

# 异常类型只 import 类，不触发任何数据访问（模块级只有类的定义）
from notes.links import LinkError as _LinkError
from notes.source import SourceError as _SourceError
from notes.qa import QaError as _QaError

#: 与 db_worker 约定的连接哨兵（core 侧没有真连接）
CONN = "$db:conn"

_worker = None


def _db_worker():
    """懒启动 db worker（第一次调用时才 spawn）"""
    global _worker
    if _worker is None:
        from workers import worker_host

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


#: 跨进程异常还原表（名字 → 类）
_ERRORS = {
    "LinkError": _LinkError,
    "SourceError": _SourceError,
    "QaError": _QaError,
}


def _encode(value):
    """参数编码：`sqlite3.Connection` 换成哨兵，其余原样（Row / tuple 也转干净）。"""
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


def _normalize(value):
    """返回值统一成 dict / list / 标量（`Row` 不能跨进程）。"""
    if isinstance(value, sqlite3.Row):
        return {k: _normalize(value[k]) for k in value.keys()}
    if isinstance(value, dict):
        return {str(k): _normalize(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_normalize(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return [_normalize(v) for v in value]
    return value


#: 最后一次 connect 的数据目录 —— worker 崩溃重启后靠它自动重连
_last_dir: str | None = None


def _call(module: str, fn: str, args: tuple, kwargs: dict):
    """一次数据调用的**唯一**出口。"""
    global _last_dir

    if module == "store" and fn == "connect" and args:
        _last_dir = str(args[0])

    payload = {
        "target": f"{module}.{fn}",
        "args": [_encode(a) for a in args],
        "kwargs": {str(k): _encode(v) for k, v in kwargs.items()},
    }

    def run():
        return _db_worker().request("call", payload)

    try:
        res = run()
    except Exception as exc:  # noqa: BLE001
        msg = str(exc)
        # ★★ worker 崩溃重启过 ⇒ 它不记得连过哪个库。
        #   这里自动重连再重试一次，⛔ 不让用户看到「还没连接数据库」这种内部错误。
        if _last_dir and "还没连接数据库" in msg:
            _db_worker().request(
                "call", {"target": "store.connect", "args": [_last_dir], "kwargs": {}}
            )
            res = run()
        else:
            # 业务异常按名字还原（`except links.LinkError` 才能生效）
            etype = getattr(exc, "error_type", None)
            cls = _ERRORS.get(str(etype or ""))
            if cls is not None:
                raise cls(msg) from None
            raise
    return _normalize(res.get("value"))


def stream_call(module: str, fn: str, args: tuple = (), kwargs: dict | None = None,
                timeout: float | None = None):
    """流式调用 db worker 的 streaming op（目前只给 snapshot.scan_start 用）。

    ⚠ 使用**同一个** db worker 实例（_db_worker()），不是另起进程。
    """
    payload = {
        "target": f"{module}.{fn}",
        "args": [_encode(a) for a in args],
        "kwargs": {str(k): _encode(v) for k, v in (kwargs or {}).items()},
    }
    return _db_worker().stream("stream_call", payload, timeout=timeout)


def preview_scan(path: str, limit: int = 200000) -> dict:
    """建项目前预览目录：core 只发路径，真正遍历在 IO worker。"""
    return _db_worker().request(
        "fs_preview", {"path": str(path or ""), "limit": int(limit or 200000)}
    )


def cancel_scan(scan_id: str) -> dict:
    """★ 取消 IO worker 里的源码扫描（不拿 DB 锁，专门给扫描期间用）。"""
    return _db_worker().request("scan_cancel", {"scan_id": str(scan_id or "")})


class GstoreAPI:
    """`gstore`（全局库：项目清单）的跨进程接口。

    ★ 项目清单是**软件的系统状态**，只存在程序数据目录，
      ⛔ 不在每个源码目录的 index.db 里各存一份。
    """

    def find_by_root(self, *args, **kwargs):
        return _call("gstore", "find_by_root", args, kwargs)

    def find_project(self, *args, **kwargs):
        return _call("gstore", "find_project", args, kwargs)

    def get(self, *args, **kwargs):
        return _call("gstore", "get", args, kwargs)

    def list_all(self, *args, **kwargs):
        return _call("gstore", "list_all", args, kwargs)

    def parse_state_of(self, *args, **kwargs):
        return _call("gstore", "parse_state_of", args, kwargs)

    def path(self, *args, **kwargs):
        return _call("gstore", "path", args, kwargs)

    def remove(self, *args, **kwargs):
        return _call("gstore", "remove", args, kwargs)

    def set_parse_state(self, *args, **kwargs):
        return _call("gstore", "set_parse_state", args, kwargs)

    def set_counts(self, *args, **kwargs):
        return _call("gstore", "set_counts", args, kwargs)

    def unique_name(self, *args, **kwargs):
        return _call("gstore", "unique_name", args, kwargs)

    def new_ref(self, *args, **kwargs):
        return _call("gstore", "new_ref", args, kwargs)

    def create(self, *args, **kwargs):
        return _call("gstore", "create", args, kwargs)

    def upsert(self, *args, **kwargs):
        return _call("gstore", "upsert", args, kwargs)


class QaAPI:
    """`qa` 问答历史（JSON 文件）的跨进程接口。"""

    QaError = _QaError        # ★ 让 core 的 except qa.QaError 继续可用

    def list_items(self, *args, **kwargs):
        return _call("qa", "list_items", args, kwargs)

    def append(self, *args, **kwargs):
        return _call("qa", "append", args, kwargs)

    def remove_item(self, *args, **kwargs):
        return _call("qa", "remove_item", args, kwargs)

    def clear(self, *args, **kwargs):
        return _call("qa", "clear", args, kwargs)


class SnapshotAPI:
    """`snapshot` 源码快照库的跨进程接口。

    ⚠ 源码冻结在这里，学习过程**只读它**，⛔ 不碰磁盘。
    """

    def connect(self, *args, **kwargs):
        return _call("snapshot", "connect", args, kwargs)

    def db_path(self, *args, **kwargs):
        return _call("snapshot", "db_path", args, kwargs)

    def disconnect(self, *args, **kwargs):
        return _call("snapshot", "disconnect", args, kwargs)

    def meta(self, *args, **kwargs):
        return _call("snapshot", "meta", args, kwargs)

    def read(self, *args, **kwargs):
        return _call("snapshot", "read", args, kwargs)

    def search(self, *args, **kwargs):
        return _call("snapshot", "search", args, kwargs)

    def text_of(self, *args, **kwargs):
        return _call("snapshot", "text_of", args, kwargs)

    def tree(self, *args, **kwargs):
        return _call("snapshot", "tree", args, kwargs)

    def export(self, *args, **kwargs):
        return _call("snapshot", "export", args, kwargs)


    def list_paths(self, *args, **kwargs):
        return _call("snapshot", "list_paths", args, kwargs)


    def read_text(self, *args, **kwargs):
        return _call("snapshot", "read_text", args, kwargs)

    def begin(self, *args, **kwargs):
        return _call("snapshot", "begin", args, kwargs)

    def write_batch(self, *args, **kwargs):
        return _call("snapshot", "write_batch", args, kwargs)

    def commit(self, *args, **kwargs):
        return _call("snapshot", "commit", args, kwargs)

    def rollback(self, *args, **kwargs):
        return _call("snapshot", "rollback", args, kwargs)


    def read_text_batch(self, *args, **kwargs):
        return _call("snapshot", "read_text_batch", args, kwargs)



class StoreAPI:
    """`store` 的跨进程接口（每个方法 = 一次 IPC 调用）。

    ⚠ 逐个写明，不用 `__getattr__` 动态转发 ——
      动态转发看不出有哪些能力，打错名字要到运行时才炸。
    """

    def all_note_count(self, *args, **kwargs):
        return _call("store", "all_note_count", args, kwargs)

    def connect(self, *args, **kwargs):
        return _call("store", "connect", args, kwargs)

    def create_blank_project(self, *args, **kwargs):
        return _call("store", "create_blank_project", args, kwargs)

    def curate_history(self, *args, **kwargs):
        return _call("store", "curate_history", args, kwargs)

    def boards_of(self, *args, **kwargs):
        return _call("store", "boards_of", args, kwargs)

    def delete_board(self, *args, **kwargs):
        return _call("store", "delete_board", args, kwargs)

    def delete_imitation(self, *args, **kwargs):
        return _call("store", "delete_imitation", args, kwargs)

    def delete_note(self, *args, **kwargs):
        return _call("store", "delete_note", args, kwargs)

    def disconnect(self, *args, **kwargs):
        return _call("store", "disconnect", args, kwargs)

    def fields_of(self, *args, **kwargs):
        return _call("store", "fields_of", args, kwargs)

    def find_board(self, *args, **kwargs):
        return _call("store", "find_board", args, kwargs)

    def find_imitation(self, *args, **kwargs):
        return _call("store", "find_imitation", args, kwargs)

    def find_note(self, *args, **kwargs):
        return _call("store", "find_note", args, kwargs)

    def find_project(self, *args, **kwargs):
        return _call("store", "find_project", args, kwargs)

    def fts_available(self, *args, **kwargs):
        return _call("store", "fts_available", args, kwargs)

    def fts_remove(self, *args, **kwargs):
        return _call("store", "fts_remove", args, kwargs)

    def fts_search(self, *args, **kwargs):
        return _call("store", "fts_search", args, kwargs)

    def fts_sync(self, *args, **kwargs):
        return _call("store", "fts_sync", args, kwargs)

    def get_ai_draft(self, *args, **kwargs):
        return _call("store", "get_ai_draft", args, kwargs)

    def get_ai_questions(self, *args, **kwargs):
        return _call("store", "get_ai_questions", args, kwargs)

    def get_or_create_project(self, *args, **kwargs):
        return _call("store", "get_or_create_project", args, kwargs)

    def has_project_row(self, *args, **kwargs):
        return _call("store", "has_project_row", args, kwargs)

    def imitations_of(self, *args, **kwargs):
        return _call("store", "imitations_of", args, kwargs)

    def insert_board(self, *args, **kwargs):
        return _call("store", "insert_board", args, kwargs)

    def insert_imitation(self, *args, **kwargs):
        return _call("store", "insert_imitation", args, kwargs)

    def insert_note(self, *args, **kwargs):
        return _call("store", "insert_note", args, kwargs)

    def list_projects(self, *args, **kwargs):
        return _call("store", "list_projects", args, kwargs)

    def log_curate(self, *args, **kwargs):
        return _call("store", "log_curate", args, kwargs)

    def next_board_no(self, *args, **kwargs):
        return _call("store", "next_board_no", args, kwargs)

    def next_imitation_no(self, *args, **kwargs):
        return _call("store", "next_imitation_no", args, kwargs)

    def next_no(self, *args, **kwargs):
        return _call("store", "next_no", args, kwargs)

    def note_count(self, *args, **kwargs):
        return _call("store", "note_count", args, kwargs)

    def notes_at_vids(self, *args, **kwargs):
        return _call("store", "notes_at_vids", args, kwargs)

    def notes_by_kind(self, *args, **kwargs):
        return _call("store", "notes_by_kind", args, kwargs)

    def notes_in_project(self, *args, **kwargs):
        return _call("store", "notes_in_project", args, kwargs)

    def notes_of(self, *args, **kwargs):
        return _call("store", "notes_of", args, kwargs)

    def parse_state_of(self, *args, **kwargs):
        return _call("store", "parse_state_of", args, kwargs)

    def peek_root(self, *args, **kwargs):
        return _call("store", "peek_root", args, kwargs)

    def progress_counts(self, *args, **kwargs):
        return _call("store", "progress_counts", args, kwargs)

    def put_ai_draft(self, *args, **kwargs):
        return _call("store", "put_ai_draft", args, kwargs)

    def put_ai_questions(self, *args, **kwargs):
        return _call("store", "put_ai_questions", args, kwargs)

    def set_parse_state(self, *args, **kwargs):
        return _call("store", "set_parse_state", args, kwargs)

    def source_fingerprint(self, *args, **kwargs):
        return _call("store", "source_fingerprint", args, kwargs)

    def summarized_node_count(self, *args, **kwargs):
        return _call("store", "summarized_node_count", args, kwargs)

    def update_board(self, *args, **kwargs):
        return _call("store", "update_board", args, kwargs)

    def update_imitation(self, *args, **kwargs):
        return _call("store", "update_imitation", args, kwargs)

    def update_note(self, *args, **kwargs):
        return _call("store", "update_note", args, kwargs)


class GraphdbAPI:
    """`graphdb` 的跨进程接口（每个方法 = 一次 IPC 调用）。

    ⚠ 逐个写明，不用 `__getattr__` 动态转发 ——
      动态转发看不出有哪些能力，打错名字要到运行时才炸。
    """

    def add_code(self, *args, **kwargs):
        return _call("graphdb", "add_code", args, kwargs)

    def add_rel(self, *args, **kwargs):
        return _call("graphdb", "add_rel", args, kwargs)

    def available(self, *args, **kwargs):
        return _call("graphdb", "available", args, kwargs)

    def clear(self, *args, **kwargs):
        return _call("graphdb", "clear", args, kwargs)

    def close(self, *args, **kwargs):
        return _call("graphdb", "close", args, kwargs)

    def code_vids(self, *args, **kwargs):
        return _call("graphdb", "code_vids", args, kwargs)

    def communities_of(self, *args, **kwargs):
        return _call("graphdb", "communities_of", args, kwargs)

    def counts(self, *args, **kwargs):
        return _call("graphdb", "counts", args, kwargs)

    def db_path(self, *args, **kwargs):
        return _call("graphdb", "db_path", args, kwargs)

    def degrees(self, *args, **kwargs):
        return _call("graphdb", "degrees", args, kwargs)

    def edges_of(self, *args, **kwargs):
        return _call("graphdb", "edges_of", args, kwargs)

    def entry_candidates(self, *args, **kwargs):
        return _call("graphdb", "entry_candidates", args, kwargs)

    def flows_of(self, *args, **kwargs):
        return _call("graphdb", "flows_of", args, kwargs)

    def get_code(self, *args, **kwargs):
        return _call("graphdb", "get_code", args, kwargs)

    def get_concepts(self, *args, **kwargs):
        return _call("graphdb", "get_concepts", args, kwargs)

    def get_quiz(self, *args, **kwargs):
        return _call("graphdb", "get_quiz", args, kwargs)

    def graph_full(self, *args, **kwargs):
        return _call("graphdb", "graph_full", args, kwargs)

    def graph_snapshot(self, *args, **kwargs):
        return _call("graphdb", "graph_snapshot", args, kwargs)

    def has_code(self, *args, **kwargs):
        return _call("graphdb", "has_code", args, kwargs)

    def learning_candidates(self, *args, **kwargs):
        return _call("graphdb", "learning_candidates", args, kwargs)

    def manual_ids(self, *args, **kwargs):
        return _call("graphdb", "manual_ids", args, kwargs)

    def neighbors(self, *args, **kwargs):
        return _call("graphdb", "neighbors", args, kwargs)

    def next_line_in_file(self, *args, **kwargs):
        return _call("graphdb", "next_line_in_file", args, kwargs)

    def nodes(self, *args, **kwargs):
        return _call("graphdb", "nodes", args, kwargs)

    def raw_query(self, *args, **kwargs):
        return _call("graphdb", "raw_query", args, kwargs)

    def remove_code(self, *args, **kwargs):
        return _call("graphdb", "remove_code", args, kwargs)

    def remove_rel(self, *args, **kwargs):
        return _call("graphdb", "remove_rel", args, kwargs)

    def search_code(self, *args, **kwargs):
        return _call("graphdb", "search_code", args, kwargs)

    def set_concepts(self, *args, **kwargs):
        return _call("graphdb", "set_concepts", args, kwargs)

    def set_quiz(self, *args, **kwargs):
        return _call("graphdb", "set_quiz", args, kwargs)

    def shortest_path(self, *args, **kwargs):
        return _call("graphdb", "shortest_path", args, kwargs)

    def sync_code(self, *args, **kwargs):
        return _call("graphdb", "sync_code", args, kwargs)

    def update_code(self, *args, **kwargs):
        return _call("graphdb", "update_code", args, kwargs)

    def update_rel(self, *args, **kwargs):
        return _call("graphdb", "update_rel", args, kwargs)


class NotefileAPI:
    """`notefile` 的跨进程接口（每个方法 = 一次 IPC 调用）。

    ⚠ 逐个写明，不用 `__getattr__` 动态转发 ——
      动态转发看不出有哪些能力，打错名字要到运行时才炸。
    """

    def dump(self, *args, **kwargs):
        return _call("notefile", "dump", args, kwargs)

    def file_name(self, *args, **kwargs):
        return _call("notefile", "file_name", args, kwargs)

    def parse(self, *args, **kwargs):
        return _call("notefile", "parse", args, kwargs)

    def read_file(self, *args, **kwargs):
        return _call("notefile", "read_file", args, kwargs)

    def safe_name(self, *args, **kwargs):
        return _call("notefile", "safe_name", args, kwargs)

    def write_file(self, *args, **kwargs):
        return _call("notefile", "write_file", args, kwargs)

    def to_trash(self, *args, **kwargs):
        return _call("notefile", "to_trash", args, kwargs)



class ImitationAPI:
    """`imitation` 的跨进程接口（每个方法 = 一次 IPC 调用）。

    ⚠ 逐个写明，不用 `__getattr__` 动态转发 ——
      动态转发看不出有哪些能力，打错名字要到运行时才炸。
    """

    def abs_path(self, *args, **kwargs):
        return _call("imitation", "abs_path", args, kwargs)

    def delete(self, *args, **kwargs):
        return _call("imitation", "delete", args, kwargs)

    def dir_path(self, *args, **kwargs):
        return _call("imitation", "dir_path", args, kwargs)

    def file_name(self, *args, **kwargs):
        return _call("imitation", "file_name", args, kwargs)

    def lang_of(self, *args, **kwargs):
        return _call("imitation", "lang_of", args, kwargs)

    def read(self, *args, **kwargs):
        return _call("imitation", "read", args, kwargs)

    def rel_path(self, *args, **kwargs):
        return _call("imitation", "rel_path", args, kwargs)

    def rename(self, *args, **kwargs):
        return _call("imitation", "rename", args, kwargs)

    def safe_file_name(self, *args, **kwargs):
        return _call("imitation", "safe_file_name", args, kwargs)

    def scan(self, *args, **kwargs):
        return _call("imitation", "scan", args, kwargs)

    def write(self, *args, **kwargs):
        return _call("imitation", "write", args, kwargs)


class BoardAPI:
    """`board` 的跨进程接口（每个方法 = 一次 IPC 调用）。

    ⚠ 逐个写明，不用 `__getattr__` 动态转发 ——
      动态转发看不出有哪些能力，打错名字要到运行时才炸。
    """

    def delete_board(self, *args, **kwargs):
        return _call("board", "delete_board", args, kwargs)



    def load(self, *args, **kwargs):
        return _call("board", "load", args, kwargs)

    def new_board(self, *args, **kwargs):
        return _call("board", "new_board", args, kwargs)

    def save(self, *args, **kwargs):
        return _call("board", "save", args, kwargs)


class LinksAPI:
    """`links` 的跨进程接口（每个方法 = 一次 IPC 调用）。

    ⚠ 逐个写明，不用 `__getattr__` 动态转发 ——
      动态转发看不出有哪些能力，打错名字要到运行时才炸。
    """

    # 异常类型（main.py 写 `except links.LinkError`，跨进程按名字还原）
    LinkError = _LinkError

    def add_reference(self, *args, **kwargs):
        return _call("links", "add_reference", args, kwargs)

    def all_info(self, *args, **kwargs):
        return _call("links", "all_info", args, kwargs)

    def info(self, *args, **kwargs):
        return _call("links", "info", args, kwargs)

    def info_of(self, *args, **kwargs):
        return _call("links", "info_of", args, kwargs)

    def load(self, *args, **kwargs):
        return _call("links", "load", args, kwargs)

    def note_id(self, *args, **kwargs):
        return _call("links", "note_id", args, kwargs)

    def on_delete(self, *args, **kwargs):
        return _call("links", "on_delete", args, kwargs)

    def parse_id(self, *args, **kwargs):
        return _call("links", "parse_id", args, kwargs)

    def related(self, *args, **kwargs):
        return _call("links", "related", args, kwargs)

    def remove_reference(self, *args, **kwargs):
        return _call("links", "remove_reference", args, kwargs)

    def save(self, *args, **kwargs):
        return _call("links", "save", args, kwargs)

    def set_parent(self, *args, **kwargs):
        return _call("links", "set_parent", args, kwargs)


class IndexerAPI:
    """`indexer` 的跨进程接口（每个方法 = 一次 IPC 调用）。

    ⚠ 逐个写明，不用 `__getattr__` 动态转发 ——
      动态转发看不出有哪些能力，打错名字要到运行时才炸。
    """

    def notes_dir(self, *args, **kwargs):
        return _call("indexer", "notes_dir", args, kwargs)

    def rescan(self, *args, **kwargs):
        return _call("indexer", "rescan", args, kwargs)

    def scan_files(self, *args, **kwargs):
        return _call("indexer", "scan_files", args, kwargs)


class SourceAPI:
    """`source` 的跨进程接口（每个方法 = 一次 IPC 调用）。

    ⚠ 逐个写明，不用 `__getattr__` 动态转发 ——
      动态转发看不出有哪些能力，打错名字要到运行时才炸。
    """

    # 异常类型（同上）
    SourceError = _SourceError

    def lang_of(self, *args, **kwargs):
        return _call("source", "lang_of", args, kwargs)

    def read(self, *args, **kwargs):
        return _call("source", "read", args, kwargs)

    def safe_path(self, *args, **kwargs):
        return _call("source", "safe_path", args, kwargs)

    def tree(self, *args, **kwargs):
        return _call("source", "tree", args, kwargs)


# ---------------------------------------------------------------- 对外实例
gstore = GstoreAPI()
qa = QaAPI()
snapshot = SnapshotAPI()
store = StoreAPI()
graphdb = GraphdbAPI()
notefile = NotefileAPI()
imitation = ImitationAPI()
board = BoardAPI()
links = LinksAPI()
indexer = IndexerAPI()
source = SourceAPI()
