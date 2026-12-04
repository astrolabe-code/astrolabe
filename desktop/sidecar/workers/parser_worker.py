#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ **源码解析 worker 进程**（纯计算，不碰数据库、不写文件）

由 core 通过 `worker_host.Worker("parser")` 启动。

## 严格边界（2026-12-04）

parser worker **不 import db_client**，不直接读 snapshot.db。
它需要源码时发 `source_request` 事件给 core，core 再请求 db worker 读取，
然后通过 `source_result` 回给 parser。

```text
parser --source_request--> core --db_client--> db worker
parser <--source_result-- core <-------------- db worker
```

## 为什么单独一个进程

1. **tree-sitter 是 C 扩展**：解析几万行时内存和崩溃风险都在它身上，
   ⛔ 不能和数据库同进程（会把库一起带崩）。
2. **CPU 密集、耗时长**（大项目几十秒）：留在 core 里会把保存等快请求堵死。
3. **纯函数**：`源码文本 → {nodes, edges}`，不写库、不改状态。

## 操作表

| op | 入参 | 出参 |
|---|---|---|
| `parse` | data_dir / max_seconds | 流式：`source_request` / `result` |
| `source_result` | request_id / result / error | 回传 core 读到的路径或源码 |

⚠ `workers=2`：parse 流式 handler 占一个线程，另一个线程收 `source_result`。
"""

from __future__ import annotations

import os
import secrets
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from workers import worker_host  # noqa: E402

# ★ 源码请求等待表（request_id → Event/result）
_source_lock = threading.Lock()
_pending_sources: dict[str, dict] = {}


def _request_source(emit, op: str, data_dir: str, path: str = "", paths: list[str] | None = None):
    """向 core 请求源码数据（list_paths / read_text），不碰 DB。"""
    request_id = "src_" + secrets.token_hex(8)
    slot = {"event": threading.Event(), "result": None, "error": ""}
    with _source_lock:
        _pending_sources[request_id] = slot
    try:
        emit({
            "event": "source_request",
            "request_id": request_id,
            "op": op,
            "data_dir": data_dir,
            "path": path,
            "paths": paths or [],
        })
        if not slot["event"].wait(timeout=180):
            raise TimeoutError(f"等待 core 返回源码数据超时：{op} {path}")
        if slot["error"]:
            raise RuntimeError(slot["error"])
        return slot["result"]
    finally:
        with _source_lock:
            _pending_sources.pop(request_id, None)


def op_source_result(args: dict) -> dict:
    """core 回传 source_request 的结果 → 唤醒 parse 线程。"""
    request_id = str(args.get("request_id") or "")
    with _source_lock:
        slot = _pending_sources.get(request_id)
    if slot is None:
        return {"found": False}
    slot["result"] = args.get("result")
    slot["error"] = str(args.get("error") or "")
    slot["event"].set()
    return {"found": True}


class _BatchSource:
    """parser 侧的批量读取器：每次向 core 请求 1~50 个文件正文。"""

    def __init__(self, paths: list[str], emit, data_dir: str, batch_size: int = 50):
        self.paths = [str(p or "") for p in (paths or []) if str(p or "")]
        self.emit = emit
        self.data_dir = data_dir
        self.batch_size = max(1, min(50, int(batch_size or 50)))
        self.cursor = 0
        self.cache: dict[str, str] = {}

    def _fetch(self, batch: list[str]) -> dict[str, str]:
        raw = _request_source(
            self.emit, "read_text_batch", self.data_dir, paths=batch
        )
        if isinstance(raw, dict):
            return {str(k): str(v or "") for k, v in raw.items()}
        if isinstance(raw, list):
            return {p: str(raw[i] or "") if i < len(raw) else "" for i, p in enumerate(batch)}
        return {}

    def read_one(self, rel: str) -> str:
        rel = str(rel or "")
        if rel in self.cache:
            return self.cache.pop(rel, "")

        batch: list[str] = []
        while self.cursor < len(self.paths) and len(batch) < self.batch_size:
            p = self.paths[self.cursor]
            self.cursor += 1
            if p not in self.cache:
                batch.append(p)
        if rel not in batch:
            batch.insert(0, rel)

        self.cache.update(self._fetch(batch))
        return self.cache.pop(rel, "")


def op_parse(args: dict, emit) -> None:
    """流式解析：向 core 要路径和源码，tree-sitter 解析后 emit result。"""
    try:
        from parsing import parser_bridge
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"解析器不可用：{type(exc).__name__}: {exc}") from exc

    data_dir = str(args.get("data_dir") or "").strip()
    if not data_dir:
        raise ValueError("缺少数据目录（snapshot.db 所在位置）")

    # ★ 不直接读 DB：路径和源码全部经 core 中转
    paths = _request_source(emit, "list_paths", data_dir)
    if not paths:
        raise ValueError("源码快照里没有可解析的文件")

    batch_size = int(args.get("read_batch_size") or 50)
    source = _BatchSource(paths, emit, data_dir, batch_size=batch_size)

    max_seconds = args.get("max_seconds")
    if max_seconds:
        res = parser_bridge.parse_sources(
            paths, source.read_one, max_seconds=float(max_seconds)
        )
    else:
        res = parser_bridge.parse_sources(paths, source.read_one)
    emit({"event": "result", "data": res})


op_parse.streaming = True

HANDLERS = {
    "parse": op_parse,
    "source_result": op_source_result,
}


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    worker_host.serve(HANDLERS, workers=2)


if __name__ == "__main__":
    main()
