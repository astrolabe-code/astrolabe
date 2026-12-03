#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★★ **全局库**：软件自己的系统状态（项目清单）

所有者（2026-12-03）：
「怎么项目表跑到每个源码文件里去了？不应该放在软件的数据目录或者用户指定的
  系统目录里吗？每个源码目录一个项目表，混了咋办？这不是笔记数据，
  这是这个软件系统的核心呀。」

## 为什么要单独一个库

`project` 表记录的是「有哪些项目、各自在哪、解析成没成功」——
这是**软件的系统状态**，不是用户笔记。

之前它被塞进每个 `<源码目录>/.astrolabe/index.db` 里，于是：

```
A/.astrolabe/index.db → project.root = /path/A     ← 自引用
B/.astrolabe/index.db → project.root = /path/B
```

拷走 A 的 `.astrolabe` 到 B 的目录，这句 root 立刻变成谎话，
而且没人会发现。再加上 `projects.json` 也存了一份 ⇒ 双写必然不同步。

## 现在分成两层

```
<程序数据目录>/index.db          ← 本文件：项目清单（唯一真相）
    └── project

<源码目录>/.astrolabe/index.db   ← 项目库：只有该项目的笔记 / 仿写 / 索引
    ├── note
    ├── imitation
    ├── node_field
    ├── meta
    └── note_fts
```

拷走源码目录 = 拷走笔记；打开时在全局库**重新注册**一条项目记录。
目录被移动时，改的是全局库里的 `root`，⛔ 不用去动项目自己的库。

## 与 `projectstore` 的关系

接口刻意做成和 `projectstore` 一样（`list_all` / `get` / `upsert` / `remove`），
`main.py` 只要把 `import projectstore` 换成 `import gstore as projectstore`。
首次启动会把老的 `projects.json` 迁进来（见 `_migrate_from_json`），
迁移后 `projects.json` 不再被读写。
"""

from __future__ import annotations

import os
import secrets
import sqlite3
import threading

import library

# ---------------------------------------------------------------- 连接
_lock = threading.Lock()
_conn: sqlite3.Connection | None = None

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

-- ★★ 项目清单：**唯一的真相**
--   ⛔ 不要在每个项目库里再存一份业务字段（那会立刻变成双写）
CREATE TABLE IF NOT EXISTS project (
  id          INTEGER PRIMARY KEY,
  ref         TEXT NOT NULL UNIQUE,       -- 项目标识（URL 里用）
  name        TEXT NOT NULL,
  root        TEXT NOT NULL DEFAULT '',   -- 源码目录（空白结构为空串）
  data        TEXT NOT NULL DEFAULT '',   -- 数据目录绝对路径（.astrolabe）
  created_at  TEXT NOT NULL,
  parsed_at   TEXT,
  graph_rev   INTEGER NOT NULL DEFAULT 0,
  -- ★ 解析状态：none / ok / failed（failed 时禁止写笔记）
  parse_state TEXT NOT NULL DEFAULT 'none',
  parse_error TEXT NOT NULL DEFAULT '',
  -- ★ 源码指纹：判断「源码被动过没有」，⛔ 不做任何修复
  src_fingerprint TEXT NOT NULL DEFAULT '',
  src_ack         TEXT NOT NULL DEFAULT '',
  -- ★★ 统计缓存（所有者 2026-12-03：「不要一上来就检查所有数据库文件，
  --   要是有成千上百个项目，那打开软件的瞬间，要做多少次数据库操作？」）
  --   ⚠ 这只是**缓存**：点进项目时会重新算一遍并写回，所以可能短暂偏旧。
  --   ⛔ 列表接口绝不能为了这两个数字去打开每个项目的 index.db / graph.lbug。
  note_count      INTEGER NOT NULL DEFAULT 0,
  node_count      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_gproject_root ON project (root);
"""


def path() -> str:
    """全局库文件：和 `projects.json` 同一个地方（程序数据目录）"""
    return os.path.join(library.data_dir(), "index.db")


def conn() -> sqlite3.Connection:
    """懒连接（第一次用时建库；在 db worker 进程里执行）"""
    global _conn
    if _conn is not None:
        return _conn
    d = library.data_dir()
    os.makedirs(d, exist_ok=True)
    c = sqlite3.connect(path())
    c.row_factory = sqlite3.Row
    c.executescript(SCHEMA)
    _ensure_columns(c)
    _conn = c
    _migrate_from_json(c)
    return c


def _ensure_columns(c: sqlite3.Connection) -> None:
    """补上后加的列（`CREATE TABLE IF NOT EXISTS` 不会给已存在的表加列）。

    ⚠ 这不是「数据迁移」—— 只是让老库也能用新版（列的默认值本身就有意义）。
    """
    cols = {r[1] for r in c.execute("PRAGMA table_info(project)")}
    added = False
    for name, ddl in (
        ("note_count", "INTEGER NOT NULL DEFAULT 0"),
        ("node_count", "INTEGER NOT NULL DEFAULT 0"),
    ):
        if name not in cols:
            c.execute(f"ALTER TABLE project ADD COLUMN {name} {ddl}")
            added = True
    if added:
        c.commit()


def close() -> None:
    global _conn
    if _conn is not None:
        try:
            _conn.close()
        except Exception:  # noqa: BLE001
            pass
        _conn = None


# ---------------------------------------------------------------- 迁移
def _migrate_from_json(c: sqlite3.Connection) -> None:
    """首次启动：把老的 `projects.json` 迁进全局库。

    ⚠ 只在全局库**空**的时候做一次；迁完就不再读那个 JSON。
    ⚠ 失败要静默（缺文件/坏 JSON 都不能让边车起不来）。
    """
    try:
        if c.execute("SELECT 1 FROM project LIMIT 1").fetchone() is not None:
            return
        import projectstore

        items = projectstore.load()
    except Exception:  # noqa: BLE001
        return
    if not items:
        return
    with c:
        for it in items:
            c.execute(
                "INSERT OR IGNORE INTO project "
                "(ref, name, root, data, created_at) VALUES (?,?,?,?,?)",
                (
                    str(it.get("ref") or ""),
                    str(it.get("name") or ""),
                    str(it.get("root") or ""),
                    str(it.get("data") or ""),
                    str(it.get("created_at") or ""),
                ),
            )


# ---------------------------------------------------------------- 读
def list_all() -> list[dict]:
    """按创建时间倒序（最近的在前面）—— 与 projectstore 一致"""
    rows = conn().execute("SELECT * FROM project ORDER BY created_at DESC").fetchall()
    return [dict(r) for r in rows]


def get(ref: str) -> dict | None:
    r = conn().execute("SELECT * FROM project WHERE ref = ?", (str(ref),)).fetchone()
    return dict(r) if r else None


def find_project(ref: str) -> dict | None:
    """按 ref 查（`store.find_project` 的全局库版本）"""
    return get(ref)


def find_by_root(root: str) -> dict | None:
    r = conn().execute(
        "SELECT * FROM project WHERE root = ?", (str(root or ""),)
    ).fetchone()
    return dict(r) if r else None


def parse_state_of(ref: str) -> dict:
    """`{"state": ..., "error": ...}`（★ 用 ref 查，⛔ 不用全局自增 id）"""
    r = conn().execute(
        "SELECT parse_state, parse_error FROM project WHERE ref = ?", (str(ref),)
    ).fetchone()
    if r is None:
        return {"state": "none", "error": ""}
    return {"state": str(r["parse_state"] or "none"), "error": str(r["parse_error"] or "")}


# ---------------------------------------------------------------- 写
def upsert(entry: dict) -> dict:
    """有 ref 就更新，没有就插入（与 projectstore.upsert 同语意）"""
    c = conn()
    ref = str(entry.get("ref") or "")
    if not ref:
        raise ValueError("项目缺少 ref")
    with c:
        c.execute(
            """INSERT INTO project (ref, name, root, data, created_at)
               VALUES (?,?,?,?,?)
               ON CONFLICT(ref) DO UPDATE SET
                 name       = excluded.name,
                 root       = excluded.root,
                 data       = excluded.data""",
            (
                ref,
                str(entry.get("name") or ""),
                str(entry.get("root") or ""),
                str(entry.get("data") or ""),
                str(entry.get("created_at") or ""),
            ),
        )
    return get(ref) or {}


def remove(ref: str) -> None:
    """只删清单，⛔ 不动磁盘上的数据目录（用户可能还想留着文件）"""
    with conn() as c:
        c.execute("DELETE FROM project WHERE ref = ?", (str(ref),))


def set_parse_state(ref: str, state: str, error: str = "", stats: dict | None = None) -> None:
    """记录解析结果（`stats` 现在只用来决定 parsed_at/graph_rev，不落表）"""
    c = conn()
    with c:
        c.execute(
            "UPDATE project SET parse_state = ?, parse_error = ?, parsed_at = "
            "CASE WHEN ? = 'ok' THEN COALESCE(parsed_at, ?) ELSE parsed_at END "
            "WHERE ref = ?",
            (
                str(state),
                str(error or ""),
                str(state),
                __import__("time").strftime("%Y-%m-%dT%H:%M:%S"),
                str(ref),
            ),
        )


def set_source_fingerprint(ref: str, fp: str) -> None:
    with conn() as c:
        c.execute(
            "UPDATE project SET src_fingerprint = ? WHERE ref = ?", (str(fp), str(ref))
        )


def ack_source(ref: str, fp: str) -> None:
    """用户确认过某份指纹 ⇒ 以后不再重复提示"""
    with conn() as c:
        c.execute("UPDATE project SET src_ack = ? WHERE ref = ?", (str(fp), str(ref)))


def source_changed(ref: str, root: str) -> bool:
    """源码是否被动过（和 ack 过的指纹比）"""
    try:
        import store

        cur = store.source_fingerprint(root)
    except Exception:  # noqa: BLE001
        return False
    r = conn().execute(
        "SELECT src_fingerprint, src_ack FROM project WHERE ref = ?", (str(ref),)
    ).fetchone()
    if r is None:
        return False
    acked = str(r["src_ack"] or "")
    if not acked:
        return False
    return acked != cur


# ---------------------------------------------------------------- 名字/ref
def unique_name(base: str) -> str:
    """重名就加序号（与 projectstore 同规则）"""
    base = (base or "新结构").strip() or "新结构"
    taken = {str(x.get("name") or "") for x in list_all()}
    if base not in taken:
        return base
    i = 1
    while f"{base}{i}" in taken:
        i += 1
    return f"{base}{i}"


#: 项目标识的字符集（小写字母 + 数字：URL 安全、文件系统安全、无大小写歧义）
_REF_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
#: 12 位 base36 ≈ 4.7e18 种组合 —— 和 B 站 BV 号（9 位 base58 ≈ 7.4e15）同级
_REF_LEN = 12


def set_counts(ref: str, note_count: int | None = None, node_count: int | None = None) -> None:
    """更新统计**缓存**（列表用，⛔ 不是真相）。

    ★ 真相在各项目的 index.db / graph.lbug 里；这里只是为了
      让「项目列表」不必为每个项目打开数据库。
    """
    sets, vals = [], []
    if note_count is not None:
        sets.append("note_count = ?")
        vals.append(int(note_count))
    if node_count is not None:
        sets.append("node_count = ?")
        vals.append(int(node_count))
    if not sets:
        return
    vals.append(str(ref))
    with conn() as c:
        c.execute(f"UPDATE project SET {', '.join(sets)} WHERE ref = ?", tuple(vals))


def new_ref(prefix: str = "p_") -> str:
    """生成一个项目标识（**只生成，不保证唯一** —— 唯一性由 `create()` 兜底）。

    ★ 为什么不做「先查后插」：查与插是两步，理论上留了窗口。
      B 站也是随机发 id，唯一性靠发放时的约束，而不是靠「先看看有没有」。

    ★ 位数：12 位 base36 ≈ 4.7e18。按 10 万项目算，
      碰撞概率 ≈ n²/(2N) ≈ 1.1e-9 —— 且 `create()` 撞了会自动重试。
    """
    return prefix + "".join(secrets.choice(_REF_ALPHABET) for _ in range(_REF_LEN))


def create(entry: dict, prefix: str = "p_") -> dict:
    """★ 创建项目：生成 ref → **原子插入** → 冲突自动重试。

    所有者 2026-12-03：「你这插入是原子的吗？万一插入项目数据到一半，
    就因为某种原因，失败了，怎么办？」

    ★ 本函数只保证**这一行**的原子性（SQLite 单条 INSERT + 事务）。
      跨存储的原子性由调用方保证：**先把磁盘上的目录/库建好，最后调这里**
      （见 `main.py` 建项目那段）—— 顺序反了就会出现「记录在、数据没了」的幽灵项目。
    """
    name = str(entry.get("name") or "")
    root = str(entry.get("root") or "")
    data = str(entry.get("data") or "")
    created_at = str(entry.get("created_at") or "")

    for _ in range(20):
        ref = new_ref(prefix)
        try:
            with conn() as c:
                c.execute(
                    "INSERT INTO project (ref, name, root, data, created_at) "
                    "VALUES (?,?,?,?,?)",
                    (ref, name, root, data, created_at),
                )
            return get(ref) or {"ref": ref}
        except sqlite3.IntegrityError:
            # ref 撞了（`UNIQUE` 约束）⇒ 换一个再试
            continue
    raise RuntimeError("创建项目失败：连续 20 次 ref 碰撞（随机源异常？）")
