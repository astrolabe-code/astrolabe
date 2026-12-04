#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★★ **源码快照库**（`<项目数据目录>/snapshot.db`）

所有者（2026-12-03）：
「我做这些都是为了定死源码，固定学习源码的版本，不然，源码变来变去，如何学习源码？」
「一般的源码文件能达到512kb吗？」

## 它是什么

```
磁盘源码目录（导入源，用户可能在外部改）
        │
        │ 导入时一次性读入
        ▼
.astrolabe/snapshot.db      ← ★ 冻结的源码（软件内的真相，学习对象）
.astrolabe/graph.lbug       ← 同一时刻的结构图（行号与 snapshot 严格对应）
```

**导入后学习过程完全不碰磁盘源码。**

## 字段口径

| kind | 条件 | 存什么 |
|---|---|---|
| `text` | UTF-8 文本 ≤ `MAX_TEXT` | 规范化换行后的文本（`\\r\\n` → `\\n`），可 FTS |
| `binary` | 其它 ≤ `MAX_BLOB` | **原始字节** BLOB（图片 / 字体 / 非 UTF-8 文本）|
| `skipped` | 超大 | 只记 path / size / sha256，标注原因 |

⚠ 不记录绝对路径 —— snapshot.db 会被拷走，绝对路径会泄露原用户的目录信息。
   `src_file.path` 全是相对路径（`/` 分隔）。

## 为什么文本和二进制分列

文本走 TEXT ⇒ FTS5 全文检索、按行截取、前端直接显示；
二进制走 BLOB ⇒ 字节级保真（图片、字体、GBK 源码），拷走不丢信息。
"""

from __future__ import annotations

import base64
import hashlib
import mimetypes
import os
import sqlite3
import threading
import time

from data import library

DB_NAME = "snapshot.db"

#: 文本上限 1MB（实测 22653 个文件里 99.83% 在此之下；超过的几乎都是打包产物 / 测试夹具）
MAX_TEXT = 1024 * 1024
#: 二进制上限 10MB（常见图片 / 字体 <2MB；超过的记占位）
MAX_BLOB = 10 * 1024 * 1024
#: 目录上限（对齐 source.py）
MAX_TREE_NODES = 20000
MAX_TREE_DEPTH = 12

SCHEMA = """
PRAGMA journal_mode=WAL;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 一行一个文件（⛔ 不建目录表：目录从 path 前缀动态推导）
CREATE TABLE IF NOT EXISTS src_file (
  path        TEXT PRIMARY KEY,       -- 相对路径，统一 '/' 分隔
  kind        TEXT NOT NULL,          -- 'text' | 'binary' | 'skipped'
  text        TEXT,                   -- kind='text'
  blob        BLOB,                   -- kind='binary'
  lang        TEXT NOT NULL DEFAULT '',   -- ⛔ 冻结时不判语言（前端读文件时现算）
  lines       INTEGER NOT NULL DEFAULT 0,
  size        INTEGER NOT NULL DEFAULT 0,
  mime        TEXT NOT NULL DEFAULT '',
  sha256      TEXT NOT NULL DEFAULT '',
  skip_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_src_file_kind ON src_file (kind);

-- ★ 全文检索副本（正文存两份，和 note_fts 同口径；trigram 对中文友好）
CREATE VIRTUAL TABLE IF NOT EXISTS src_fts USING fts5(
  path UNINDEXED,
  text,
  tokenize='trigram'
);
"""

# ---------------------------------------------------------------- 连接


def db_path(data_dir: str) -> str:
    return os.path.join(data_dir, DB_NAME)


def connect(data_dir: str) -> sqlite3.Connection:
    os.makedirs(data_dir, exist_ok=True)
    c = sqlite3.connect(db_path(data_dir), check_same_thread=False)
    c.row_factory = sqlite3.Row
    c.executescript(SCHEMA)
    return c


def disconnect(conn: sqlite3.Connection | None) -> bool:
    if conn is None:
        return False
    try:
        conn.close()
    except Exception:  # noqa: BLE001
        return False
    return True


# ---------------------------------------------------------------- 导入


def _classify(raw: bytes, rel: str = "") -> tuple[str, str | None, bytes | None, str, str]:
    """判断文件类型并给出可存内容。

    返回 `(kind, text, blob, mime, skip_reason)`。
    """
    size = len(raw)
    mime = mimetypes.guess_type(rel)[0] or ""

    if size > MAX_BLOB:
        return "skipped", None, None, mime, "too_large"
    if b"\x00" in raw:
        return "binary", None, raw, mime, ""

    # 尝试 UTF-8（BOM 用 utf-8-sig 自动去掉）
    enc = "utf-8-sig" if raw.startswith(b"\xef\xbb\xbf") else "utf-8"
    try:
        text = raw.decode(enc)
    except UnicodeDecodeError:
        # 非 UTF-8 文本（GBK 等）⇒ 保真存 BLOB
        return "binary", None, raw, mime, ""

    # ★ 换行规范化：学习工具不需要保留 CRLF，统一后行号 / FTS / 前端都干净
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if len(text.encode("utf-8")) > MAX_TEXT:
        return "skipped", None, None, mime, "too_large"
    return "text", text, None, mime, ""


# ★★ 事务状态（db worker 是单进程串行，所以一个全局连接就够）
_TX_CONN = None


def begin(data_dir: str) -> dict:
    """开启快照写入事务：清掉旧数据。

    ⚠ db worker 只做「接受消息 → 操作数据库」—— ⛔ 不扫磁盘，
      磁盘扫描由 core 的 scan_snapshot.scan_source_dir() 完成。
    """
    global _TX_CONN
    if _TX_CONN is not None:
        raise RuntimeError("已有未结束的快照事务")
    _TX_CONN = connect(data_dir)
    _TX_CONN.execute("DELETE FROM src_file")
    _TX_CONN.execute("DELETE FROM src_fts")
    return {"ok": True}


def write_batch(data_dir: str, rows: list[tuple]) -> dict:
    """写入一批行（调用方每 ~20MB 调一次）。"""
    if _TX_CONN is None:
        raise RuntimeError("快照事务未开始")
    if not rows:
        return {"ok": True}
    # ★ blob 已是原始 bytes（msgpack 原生传输）—— 直接写入 BLOB
    _TX_CONN.executemany(
        "INSERT OR REPLACE INTO src_file "
        "(path, kind, text, blob, lang, lines, size, mime, sha256, skip_reason) "
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        rows,
    )
    _TX_CONN.executemany(
        "INSERT INTO src_fts (path, text) VALUES (?,?)",
        [(r[0], r[2]) for r in rows if r[1] == "text" and r[2]],
    )
    return {"ok": True, "rows": len(rows)}


def commit(data_dir: str, stats: dict | None = None) -> dict:
    """提交事务并写 meta。"""
    global _TX_CONN
    if _TX_CONN is None:
        raise RuntimeError("快照事务未开始")
    stats = stats or {}
    _TX_CONN.execute(
        "INSERT OR REPLACE INTO meta (key,value) VALUES ('imported_at',?)",
        (time.strftime("%Y-%m-%dT%H:%M:%S"),),
    )
    # ★ 扫描统计用 files / bytes；meta 对外口径用 file_count / total_bytes
    meta_values = {
        "file_count": stats.get("file_count", stats.get("files", 0)),
        "total_bytes": stats.get("total_bytes", stats.get("bytes", 0)),
    }
    for k, v in meta_values.items():
        _TX_CONN.execute(
            "INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)", (k, str(v))
        )
    _TX_CONN.commit()
    _TX_CONN.close()
    _TX_CONN = None
    return {"ok": True}


def rollback(data_dir: str) -> dict:
    """回滚（用户取消 / 扫描失败）——快照保持原样。"""
    global _TX_CONN
    if _TX_CONN is None:
        return {"ok": True}
    try:
        _TX_CONN.rollback()
        _TX_CONN.close()
    finally:
        _TX_CONN = None
    return {"ok": True}


# ★★ 源码扫描会话（IO worker 内部；core 只能发起/取消）
_scan_events: dict[str, threading.Event] = {}
_scan_events_lock = threading.Lock()


def scan_cancel(scan_id: str) -> dict:
    """取消一次扫描（不碰数据库，只 set Event）。"""
    with _scan_events_lock:
        ev = _scan_events.get(str(scan_id or ""))
    if ev is None:
        return {"found": False}
    ev.set()
    return {"found": True}


def scan_start(data_dir: str, root: str, options: dict, emit) -> dict:
    """★ 在 IO worker 内遍历源码目录并冻结进 snapshot.db。

    core 只下发策略（批大小、文件数上限、深度、过滤规则），
    ⛔ core / parser / ai 都不遍历目录、不读源码文件。
    """
    from parsing import scan_snapshot

    scan_id = str((options or {}).get("scan_id") or "")
    if not scan_id:
        raise ValueError("scan_start 缺少 scan_id")
    if not root or not os.path.isdir(root):
        raise ValueError(f"源码目录不存在：{root}")

    ev = threading.Event()
    with _scan_events_lock:
        _scan_events[scan_id] = ev

    stats = {"files": 0, "text": 0, "binary": 0, "skipped": 0, "bytes": 0}
    try:
        begin(data_dir)
        batch_bytes = int((options or {}).get("batch_bytes") or 20 * 1024 * 1024)
        batch_files = int((options or {}).get("batch_files") or 500)

        for batch, batch_stats in scan_snapshot.scan_source_dir(
            root,
            cancel=ev,
            batch_bytes=batch_bytes,
            batch_files=batch_files,
        ):
            if ev.is_set():
                break
            write_batch(data_dir, batch)
            stats.update(batch_stats)
            emit({"event": "progress", "stats": dict(stats)})

        cancelled = ev.is_set()
        commit(data_dir, stats)              # 取消也提交已写入部分
        emit({
            "event": "done",
            "cancelled": cancelled,
            "stats": dict(stats),
        })
        return {"cancelled": cancelled, **stats}
    except Exception:
        try:
            commit(data_dir, stats)          # 不留未结束事务
        except Exception:  # noqa: BLE001
            pass
        raise
    finally:
        with _scan_events_lock:
            _scan_events.pop(scan_id, None)


def list_paths(data_dir: str) -> list[str]:
    """★ 列出所有**可解析候选文件的路径**（GitHub 的「列目录」）。

    只返回路径，**不返回正文** —— 调用方（parser）再按路径逐个 read_text。
    过滤已经在 build 时做完（kind / 大小 / 目录），这里是纯索引查询。
    """
    c = connect(data_dir)
    try:
        return [
            r[0]
            for r in c.execute(
                "SELECT path FROM src_file WHERE kind = 'text' ORDER BY path"
            )
        ]
    finally:
        c.close()


def read_text(data_dir: str, rel: str) -> str:
    """按路径取**一个文件的正文**（GitHub 的「取单个文件」）。"""
    c = connect(data_dir)
    try:
        r = c.execute(
            "SELECT text FROM src_file WHERE path = ? AND kind = 'text'", (str(rel),)
        ).fetchone()
    finally:
        c.close()
    return str(r["text"] or "") if r else ""


def read_text_batch(data_dir: str, rels: list[str]) -> dict[str, str]:
    """按一组路径批量取正文（parser 分批读取用）。

    ⚠ 只返回 kind='text' 的文件；缺失路径返回空串。
    ★ 一次最多 200 个路径（parser 侧默认 50），防止 SQLite 参数过多。
    """
    paths = [str(x or "") for x in (rels or []) if str(x or "")]
    if not paths:
        return {}
    paths = paths[:200]
    marks = ",".join("?" for _ in paths)
    c = connect(data_dir)
    try:
        rows = c.execute(
            f"SELECT path, text FROM src_file "
            f"WHERE kind='text' AND path IN ({marks})",
            paths,
        ).fetchall()
    finally:
        c.close()
    found = {str(r["path"]): str(r["text"] or "") for r in rows}
    return {p: found.get(p, "") for p in paths}


def read(data_dir: str, rel: str) -> dict:
    """从快照读一个文件，返回与 `source.read` 同形状的结果。

    ⚠ 返回的 `text` 对二进制为空；调用方用 `kind` / `mime` 决定怎么显示。
    """
    c = connect(data_dir)
    try:
        r = c.execute(
            "SELECT path, kind, text, blob, lang, lines, size, mime, skip_reason "
            "FROM src_file WHERE path = ?",
            (str(rel).replace("\\", "/"),),
        ).fetchone()
    finally:
        c.close()
    if r is None:
        raise FileNotFoundError(f"快照里没有这个文件：{rel}")
    # ★ 语言判定**只在读取时做**（冻结时不判）—— 用 source.lang_of（前端高亮口径）
    from notes import source

    return {
        "path": r["path"],
        "kind": r["kind"],
        "text": r["text"] or "",
        "lang": str(source.lang_of(r["path"]) or "") if r["kind"] == "text" else "",
        # ★ base64 字符串（IPC 不能直接传 bytes；前端 atob 后可用）
        "blob_b64": base64.b64encode(bytes(r["blob"])).decode("ascii")
        if r["blob"] is not None
        else "",
        "lines": int(r["lines"]),
        "size": int(r["size"]),
        "mime": r["mime"],
        "encoding": "utf-8",
        "skip_reason": r["skip_reason"],
    }


def text_of(data_dir: str, rel: str) -> str:
    """只要正文（AI 工具 / contextpack 用）；二进制与占位返回空串。"""
    c = connect(data_dir)
    try:
        r = c.execute("SELECT text FROM src_file WHERE path = ?", (str(rel),)).fetchone()
    finally:
        c.close()
    return str(r["text"] or "") if r else ""


def tree(data_dir: str) -> dict:
    """从 path 列表推导文件树（目录不落表）。

    返回与 `source.tree` 同形状：`{"items": [...], "truncated": bool}`。
    """
    c = connect(data_dir)
    try:
        paths = [r[0] for r in c.execute("SELECT path FROM src_file ORDER BY path")]
    finally:
        c.close()

    root: dict = {}
    truncated = False
    count = 0
    for rel in paths:
        parts = rel.split("/")
        node = root
        for p in parts[:-1]:
            if p not in node:
                if count >= MAX_TREE_NODES:
                    truncated = True
                    break
                node[p] = {"__children__": {}, "__dir__": True}
                count += 1
            node = node[p]["__children__"]
        if truncated:
            break
        if parts[-1] not in node:
            node[parts[-1]] = {"__dir__": False}

    def render(d: dict, prefix: str = "") -> list[dict]:
        out = []
        for name, v in d.items():
            path = f"{prefix}/{name}" if prefix else name
            if v["__dir__"]:
                out.append({
                    "name": name, "path": path, "type": "dir",
                    "children": render(v["__children__"], path),
                })
            else:
                out.append({"name": name, "path": path, "type": "file"})
        out.sort(key=lambda x: (x["type"] != "dir", x["name"].lower()))
        return out

    return {"items": render(root), "truncated": truncated}


def export(data_dir: str, dest_root: str) -> int:
    """把快照**还原到临时目录**，给 parser 用。

    ★★ 重新解析时⛔ 不能读磁盘源码（它可能已被外部改动）——
      必须从 snapshot 导出，保证图和源码永远是同一冻结版本。
    """
    c = connect(data_dir)
    try:
        rows = c.execute(
            "SELECT path, kind, text, blob FROM src_file WHERE kind IN ('text','binary')"
        ).fetchall()
    finally:
        c.close()
    n = 0
    for r in rows:
        full = os.path.join(dest_root, r["path"].replace("/", os.sep))
        os.makedirs(os.path.dirname(full), exist_ok=True)
        if r["kind"] == "text":
            with open(full, "w", encoding="utf-8", newline="\n") as f:
                f.write(r["text"] or "")
        else:
            with open(full, "wb") as f:
                f.write(bytes(r["blob"] or b""))
        n += 1
    return n


def search(data_dir: str, q: str, limit: int = 20) -> list[dict]:
    """FTS5 全文检索（中文 trigram）。"""
    c = connect(data_dir)
    try:
        rows = c.execute(
            "SELECT path FROM src_fts WHERE src_fts MATCH ? LIMIT ?",
            (str(q), int(limit)),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    finally:
        c.close()
    return [{"path": r["path"]} for r in rows]


def meta(data_dir: str) -> dict:
    c = connect(data_dir)
    try:
        return {str(r["key"]): str(r["value"]) for r in c.execute("SELECT key,value FROM meta")}
    finally:
        c.close()
