#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ **源码快照扫描器**（core 侧，可中断，分批产出）

所有者（2026-12-04）：
「个人版不用时间超时，要的是一种用户主动中断扫描目录的方法」
「db worker 就只有一个功能，接受其他进程的消息，操作数据库」
「每批写 20MB 就差不多了」

## 职责边界

```
core 线程                          db worker
  scan_source_dir()  ──20MB 一批──▶  snapshot.begin / write_batch / commit
  （读磁盘、过滤、分类）             （只写库，不碰磁盘源码）
```

⚠ 本模块**只扫描、不写库** —— 它产出的 `rows` 由调用方分批发给 db worker。

## 防御设计（来自所有者的 code_scanner.py 框架）

| 防御 | 有没有 |
|---|---|
| 目录可访问检查 | ✅ |
| 隐藏项 / 符号链接 | ✅ |
| `.gitignore` | ✅ |
| 硬链接 | ⛔ 个人版不跳过（会误杀正常硬链接，见 filefilter 注释） |
| 时间超时 | ⛔ 个人版不用（用户主动中断代替）|
| **用户主动中断** | ✅ `cancel: threading.Event` |

"""

from __future__ import annotations

import base64
import hashlib
import mimetypes
import os
import threading

from data import library  # noqa: F401 —— 确保路径口径一致
from parsing import filefilter

#: 每批目标体积（所有者：20MB）
BATCH_BYTES = 20 * 1024 * 1024
#: 每批最多文件数（防止几万个极小文件导致一次批太大）
BATCH_FILES = 500


def classify(raw: bytes, rel: str) -> tuple[str, str | None, bytes | None, str, str]:
    """判断一个文件的存储类型（从 snapshot 搬过来，纯函数）。"""
    size = len(raw)
    mime = mimetypes.guess_type(rel)[0] or ""
    if size > 10 * 1024 * 1024:
        return "skipped", None, None, mime, "too_large"
    if b"\x00" in raw:
        return "binary", None, raw, mime, ""
    enc = "utf-8-sig" if raw.startswith(b"\xef\xbb\xbf") else "utf-8"
    try:
        text = raw.decode(enc)
    except UnicodeDecodeError:
        return "binary", None, raw, mime, ""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if len(text.encode("utf-8")) > 1024 * 1024:
        return "skipped", None, None, mime, "too_large"
    return "text", text, None, mime, ""


def _row(rel, kind, text, blob, lang, lines, size, mime, sha, why):
    return (rel, kind, text, blob, lang, lines, size, mime, sha, why)


def scan_source_dir(
    root: str,
    cancel: threading.Event | None = None,
    batch_bytes: int = BATCH_BYTES,
    batch_files: int = BATCH_FILES,
):
    """扫描源码目录，**分批 yield rows**。

    yield `list[tuple]` —— 每批最多 ~20MB / 500 个文件。
    ⚠ 被 cancel 时直接 return（不抛异常）—— 调用方据此 rollback。
    """
    if not os.path.isdir(root):
        raise ValueError(f"源码目录不存在：{root}")

    batch: list[tuple] = []
    batch_size = 0
    stats = {"files": 0, "text": 0, "binary": 0, "skipped": 0, "bytes": 0}

    for rel, full, size in filefilter.iter_snapshot_files(root, cancel=cancel):
        try:
            raw = open(full, "rb").read(10 * 1024 * 1024 + 1)
        except OSError:
            batch.append(_row(rel, "skipped", None, None, "", 0, 0, "", "", "unreadable"))
            stats["skipped"] += 1
            stats["files"] += 1
            continue

        kind, text, blob, mime, why = classify(raw, rel)
        sha = hashlib.sha256(raw).hexdigest()
        if kind == "text":
            lines = text.count("\n") + (0 if text.endswith("\n") or not text else 1)
            batch.append(_row(rel, kind, text, None, "", lines, len(raw), mime, sha, ""))
            stats["text"] += 1
            stats["bytes"] += len(raw)
        elif kind == "binary":
            # ★ IPC 直接传 bytes 会炸 —— base64 编码（db worker 解码后存 BLOB）
            blob_b64 = base64.b64encode(blob).decode("ascii") if blob else None
            batch.append(_row(rel, kind, None, blob_b64, "", 0, len(raw), mime, sha, ""))
            stats["binary"] += 1
            stats["bytes"] += len(raw)
        else:
            batch.append(_row(rel, kind, None, None, "", 0, len(raw), mime, sha, why))
            stats["skipped"] += 1
        stats["files"] += 1
        batch_size += len(raw)

        if batch_size >= batch_bytes or len(batch) >= batch_files:
            yield batch, stats
            batch = []
            batch_size = 0

    if batch:
        yield batch, stats
