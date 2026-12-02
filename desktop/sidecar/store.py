#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★★ **SQLite 索引**（可删、可重建）

## 定位

```\n * 文件（.md） = 真相   —— 笔记内容、frontmatter\n * 本模块      = 索引   —— 只存锚点/编号/类型/时间/路径\n ```\n *
⚠ 任何"索引与文件不一致"的情况，以**文件为准**：`rescan()` 能从目录重建。

## 三张表

| 表 | 存什么 | 为什么必须在库里（不能只靠文件） |
|---|---|---|
| `project` | 代码目录、项目名、图版本 | 目录本身不记录"这个项目指向哪个代码仓库" |
| `node` / `edge` | 解析出来的代码结构 | 每次启动重解析太慢；且笔记要按锚点查 |
| `note` | 编号、类型、标题、文件路径、mtime | 排序/筛选/进度都要查，全文扫描太慢 |

⚠ 所有写操作都走 `with conn:`（事务），⛔ 不要手动 commit 到一半。
"""

from __future__ import annotations

import json
import os
import datetime
import hashlib
import sqlite3
import time

import library
import paths  # noqa: F401 —— ★ 让 `graph.identity` 可导入（手补节点要用）

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS project (
  id          INTEGER PRIMARY KEY,
  ref         TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  root        TEXT NOT NULL,           -- 代码目录绝对路径
  created_at  TEXT NOT NULL,
  parsed_at   TEXT,
  graph_rev   INTEGER NOT NULL DEFAULT 0,
  -- ★★ 解析状态：none（还没解析）/ ok（图完整，可以写）/ failed（解析出错，禁止写）⚠
  parse_state TEXT NOT NULL DEFAULT 'none',
  parse_error TEXT NOT NULL DEFAULT '',
  -- ★★ 源码指纹：解析那一刻全部代码文件的 (相对路径,大小,mtime) 摘要
  --    只用来判断「源码被动过没有」，⛔ 不做任何修复
  src_fingerprint TEXT NOT NULL DEFAULT '',
  -- ★ 用户已经确认过的指纹：确认后不再重复弹提示
  src_ack         TEXT NOT NULL DEFAULT ''
);


-- ★★ 结构体/类的字段（`HAS_PROPERTY` 那种信息）⚠
--   ⛔ **不建节点、不建边**：字段上写笔记没有意义，但"它有哪些字段"对读源码有用
--   ⇒ 只在节点详情里列出来，图不受影响
CREATE TABLE IF NOT EXISTS node_field (
  id        INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  owner_vid INTEGER NOT NULL,
  name      TEXT NOT NULL,
  type_text TEXT NOT NULL DEFAULT '',
  line      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_field_owner ON node_field (project_id, owner_vid);


CREATE TABLE IF NOT EXISTS note (
  id          INTEGER PRIMARY KEY,
  ref         TEXT NOT NULL UNIQUE,    -- 短标识（前端路由用）
  project_id  INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  node_vid    INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  no          INTEGER NOT NULL,        -- 「第几篇」全局递增
  title       TEXT NOT NULL DEFAULT '',
  rel_path    TEXT NOT NULL,           -- 相对库根的 .md 路径
  mtime       REAL NOT NULL DEFAULT 0,
  size        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  -- ★ 来源：human（手写）/ ai-draft（AI 草稿未确认）/ ai-edited（改过并确认）
  --   写作进度只算 human + ai-edited，⛔ 不算 ai-draft
  origin      TEXT NOT NULL DEFAULT 'human'
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_note_no ON note (no);
CREATE INDEX IF NOT EXISTS ix_note_node ON note (project_id, node_vid);

-- ★★ 仿写：用户用别的语言重写某个节点。
--   ⚠ 和 note 一样「**文件是真相、本表是索引**」：
--     删掉 index.db 重扫 `imitations/*.go` 就能重建。
--   ⚠ `no` 是编号（单调递增、**永不复用**）——文件名 `0001-main.go` 的前缀就是它，
--     用户改名前缀不动，所以重名不会撞（名下带编号）。
CREATE TABLE IF NOT EXISTS imitation (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  node_vid    INTEGER NOT NULL,        -- 仿写的是哪个节点
  no          INTEGER NOT NULL,        -- 编号：永不复用，文件名前缀
  name        TEXT NOT NULL,           -- 用户起的名字（含后缀，如 main.go）
  rel_path    TEXT NOT NULL,           -- imitations/0001-main.go
  lang        TEXT NOT NULL DEFAULT '', -- 由后缀推断，给编辑器做高亮
  size        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_imitation_no ON imitation (no);
CREATE INDEX IF NOT EXISTS ix_imitation_node ON imitation (project_id, node_vid);

-- ★★ 修补日志：谁 / 何时 / 改了什么 / **为什么**（`reason` 必填，见 `curate.py` 口径）
-- ★ 键值元数据：目前只放 `next_no`（编号单调递增，**永不复用**）
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ★★ 全文检索索引（`note_fts`）—— 只做检索用，⛔ 不是真相
--   ⚠ 正文在这里有一份副本；但它是**派生数据**：
--     删掉整个 index.db，重扫 md 就能重建（"文件是真相"没变）
--   ⚠ trigram：中文没有空格，按"三字片段"切，子串匹配最贴近"我记得那句话"
CREATE VIRTUAL TABLE IF NOT EXISTS note_fts USING fts5(
  ref UNINDEXED,
  title,
  body,
  tokenize='trigram'
);

-- ★★ AI 草稿缓存：同节点 + 同服务商 + 同模型再生成时直接命中，省掉一次调用
--   ⚠ 节点内容变了 ⇒ 重新解析后 vid 变 ⇒ 缓存自然失效（不需要额外存哈希）
CREATE TABLE IF NOT EXISTS ai_draft (
  vid         INTEGER NOT NULL,
  provider    TEXT NOT NULL,
  model       TEXT NOT NULL,
  content     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (vid, provider, model)
);

-- ★★ AI 思考题缓存：同节点 + 同模型再打开是 0 次调用；「换一批」才重跑
CREATE TABLE IF NOT EXISTS ai_questions (
  vid         INTEGER NOT NULL,
  provider    TEXT NOT NULL,
  model       TEXT NOT NULL,
  payload     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (vid, provider, model)
);

CREATE TABLE IF NOT EXISTS curate_log (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  action      TEXT NOT NULL,
  target      TEXT NOT NULL,
  reason      TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  at          TEXT NOT NULL
);
"""


def _ensure_columns(conn: sqlite3.Connection) -> None:
    """★ 老库补列（`CREATE TABLE IF NOT EXISTS` 不会给已存在的表加列）⚠"""
    for table, col, ddl in (
        ("project", "parse_state", "TEXT NOT NULL DEFAULT 'none'"),
        ("project", "parse_error", "TEXT NOT NULL DEFAULT ''"),
        ("note", "origin", "TEXT NOT NULL DEFAULT 'human'"),
        ("project", "src_fingerprint", "TEXT NOT NULL DEFAULT ''"),
        ("project", "src_ack", "TEXT NOT NULL DEFAULT ''"),
    ):
        names = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
        if col not in names:
            with conn:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")




def connect(data_dir: str) -> sqlite3.Connection:
    """⚠ 参数是**项目的数据目录**（`<项目根>/.astrolabe/`），不是库根"""
    os.makedirs(data_dir, exist_ok=True)
    conn = sqlite3.connect(library.db_path(data_dir))
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA)
    _ensure_columns(conn)
    return conn


# ---------------------------------------------------------------- 项目


def _has_column(conn: sqlite3.Connection, table: str, col: str) -> bool:
    return any(r[1] == col for r in conn.execute(f"PRAGMA table_info({table})"))


def _insert_project(
    conn: sqlite3.Connection, ref: str, name: str, root: str
) -> None:
    """插入 project 行（兼容旧库的废弃 `dir` 列）。

    ⚠ 旧库的 `dir` 是 `TEXT NOT NULL` 且无默认值 ⇒ 不带它会违反约束。
      新库没有这列，所以按实际表结构决定要不要填。
    """
    cols = ["ref", "name", "root", "created_at"]
    vals: list = [ref, name, root, time.strftime("%Y-%m-%dT%H:%M:%S")]
    if _has_column(conn, "project", "dir"):
        cols.append("dir")
        vals.append("")  # 已废弃，只为满足旧库的 NOT NULL
    with conn:
        conn.execute(
            f"INSERT INTO project ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
            tuple(vals),
        )


def get_or_create_project(
    conn: sqlite3.Connection, name: str, code_root: str, ref: str | None = None
) -> sqlite3.Row:
    """取或建本库里的项目行（**每个数据目录只有一个项目**）

    ★ 个人版没有"库"，一个源码目录 = 一个数据目录 = 一个 sqlite。
      ⇒ 这张表实际上只有一行，"按目录/名字去重"那套逻辑已经不需要了。

    ⚠ `ref` 由调用方给（存在全局清单里），⛔ 这里不再自己编 ——
      否则清单里的 ref 和库里的 ref 对不上（踩过：TypeError: NoneType）。
    """
    row = conn.execute("SELECT * FROM project LIMIT 1").fetchone()
    if row:
        return row

    ref = ref or ("p_" + library.project_dir_name(name).lower().replace(" ", "-")[:40])
    _insert_project(
        conn, ref, name, os.path.abspath(code_root) if code_root else ""
    )
    return conn.execute("SELECT * FROM project WHERE ref = ?", (ref,)).fetchone()


def set_parse_state(
    conn: sqlite3.Connection, project_id: int, state: str, error: str = "", stats: dict | None = None
) -> None:
    """★★ 解析状态（**写笔记的门槛**）

    ```\n * ok      图可用 ⇒ 可以写笔记（空白项目建完直接给 ok）
 * failed  解析出错 / 没出节点 ⇒ **禁止写笔记**，只能重新解析
 * none    还没解析过
 ```\n
    ⚠ 所有者口径（2026-10-29）：
      「如果解析出错了，就不允许写笔记，只有用户点重新解析后，
        解析未出错、出图完整后，才允许写笔记。」
    """
    with conn:
        conn.execute(
            "UPDATE project SET parse_state = ?, parse_error = ?, parsed_at = ? WHERE id = ?",
            (
                state,
                (error or "")[:500],
                time.strftime("%Y-%m-%dT%H:%M:%S") if state != "none" else None,
                project_id,
            ),
        )


def parse_state_of(conn: sqlite3.Connection, project_id: int) -> dict:
    """解析状态：`{"state": "none|ok|failed", "error": "..."}`。

    ★ 从 `tuple[str, str]` 改成**具名 dict**（所有者 2026-12-02：「就做成字典就行」）：
      调用方原来写 `st[0]` / `st[1]`，位置一换就静默出错；
      具名键 `st["state"]` 则不会 —— 而且跨进程也只能传 dict。
    """
    row = conn.execute(
        "SELECT parse_state, parse_error FROM project WHERE id = ?", (int(project_id),)
    ).fetchone()
    if row is None:
        return {"state": "none", "error": ""}
    return {"state": str(row["parse_state"] or "none"), "error": str(row["parse_error"] or "")}


def create_blank_project(conn: sqlite3.Connection, root: str, name: str) -> sqlite3.Row:
    """★★ 空白项目 —— **不用源码，就是写节点**（`B184`）⚠

    ```\n * 用途：把「锚定结构」这件事用到非代码主题上（小说人物 / 论文概念 / 业务模块…）
 * root 留空串 ⇒ 表示"没有源码"，解析端点会拒绝解析它
 * 节点与连线全靠手补（`curate` 的 add_node / add_edge）
 * ```\n
    ⚠ 空白项目**不去重**（每次都新建一本）：没有目录可当身份，用户可能就是想要两张板。
    """
    base = (name or "新结构").strip() or "新结构"
    nm = base
    i = 1
    # ⚠ 只按 name 去重：`dir` 已废弃，⛔ 不能再拿它当身份
    while conn.execute("SELECT 1 FROM project WHERE name = ?", (nm,)).fetchone():
        nm = f"{base}{i}"
        i += 1

    ref = "b_" + library.project_dir_name(nm).lower().replace(" ", "-")[:40]
    base_ref, j = ref, 1
    while conn.execute("SELECT 1 FROM project WHERE ref = ?", (ref,)).fetchone():
        j += 1
        ref = f"{base_ref}-{j}"

    _insert_project(conn, ref, nm, "")
    return conn.execute("SELECT * FROM project WHERE ref = ?", (ref,)).fetchone()


def list_projects(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute(
        """SELECT p.*,
                  (SELECT COUNT(*) FROM note t WHERE t.project_id = p.id) AS note_count
           FROM project p ORDER BY p.created_at DESC"""
    ).fetchall()
    return [dict(r) for r in rows]


def find_project(conn: sqlite3.Connection, ref: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM project WHERE ref = ?", (ref,)).fetchone()


# ---------------------------------------------------------------- 图


def next_no(conn: sqlite3.Connection) -> int:
    """★★ 下一个编号 —— **单调递增，永不复用**（`D…` 2026-10-29）⚠

    ```\n * ⛔ 原来用 `MAX(no)+1`：删掉最后一篇之后再建，编号会被**回收**
 *    ⇒ 文件可能和 `.trash/` 里的旧文件同名，恢复时容易挂错
 * ✅ 改成 meta 里的计数器：只增不减，编号即身份的一部分
 * ```\n
    ⚠ 第一次跑（老库）要跟现有 `MAX(no)` 对齐，否则会重复。
    """
    row = conn.execute("SELECT value FROM meta WHERE key = 'next_no'").fetchone()
    cur = int(row["value"]) if row else 0
    floor = int(conn.execute("SELECT COALESCE(MAX(no), 0) AS n FROM note").fetchone()["n"])
    nxt = max(cur, floor) + 1
    with conn:
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('next_no', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(nxt),),
        )
    return nxt


# ---------------------------------------------------------------- 统计
# ★★ 为什么这些统计要收进 store（而不是 main.py 里写裸 SQL）：
#   拆 db 进程时，core 侧要能**只通过接口**拿到所有数据，
#   任何散在 main.py 里的 `CONN.execute` 都会变成跨进程调用的破口。

def notes_in_project(
    conn: sqlite3.Connection, pid: int, refs: list[str]
) -> list[str]:
    """给定的笔记 ref 里，**哪些属于这个项目**。

    ★ 全文检索是跨项目的（FTS 表不按项目分区），命中后要按 project_id 过滤 ——
      这段逻辑原来写在 `ai_core/tools.py` 里当裸 SQL，
      拆 db 进程后 core 不能再执行 SQL，所以收进来。
    """
    items = [str(r) for r in (refs or []) if str(r).strip()]
    if not items:
        return []
    marks = ",".join("?" * len(items))
    rows = conn.execute(
        f"SELECT ref FROM note WHERE project_id = ? AND ref IN ({marks})",
        (int(pid), *items),
    ).fetchall()
    return [str(r["ref"]) for r in rows]


def disconnect(conn: sqlite3.Connection | None) -> bool:
    """关闭连接（同一入口，便于以后换成别家的连接）。

    ★ 为什么单独一个函数：`_activate()` 切换项目时要收掉旧连接，
      而 core 在 ipc 模式下**没有**真连接（拿的是哨兵）——
      「收连接」这个动作必须能通过代理转发给 db 进程。
    """
    if conn is None:
        return False
    try:
        conn.close()
        return True
    except Exception:  # noqa: BLE001 —— 已关过就算了
        return False


def peek_root(data_dir: str) -> str | None:
    """**只读**看一眼 `index.db` 里记录的源码目录（⛔ 不建表、不写任何东西）。

    ★ 用于「这个数据目录是不是我们的」判断 ——
      宁可多问一句，也不要往别人的目录里写东西。
    ★ 所以这里不能走 `connect()`：那会 makedirs + executescript。
    """
    db = os.path.join(data_dir, "index.db")
    if not os.path.isfile(db):
        return None
    try:
        c = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        try:
            row = c.execute("SELECT root FROM project LIMIT 1").fetchone()
        finally:
            c.close()
    except Exception:  # noqa: BLE001 —— 打不开/不是我们的结构
        return None
    if not row:
        return None
    return str(row[0] or "")


def has_project_row(conn: sqlite3.Connection) -> bool:
    """库里有没有项目行。

    ★ `_activate()` 用它判断「这个库是空的（索引丢了/刚建）」——
      ⛔ 不要在外面写裸 SQL：拆 db 进程后 core 里不该再出现 `CONN.execute`。
    """
    return conn.execute("SELECT 1 FROM project LIMIT 1").fetchone() is not None


def notes_by_kind(conn: sqlite3.Connection, pid: int) -> dict[str, int]:
    """每类笔记各几篇（`{kind: count}`）。"""
    return {
        str(r["kind"]): int(r["c"])
        for r in conn.execute(
            "SELECT kind, COUNT(*) AS c FROM note WHERE project_id = ? GROUP BY kind",
            (int(pid),),
        ).fetchall()
    }


def summarized_node_count(conn: sqlite3.Connection, pid: int) -> int:
    """**写过小结**的节点数（同一节点多篇小结只算一次）。"""
    row = conn.execute(
        "SELECT COUNT(DISTINCT node_vid) AS c FROM note "
        "WHERE project_id = ? AND kind = 'summary'",
        (int(pid),),
    ).fetchone()
    return int(row["c"] if row else 0)


def note_count(conn: sqlite3.Connection, pid: int) -> int:
    """某个项目的笔记篇数。"""
    row = conn.execute(
        "SELECT COUNT(*) AS c FROM note WHERE project_id = ?", (int(pid),)
    ).fetchone()
    return int(row["c"] if row else 0)


def all_note_count(conn: sqlite3.Connection) -> int:
    """当前库里**全部**笔记篇数（一个库只有一个项目，供「总量」用）。"""
    row = conn.execute("SELECT COUNT(*) AS c FROM note").fetchone()
    return int(row["c"] if row else 0)


def progress_counts(conn: sqlite3.Connection, pid: int) -> dict:
    """写作进度：`{noted, summary}`（都按**节点数**去重）。

    ★★ AI 草稿不算「写过」—— 它需要作者确认（改成 human / ai-edited）。
       这个口径只能和 SQL 一起定义，⛔ 不能让调用方自己拼字符串。
    """
    not_draft = " AND COALESCE(origin, 'human') <> 'ai-draft'"
    noted = conn.execute(
        "SELECT COUNT(DISTINCT node_vid) AS c FROM note WHERE project_id = ?" + not_draft,
        (int(pid),),
    ).fetchone()
    summary = conn.execute(
        "SELECT COUNT(DISTINCT node_vid) AS c FROM note "
        "WHERE project_id = ? AND kind = 'summary'" + not_draft,
        (int(pid),),
    ).fetchone()
    return {
        "noted": int(noted["c"] if noted else 0),
        "summary": int(summary["c"] if summary else 0),
    }


def fields_of(conn: sqlite3.Connection, pid: int, vid: int) -> list[dict]:
    """某个节点下的字段/成员（改图面板用）。"""
    rows = conn.execute(
        """SELECT name, type_text, line FROM node_field
           WHERE project_id = ? AND owner_vid = ? ORDER BY line, id""",
        (int(pid), int(vid)),
    ).fetchall()
    return [dict(r) for r in rows]


def notes_of(conn: sqlite3.Connection, project_id: int, node_vid: int | None = None) -> list[dict]:
    sql = """SELECT n.*, '' AS node_name, '' AS file_path,
                    0 AS line
             FROM note n              WHERE n.project_id = ?"""
    args: list = [project_id]
    if node_vid is not None:
        sql += " AND n.node_vid = ?"
        args.append(node_vid)
    sql += " ORDER BY n.no"
    return [dict(r) for r in conn.execute(sql, args).fetchall()]


def insert_note(conn: sqlite3.Connection, row: dict) -> None:
    cols = (
        "ref", "project_id", "node_vid", "kind", "no", "title",
        "rel_path", "mtime", "size", "created_at", "origin",
    )
    with conn:
        conn.execute(
            f"INSERT INTO note ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
            tuple(row.get(c) for c in cols),
        )


def update_note(conn: sqlite3.Connection, ref: str, **fields) -> None:
    if not fields:
        return
    sets = ", ".join(f"{k} = ?" for k in fields)
    with conn:
        conn.execute(f"UPDATE note SET {sets} WHERE ref = ?", (*fields.values(), ref))


def find_note(conn: sqlite3.Connection, ref: str) -> dict | None:
    """⚠ 带上节点信息（阅读页左栏要显示「挂在 xxx」）——
    单表查是拿不到 name/file_path 的，必须 join。"""
    r = conn.execute(
        """SELECT n.*, '' AS node_name, '' AS file_path,
                  0 AS line
           FROM note n            WHERE n.ref = ?""",
        (ref,),
    ).fetchone()
    return dict(r) if r else None


def delete_note(conn: sqlite3.Connection, ref: str) -> None:
    with conn:
        conn.execute("DELETE FROM note WHERE ref = ?", (ref,))


def next_imitation_no(conn: sqlite3.Connection) -> int:
    """★★ 下一个仿写编号 —— **单调递增，永不复用**

    ⚠ 和 `next_no()` 同一个道理：`MAX(no)+1` 会在删掉最后一个之后回收编号，
      导致新文件与 `imitations/` 里已有的（或回收站里的）撞名。
    ⚠ 计数器 key 与笔记**分开**（`next_imitation_no`），否则两种编号互相跳号。
    """
    row = conn.execute(
        "SELECT value FROM meta WHERE key = 'next_imitation_no'"
    ).fetchone()
    cur = int(row["value"]) if row else 0
    floor = int(
        conn.execute("SELECT COALESCE(MAX(no), 0) AS n FROM imitation").fetchone()["n"]
    )
    nxt = max(cur, floor) + 1
    with conn:
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('next_imitation_no', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(nxt),),
        )
    return nxt


def imitations_of(
    conn: sqlite3.Connection, project_id: int, node_vid: int | None = None
) -> list[dict]:
    sql = "SELECT * FROM imitation WHERE project_id = ?"
    args: list = [project_id]
    if node_vid is not None:
        sql += " AND node_vid = ?"
        args.append(node_vid)
    sql += " ORDER BY no"
    return [dict(r) for r in conn.execute(sql, args).fetchall()]


def find_imitation(
    conn: sqlite3.Connection, project_id: int, no: int
) -> dict | None:
    r = conn.execute(
        "SELECT * FROM imitation WHERE project_id = ? AND no = ?",
        (project_id, int(no)),
    ).fetchone()
    return dict(r) if r else None


def insert_imitation(conn: sqlite3.Connection, row: dict) -> None:
    cols = (
        "project_id", "node_vid", "no", "name", "rel_path",
        "lang", "size", "created_at", "updated_at",
    )
    with conn:
        conn.execute(
            f"INSERT INTO imitation ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
            tuple(row.get(c) for c in cols),
        )


def update_imitation(conn: sqlite3.Connection, project_id: int, no: int, **fields) -> None:
    if not fields:
        return
    sets = ", ".join(f"{k} = ?" for k in fields)
    with conn:
        conn.execute(
            f"UPDATE imitation SET {sets} WHERE project_id = ? AND no = ?",
            (*fields.values(), project_id, int(no)),
        )


def delete_imitation(conn: sqlite3.Connection, project_id: int, no: int) -> None:
    with conn:
        conn.execute(
            "DELETE FROM imitation WHERE project_id = ? AND no = ?",
            (project_id, int(no)),
        )


CURATE_ACTIONS = (
    "add_node",
    "update_node",
    "remove_node",
    "add_edge",
    "update_edge",
    "remove_edge",
    "reparse",
)


def log_curate(
    conn: sqlite3.Connection,
    project_id: int,
    action: str,
    target: str,
    reason: str,
    detail: dict | None = None,
) -> None:
    """★ 每次修补都要留痕（谁/何时/改了什么/为什么）⚠

    ⚠ `reason` **必填** —— 社区版的原话是：
      「用户全权负责」的技术前提是「可追溯」；没有审计，全权负责就变成没人负责。
      个人版虽然只有一个人，但半年后你自己也想知道"这条边当初为什么加上"。
    """
    if action not in CURATE_ACTIONS:
        raise ValueError(f"不认识的动作：{action}")
    if not (reason or "").strip():
        raise ValueError("reason 必填")
    with conn:
        conn.execute(
            "INSERT INTO curate_log (project_id, action, target, reason, detail, at) VALUES (?,?,?,?,?,?)",
            (
                project_id,
                action,
                target,
                reason.strip(),
                json.dumps(detail or {}, ensure_ascii=False),
                time.strftime("%Y-%m-%dT%H:%M:%S"),
            ),
        )


def curate_history(conn: sqlite3.Connection, project_id: int, limit: int = 50) -> list[dict]:
    rows = conn.execute(
        "SELECT * FROM curate_log WHERE project_id = ? ORDER BY id DESC LIMIT ?",
        (project_id, limit),
    ).fetchall()
    return [dict(r) for r in rows]


_FTS_OK: dict[int, bool] = {}


def fts_available(conn: sqlite3.Connection) -> bool:
    """FTS5 是否可用（不可用时调用方退化成扫描文件）"""
    key = id(conn)
    if key not in _FTS_OK:
        try:
            conn.execute("SELECT 1 FROM note_fts LIMIT 1").fetchone()
            _FTS_OK[key] = True
        except sqlite3.Error:
            _FTS_OK[key] = False
    return _FTS_OK[key]


def fts_sync(conn: sqlite3.Connection, ref: str, title: str, body: str) -> None:
    """把一篇笔记写进检索索引（⚠ 先删后插，避免残留旧正文）"""
    if not fts_available(conn):
        return
    with conn:
        conn.execute("DELETE FROM note_fts WHERE ref = ?", (ref,))
        conn.execute(
            "INSERT INTO note_fts (ref, title, body) VALUES (?,?,?)", (ref, title or "", body or "")
        )


def fts_remove(conn: sqlite3.Connection, ref: str) -> None:
    if not fts_available(conn):
        return
    with conn:
        conn.execute("DELETE FROM note_fts WHERE ref = ?", (ref,))


def fts_search(conn: sqlite3.Connection, q: str, limit: int = 20) -> list[dict]:
    """★★ 搜笔记正文/标题（返回命中片段）

    ⚠ 用 `LIKE '%q%'` 而不是 `MATCH`：
      · trigram 索引能加速 3 字以上的 LIKE（SQLite 会自动走索引）
      · 两个字的中文词（「退化」）MATCH 命中不了，LIKE 可以
      · 用户记得的是"那几个字"，不是"词" ⇒ 子串匹配才是对路的
    """
    if not fts_available(conn) or not q.strip():
        return []
    like = f"%{q.strip()}%"
    rows = conn.execute(
        """SELECT ref, title, body FROM note_fts
           WHERE body LIKE ? OR title LIKE ?
           ORDER BY (CASE WHEN title LIKE ? THEN 0 ELSE 1 END), length(body)
           LIMIT ?""",
        (like, like, like, limit),
    ).fetchall()

    out = []
    for r in rows:
        body = r["body"] or ""
        pos = body.find(q.strip())
        if pos < 0:
            snippet = body[:60]
        else:
            a = max(0, pos - 26)
            b = min(len(body), pos + len(q.strip()) + 34)
            snippet = ("…" if a > 0 else "") + body[a:b].replace("\n", " ") + ("…" if b < len(body) else "")
        out.append({"ref": r["ref"], "title": r["title"], "snippet": snippet})
    return out


# ---------------------------------------------------------------- AI 草稿缓存


def get_ai_draft(conn: sqlite3.Connection, vid: int, provider: str, model: str) -> str:
    """命中返回草稿正文，否则返回空串。"""
    r = conn.execute(
        "SELECT content FROM ai_draft WHERE vid = ? AND provider = ? AND model = ?",
        (int(vid), str(provider), str(model)),
    ).fetchone()
    return str(r["content"]) if r else ""


def put_ai_draft(
    conn: sqlite3.Connection, vid: int, provider: str, model: str, content: str
) -> None:
    with conn:
        conn.execute(
            "INSERT INTO ai_draft (vid, provider, model, content, created_at) "
            "VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(vid, provider, model) DO UPDATE SET "
            "content = excluded.content, created_at = excluded.created_at",
            (
                int(vid),
                str(provider),
                str(model),
                str(content),
                datetime.datetime.now().isoformat(timespec="seconds"),
            ),
        )


# ---------------------------------------------------------------- 源码指纹
# ★★ 只回答一个问题：「解析之后，源码被动过吗？」
#   ⛔ 不重新解析、⛔ 不改图、⛔ 不修正任何节点 —— 图是真相，由用户手工维护。
#   ⚠ 用 stat（路径+大小+mtime）而不是读内容：几万文件也是毫秒级。
#     代价是 `touch` 也会算作改动，但提示只是告知，不会造成任何副作用。


def source_fingerprint(root: str) -> str:
    """全部代码文件的稳定摘要。遍历完整（不设时间上限），保证两次结果可比。"""
    import filefilter

    h = hashlib.sha256()
    n = 0
    for rel, size in filefilter.iter_code_files(
        root, max_seconds=None, max_files=1_000_000, max_depth=64
    ):
        mt = 0
        try:
            mt = int(os.stat(os.path.join(root, rel)).st_mtime)
        except OSError:
            pass
        h.update(f"{rel}\0{size}\0{mt}\n".encode("utf-8"))
        n += 1
    h.update(f"#count={n}".encode("utf-8"))
    return h.hexdigest()


def set_source_fingerprint(conn: sqlite3.Connection, project_id: int, fp: str) -> None:
    with conn:
        conn.execute("UPDATE project SET src_fingerprint = ? WHERE id = ?", (fp, int(project_id)))


def ack_source(conn: sqlite3.Connection, project_id: int, fp: str) -> None:
    """用户点「知道了」：记住这个指纹，之后不再为此弹提示。"""
    with conn:
        conn.execute("UPDATE project SET src_ack = ? WHERE id = ?", (fp, int(project_id)))


def source_changed(conn: sqlite3.Connection, project: dict) -> bool:
    """源码改动检测：与解析时的指纹、或用户确认过的指纹都不同 ⇒ True。

    ⚠ 还没解析过（指纹为空）时返回 False —— 没有基线就无从比较。
    """
    row = conn.execute(
        "SELECT src_fingerprint, src_ack FROM project WHERE id = ?", (int(project["id"]),)
    ).fetchone()
    saved = str(row["src_fingerprint"] or "") if row else ""
    ack = str(row["src_ack"] or "") if row else ""
    if not saved:
        return False
    try:
        cur = source_fingerprint(project["root"])
    except Exception:  # noqa: BLE001 —— 目录不可读时不要因为「检测」把项目页搞挂
        return False
    return cur != saved and cur != ack


# ---------------------------------------------------------------- AI 思考题缓存


def get_ai_questions(conn: sqlite3.Connection, vid: int, provider: str, model: str) -> str:
    """命中返回 JSON 字符串，否则空串。"""
    r = conn.execute(
        "SELECT payload FROM ai_questions WHERE vid = ? AND provider = ? AND model = ?",
        (int(vid), str(provider), str(model)),
    ).fetchone()
    return str(r["payload"]) if r else ""


def put_ai_questions(
    conn: sqlite3.Connection, vid: int, provider: str, model: str, payload: str
) -> None:
    with conn:
        conn.execute(
            "INSERT INTO ai_questions (vid, provider, model, payload, created_at) "
            "VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(vid, provider, model) DO UPDATE SET "
            "payload = excluded.payload, created_at = excluded.created_at",
            (
                int(vid),
                str(provider),
                str(model),
                str(payload),
                datetime.datetime.now().isoformat(timespec="seconds"),
            ),
        )


def notes_at_vids(
    conn: sqlite3.Connection, project_id: int, vids: list[int]
) -> list[dict]:
    """一次查出这批节点上的笔记（⚠ 不逐节点查 —— 那是 N 次往返）。"""
    ids = [int(v) for v in vids if int(v)]
    if not ids:
        return []
    ph = ",".join("?" * len(ids))
    rows = conn.execute(
        f"SELECT ref, node_vid, kind, title, rel_path, created_at, origin FROM note "
        f"WHERE project_id = ? AND node_vid IN ({ph})",
        (int(project_id), *ids),
    ).fetchall()
    return [dict(r) for r in rows]
