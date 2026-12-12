#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★★ **思考白板正文持久化**（个人版边车）

★★ 统一存取模型（2026-12-12）：
  · SQLite `board` 表 = 元信息（ref / node_vid / no / name / rel_path / mtime / 时间）
  · JSON 文件         = 正文布局（pos / board / sizes / canvas）
  · 旧 JSON 里的 name / vid 由 store.connect() 自动迁移到 board 表

· 一个节点可以挂多块白板。
· 文件名 = `<12位hex>.json`，和 note / imitation 一样，ref 对外唯一。
· 原子写（tempfile + os.replace），避免写入中途进程退出留下半截文件。
"""

from __future__ import annotations

import json
import os
import re
import secrets
import tempfile

# ★ 白板公开 id = 12 位十六进制
_ID = re.compile(r"^[0-9a-f]{12}$")
_LAYOUT_KEYS = ("pos", "board", "sizes", "canvas")


def _dir(data_dir: str) -> str:
    d = os.path.join(data_dir, "boards")
    os.makedirs(d, exist_ok=True)
    return d


def _path(data_dir: str, board_id: str) -> str:
    if not _ID.match(str(board_id)):
        raise ValueError("非法白板 id")
    return os.path.join(_dir(data_dir), f"{board_id}.json")


def rel_path(board_id: str) -> str:
    return f"boards/{board_id}.json"


def _clean_layout(data: dict | None) -> dict:
    """★★ 文件只存布局；name/vid 等元信息一律不进 JSON。"""
    if not isinstance(data, dict):
        return {}
    return {k: data[k] for k in _LAYOUT_KEYS if k in data}


def load(data_dir: str, board_id: str) -> dict:
    """读取白板正文布局；找不到 / 坏数据返回空布局。"""
    try:
        with open(_path(data_dir, board_id), "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return {}
    return _clean_layout(data)


def save(data_dir: str, board_id: str, layout: dict, vid: int = 0) -> dict:
    """写入白板正文布局。

    ⚠ `vid` 参数只为兼容旧调用保留，⛔ 不再写进 JSON。
    """
    p = _path(data_dir, board_id)
    clean = _clean_layout(layout)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(clean, f, ensure_ascii=False, indent=2)
        os.replace(tmp, p)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise
    return {"ok": True}


def delete_board(data_dir: str, board_id: str) -> dict:
    """删除白板正文文件（board 表记录由 store.delete_board 清理）。"""
    p = _path(data_dir, board_id)
    try:
        os.remove(p)
    except FileNotFoundError:
        pass
    return {"deleted": str(board_id)}


def new_board(data_dir: str, vid: int = 0) -> dict:
    """新建一块空白白板正文；元信息由 main.py 写入 board 表。"""
    board_id = secrets.token_hex(6)
    save(data_dir, board_id, {})
    return {"id": board_id, "vid": int(vid or 0)}
