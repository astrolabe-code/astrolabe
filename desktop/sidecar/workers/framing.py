#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ 进程间消息的**长度前缀 + msgpack** 帧协议

所有者（2026-12-04）：「用 msgpack 就行，暂时不要用 json 了」

## 为什么不用换行分隔

消息里可能有 0x0A（换行字节）—— 文本源码里就有，二进制更多。
所以用 **4 字节长度前缀**：

```
┌──────────┬────────────────────────┐
│ 4 字节   │ N 字节 msgpack 数据     │
│ big-end  │                        │
└──────────┴────────────────────────┘
```

和 LSP 的 `Content-Length` 同一个思路，只是更紧凑。

## 为什么 msgpack

同语言（Python ↔ Python）传大量数据（20MB/批源码），JSON 序列化要
300ms/批，msgpack 约 30ms。而且 msgpack 原生支持 bytes（不用 base64）。

## 用法

```python
from workers.framing import pack_msg, read_msg, write_msg

# 写：往二进制流写一条
write_msg(proc.stdin.buffer, {"id": 1, "op": "ping"})

# 读：从二进制流读一条（阻塞，EOF 返回 None）
msg = read_msg(proc.stdout.buffer)
```

⚠ 所有协议流必须用 **binary 模式**（`sys.stdout.buffer` / `proc.stdin.buffer`），
⛔ 不能用 text 模式（encoding 会破坏二进制帧）。
"""

from __future__ import annotations

import struct
from typing import BinaryIO

import msgpack

#: 4 字节 big-endian 无符号长度
_HEADER = struct.Struct(">I")
#: 单条消息上限（64MB —— 覆盖 20MB 源码批次 + 余量）
MAX_MSG = 64 * 1024 * 1024


def pack_msg(obj) -> bytes:
    """把对象编码成一帧（含 4 字节长度头）。"""
    body = msgpack.packb(obj, use_bin_type=True)
    if len(body) > MAX_MSG:
        raise ValueError(f"消息太大：{len(body)} > {MAX_MSG}")
    return _HEADER.pack(len(body)) + body


def unpack_msg(data: bytes):
    """解码一帧的 body（不含头）。"""
    return msgpack.unpackb(data, raw=False)


def write_msg(stream: BinaryIO, obj) -> None:
    """写一帧到二进制流 + flush。"""
    stream.write(pack_msg(obj))
    stream.flush()


def read_msg(stream: BinaryIO):
    """从二进制流读一帧；EOF 返回 None。"""
    head = stream.read(_HEADER.size)
    if not head:
        return None
    if len(head) < _HEADER.size:
        raise EOFError(f"帧头不完整（{len(head)} 字节）")
    (n,) = _HEADER.unpack(head)
    if n > MAX_MSG:
        raise ValueError(f"帧太大：{n} > {MAX_MSG}")
    chunks: list[bytes] = []
    left = n
    while left > 0:
        chunk = stream.read(left)
        if not chunk:
            raise EOFError(f"帧体不完整（还差 {left} 字节）")
        chunks.append(chunk)
        left -= len(chunk)
    return unpack_msg(b"".join(chunks))
