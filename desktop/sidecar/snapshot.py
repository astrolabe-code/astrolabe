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
import time

import library
import source  # lang_of：语言标识口径统一在 source.py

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
  lang        TEXT NOT NULL DEFAULT '',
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
    c = sqlite3.connect(db_path(data_dir))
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


def build(data_dir: str, root: str) -> dict:
    """把磁盘源码目录冻结进 snapshot.db。

    ⚠ 只在导入 / 重新解析时调用；学习过程绝不调用它。

    返回 `{"files": n, "text": n, "binary": n, "skipped": n, "bytes": n}`。
    """
    if not os.path.isdir(root):
        raise ValueError(f"源码目录不存在：{root}")

    conn = connect(data_dir)
    stats = {"files": 0, "text": 0, "binary": 0, "skipped": 0, "bytes": 0}

    try:
        # ★★ 先扫描磁盘、全部攒在内存里（不碰 DB）——
        #   这样后面的 DELETE + INSERT 可以在**同一个事务**里完成，
        #   中途失败 ⇒ 整个回滚，不会出现「旧的清了、新的没写进去」。
        rows: list[tuple] = []
        fts: list[tuple] = []

        for dp, dn, fn in os.walk(root):
            # 不收录 VCS / 依赖 / 缓存 / 构建产物
            dn[:] = [
                d for d in dn
                if d not in {".git", ".svn", ".hg", "node_modules", "__pycache__",
                             ".venv", "venv", "dist", "build", "target", ".idea", ".vscode",
                             ".astrolabe"}   # ★ 数据目录本身（snapshot.db / index.db…）
            ]
            for name in fn:
                full = os.path.join(dp, name)
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                if rel.count("/") + 1 > MAX_TREE_DEPTH:
                    stats["skipped"] += 1
                    rows.append((rel, "skipped", None, None, "", 0, 0, "", "", "too_deep"))
                    continue
                try:
                    if not os.path.isfile(full) or os.path.islink(full):
                        continue
                    raw = open(full, "rb").read(MAX_BLOB + 1)
                except OSError:
                    stats["skipped"] += 1
                    rows.append((rel, "skipped", None, None, "", 0, 0, "", "", "unreadable"))
                    continue

                kind, text, blob, mime, why = _classify(raw, rel)
                sha = hashlib.sha256(raw).hexdigest()
                if kind == "text":
                    lines = text.count("\n") + (0 if text.endswith("\n") or not text else 1)
                    rows.append((rel, kind, text, None, str(source.lang_of(rel) or ""), lines,
                                 len(raw), mime, sha, ""))
                    fts.append((rel, text))
                    stats["text"] += 1
                    stats["bytes"] += len(raw)
                elif kind == "binary":
                    rows.append((rel, kind, None, blob, str(source.lang_of(rel) or ""), 0,
                                 len(raw), mime, sha, ""))
                    stats["binary"] += 1
                    stats["bytes"] += len(raw)
                else:
                    rows.append((rel, kind, None, None, "", 0, len(raw), mime, sha, why))
                    stats["skipped"] += 1
                stats["files"] += 1

        with conn:
            # ★ 和下面的 INSERT 同一事务（幂等：重导一次先清干净）
            conn.execute("DELETE FROM src_file")
            conn.execute("DELETE FROM src_fts")

            conn.executemany(
                "INSERT OR REPLACE INTO src_file "
                "(path, kind, text, blob, lang, lines, size, mime, sha256, skip_reason) "
                "VALUES (?,?,?,?,?,?,?,?,?,?)",
                rows,
            )
            conn.executemany("INSERT INTO src_fts (path, text) VALUES (?,?)", fts)
            conn.execute(
                "INSERT OR REPLACE INTO meta (key,value) VALUES ('imported_at',?)",
                (time.strftime("%Y-%m-%dT%H:%M:%S"),),
            )
            conn.execute(
                "INSERT OR REPLACE INTO meta (key,value) VALUES ('file_count',?)",
                (str(stats["files"]),),
            )
            conn.execute(
                "INSERT OR REPLACE INTO meta (key,value) VALUES ('total_bytes',?)",
                (str(stats["bytes"]),),
            )
    finally:
        conn.close()
    return stats


# ---------------------------------------------------------------- 读取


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
    return {
        "path": r["path"],
        "kind": r["kind"],
        "text": r["text"] or "",
        # ★ base64 字符串（IPC 不能直接传 bytes；前端 atob 后可用）
        "blob_b64": base64.b64encode(bytes(r["blob"])).decode("ascii")
        if r["blob"] is not None
        else "",
        "lang": r["lang"],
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
