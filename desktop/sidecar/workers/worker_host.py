#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★★ **worker 子进程宿主**（core 侧）

## 为什么要拆

所有者（2026-12-02）：「core 这个核心只管页面渲染、调度这些就行，其他功能拆出去」
「我主要就是想把对两个数据库的操作独立成一个进程，以便其他故障不影响数据库」

慢请求（LLM 几秒、Louvain 几秒、解析几十秒）如果留在 core 里，会把**保存请求**
堵在后面（core 主循环是串行的）。拆出去后：

```
core（协议 + 路由 + 跨域编排，不碰任何库）
├─ db        SQLite + LadybugDB + 文件（唯一持有数据库的进程）
├─ ai        LLM
├─ parser    源码 → 结构
└─ recommend 图算法
```

任何 worker 崩溃都不牵连数据库文件 —— 它压根没有库句柄。

## 协议（和壳↔core 完全一样：长度前缀 + msgpack 二进制帧）

```
core → worker   {"id": 7, "op": "complete", "args": {...}}
worker → core   {"id": 7, "ok": true, "data": {...}}
                {"id": 7, "event": {...}}      ← 流式，可多行
                {"id": 7, "done": true}        ← 流式结束
                {"id": 7, "ok": false, "error": "..."}
```

## 三条硬规则

1. **worker 的 stdout 只走协议**，⛔ 不许 print 调试（会污染帧）。
2. **worker 不碰数据库**（`db` 本身除外）—— 上下文由 core 查好传过去。
3. **core 侧所有调用都有超时**，超时就 kill 并重启该 worker。

## 崩溃恢复

worker 进程退出（崩溃 / 被 kill）时，读线程收到 EOF ⇒ 给所有在飞的请求
回一个错误，并把进程标记为 None；下次请求自动重启。
"""

from __future__ import annotations

import json  # 只用于坏帧日志
from workers import framing
import os
import queue
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

# 单个请求的默认上限：LLM 慢，给足；解析另设更长的
DEFAULT_TIMEOUT = 180.0

_STREAM_END = object()


class WorkerError(RuntimeError):
    """worker 传回来的业务异常。

    ★ `error_type` 是**原异常类名**（如 `LinkError`）——
      跨进程后 Python 对象带不过来，只能靠名字还原，
      这样 core 里的 `except links.LinkError` 才继续有效。
    """

    def __init__(self, message: str, error_type: str | None = None) -> None:
        super().__init__(message)
        self.error_type = error_type


def worker_argv(name: str) -> list[str]:
    """worker 的启动命令（⛔ 不用 multiprocessing，避开 freeze_support 的坑）。

    打包后 `sys.executable` 就是主 exe ⇒ 用 `--worker=<name>` 自调用；
    开发期直接跑 `<name>_worker.py`。
    """
    if getattr(sys, "frozen", False):
        return [sys.executable, f"--worker={name}"]
    here = os.path.dirname(os.path.abspath(__file__))
    return [sys.executable, os.path.join(here, f"{name}_worker.py")]


class Worker:
    """一个 worker 子进程的代理：请求-响应配对 + 流式 + 崩溃重启。"""

    def __init__(self, name: str, timeout: float = DEFAULT_TIMEOUT):
        self.name = name
        self.timeout = timeout
        self._proc: subprocess.Popen | None = None
        self._lock = threading.Lock()          # 保护 _proc / _pending / _next_id
        self._pending: dict[int, queue.Queue] = {}
        self._next_id = 0
        self._closed = False
        # ★★ core 线程化后，多个线程会同时往同一个 worker 的 stdin 写请求帧。
        #   `write + flush` 必须整体串行，否则两行 JSON 会交错 ⇒ 协议坏掉。
        self._write_lock = threading.Lock()

    # ────────────────────────── 进程生命周期 ──────────────────────────
    def _ensure(self) -> subprocess.Popen:
        """确保子进程活着（死了就重启）。"""
        with self._lock:
            if self._closed:
                raise RuntimeError(f"{self.name} worker 已关闭")
            if self._proc is not None and self._proc.poll() is None:
                return self._proc
            argv = worker_argv(self.name)
            # ⚠ stderr 直接继承：日志走 stderr，不污染 stdout 的协议
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=None,
                text=False,          # ★ 二进制帧

                bufsize=0,   # ★ 二进制帧，不用行缓冲
                env={**os.environ, "PYTHONIOENCODING": "utf-8"},
            )
            self._proc = proc
            threading.Thread(
                target=self._read_loop,
                args=(proc,),
                daemon=True,
                name=f"{self.name}-reader",
            ).start()
            return proc

    def _read_loop(self, proc: subprocess.Popen) -> None:
        """读 worker 的输出，按 id 分发给等在 Queue 上的调用方。"""
        try:
            assert proc.stdout is not None
            stream = proc.stdout.buffer if hasattr(proc.stdout, "buffer") else proc.stdout
            while True:
                try:
                    msg = framing.read_msg(stream)
                except Exception as exc:  # noqa: BLE001
                    print(f"[{self.name}] bad frame: {exc}", file=sys.stderr, flush=True)
                    return
                if msg is None:
                    return
                rid = msg.get("id")
                with self._lock:
                    entry = self._pending.get(rid)
                # ★ entry = (proc, queue)：只投递给**本进程**发起的请求
                if entry is not None and entry[0] is proc:
                    entry[1].put(msg)
        except Exception as exc:  # noqa: BLE001
            print(f"[{self.name}] reader died: {exc}", file=sys.stderr, flush=True)
        finally:
            # ★★ 进程没了 ⇒ **只让属于它的**在飞请求失败。
            #   ⛔ 不能用 self._pending.clear()：旧读线程可能在新进程启动之后
            #      才跑到 finally，那会误清新进程的请求（实测「worker 已退出」）。
            with self._lock:
                dead = [(rid, entry[1]) for rid, entry in self._pending.items()
                        if entry[0] is proc]
                for rid, _q in dead:
                    self._pending.pop(rid, None)
                if self._proc is proc:
                    self._proc = None
            for _rid, q in dead:
                q.put({"ok": False, "error": f"{self.name} worker 已退出（可能崩溃）"})

    def _alloc_id(self) -> int:
        with self._lock:
            self._next_id += 1
            return self._next_id

    # ────────────────────────── 调用 ──────────────────────────
    def request(self, op: str, args: dict | None = None, timeout: float | None = None) -> dict:
        """同步请求：发一条，等一条结果（自动重启、超时抛错）。"""
        proc = self._ensure()
        rid = self._alloc_id()
        q: queue.Queue = queue.Queue()
        with self._lock:
            self._pending[rid] = (proc, q)
        payload = {"id": rid, "op": op, "args": args or {}}
        try:
            assert proc.stdin is not None
            # ★ 和 worker 侧的 stdout 单写者同理：多调用方必须串行写
            with self._write_lock:
                framing.write_msg(
                    proc.stdin.buffer if hasattr(proc.stdin, "buffer") else proc.stdin,
                    payload,
                )
        except Exception as exc:  # noqa: BLE001
            with self._lock:
                self._pending.pop(rid, None)
            raise RuntimeError(f"写入 {self.name} worker 失败：{exc}") from exc

        try:
            msg = q.get(timeout=timeout or self.timeout)
        except queue.Empty:
            # ★ 超时 ⇒ 直接杀掉重启：这条链已经不可信了
            self.kill()
            raise TimeoutError(f"{self.name} worker 超时（{timeout or self.timeout}s）") from None
        finally:
            # ★★ 成功 / 业务失败 / 超时**三条路径都要清** ——
            #   只在超时分支清的话，每个成功请求都会留下一个 Queue，
            #   _pending 永久增长（长跑进程的内存泄漏）。
            #   `stream()` 早就有 finally，这里补齐。
            with self._lock:
                self._pending.pop(rid, None)

        if not msg.get("ok"):
            raise WorkerError(
                str(msg.get("error") or f"{self.name} 调用失败"), msg.get("type")
            )
        return msg.get("data") or {}

    def stream(self, op: str, args: dict | None = None, timeout: float | None = None):
        """流式请求：逐条 yield 事件，直到 worker 发 `done`。"""
        proc = self._ensure()
        rid = self._alloc_id()
        q: queue.Queue = queue.Queue()
        with self._lock:
            self._pending[rid] = (proc, q)
        payload = {"id": rid, "op": op, "args": args or {}}
        try:
            assert proc.stdin is not None
            # ★ 和 worker 侧的 stdout 单写者同理：多调用方必须串行写
            with self._write_lock:
                framing.write_msg(
                    proc.stdin.buffer if hasattr(proc.stdin, "buffer") else proc.stdin,
                    payload,
                )
        except Exception as exc:  # noqa: BLE001
            with self._lock:
                self._pending.pop(rid, None)
            raise RuntimeError(f"写入 {self.name} worker 失败：{exc}") from exc

        deadline = time.time() + (timeout or self.timeout)
        try:
            while True:
                left = deadline - time.time()
                if left <= 0:
                    self.kill()
                    raise TimeoutError(f"{self.name} 流式超时")
                try:
                    msg = q.get(timeout=left)
                except queue.Empty:
                    self.kill()
                    raise TimeoutError(f"{self.name} 流式超时") from None
                if not msg.get("ok"):
                    raise WorkerError(
                        str(msg.get("error") or "流式失败"), msg.get("type")
                    )
                if msg.get("done"):
                    return
                ev = msg.get("event")
                if ev is not None:
                    yield ev
        finally:
            with self._lock:
                self._pending.pop(rid, None)

    # ────────────────────────── 收尾 ──────────────────────────
    def kill(self) -> None:
        with self._lock:
            proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            proc.kill()
        except Exception:  # noqa: BLE001
            pass

    def close(self) -> None:
        self._closed = True
        self.kill()


# ---------------------------------------------------------------- worker 侧
def serve(handlers: dict, workers: int = 1) -> None:
    """worker 进程的主循环：读一行 → 调 handler → 写回结果。

    ★ `workers` 控制并发度：
      · 1（默认）= 串行 —— **db worker 必须如此**（它持有单个 `_CONN`）；
      · >1 = 线程池 —— 给 **IO 密集型** worker（ai 等网络调用）用，
        否则 core 加了线程之后，worker 自己变成新瓶颈
        （complete 和 title 会在一个 worker 里互相排队）。
      · CPU 密集（parser / recommend）别开大：GIL 下没收益，还抢缓存。

    `handlers[op]` 的签名：
      · 普通：`fn(args: dict) -> dict`
      · 流式：`fn(args: dict, emit: Callable[[dict], None]) -> None`
        （把自己标成 `fn.streaming = True`）

    ⚠ 这里的 stdout **只能**写协议 JSON —— print 调试一律走 stderr。
    """
    out_lock = threading.Lock()

    _out = sys.stdout.buffer if hasattr(sys.stdout, "buffer") else sys.stdout

    def write(msg: dict) -> None:
        with out_lock:
            framing.write_msg(_out, msg)

    def handle_one(req: dict) -> None:
        rid = req.get("id")
        op = str(req.get("op") or "")
        args = req.get("args") or {}
        fn = handlers.get(op)
        if fn is None:
            write({"id": rid, "ok": False, "error": f"未知操作：{op}"})
            return

        try:
            if getattr(fn, "streaming", False):
                def emit(ev: dict, _rid=rid) -> None:
                    write({"id": _rid, "ok": True, "event": ev})

                fn(args, emit)
                write({"id": rid, "ok": True, "done": True})
            else:
                data = fn(args)
                write({"id": rid, "ok": True, "data": data})
        except Exception as exc:  # noqa: BLE001
            # ⚠ 任何异常都要转成一条错误响应，⛔ 不能带着栈死掉
            # ★ 带上类名：调用方据此还原成同类异常（except LinkError 才能命中）
            write(
                {
                    "id": rid,
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                    "type": type(exc).__name__,
                }
            )

    pool = ThreadPoolExecutor(max_workers=max(1, workers)) if workers > 1 else None
    try:
        _stdin = sys.stdin.buffer if hasattr(sys.stdin, "buffer") else sys.stdin
        while True:
            try:
                req = framing.read_msg(_stdin)
            except Exception as exc:  # noqa: BLE001
                print(f"[worker] bad frame: {exc}", file=sys.stderr, flush=True)
                break
            if req is None:
                break
            if pool is not None:
                pool.submit(handle_one, req)
            else:
                handle_one(req)
    finally:
        # stdin 断了之后等已在飞的请求收尾，⛔ 不丢响应
        if pool is not None:
            pool.shutdown(wait=True)
