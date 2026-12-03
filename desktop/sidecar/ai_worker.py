#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ **AI worker 进程**（纯 LLM，不碰任何数据库）

由 core 通过 `worker_host.Worker("ai")` 启动，走换行分隔 JSON 协议。

## 职责边界

✅ 做：组装 messages、调 LLM、清洗结果（brief / clean_title）
❌ 不做：读图库、读笔记文件、分配编号 —— **上下文由 core 查好传进来**

## 操作表

| op | 入参 | 出参 |
|---|---|---|
| `complete` | node / snippet / lang / up / down / doc / before / kind | `{text}` |
| `title` | body / kind | `{title}` |
| `probe` | provider | `{ok, detail, latency_ms}` |
| `models` | provider | `{provider, models, hint}` |
| `config_get` | — | 配置（已打码） |
| `config_save` | patch | 保存后的配置（已打码） |

⚠ stdout 只写协议 JSON；调试一律 stderr。
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ai_core.client as ai  # noqa: E402
import worker_host  # noqa: E402
from ai_core.provider import reset_clients  # noqa: E402


# ────────────────────────────── handlers ──────────────────────────────
def op_complete(args: dict) -> dict:
    """行内补全。上下文（node/snippet/上下游）全由 core 传进来。"""
    before = str(args.get("before") or "")
    messages = ai.build_complete_messages(
        args.get("node") or {},
        str(args.get("snippet") or ""),
        str(args.get("lang") or ""),
        args.get("up") or [],
        args.get("down") or [],
        str(args.get("doc") or ""),
        before,
        str(args.get("kind") or ""),
    )
    # ★ 生成允许它写够，但只回「一眼能看完」的开头
    # ★ after=作者已写的尾部：模型常把它抄一遍，由 brief 剥掉
    return {"text": ai.brief(ai.chat_once(messages, max_tokens=60), after=before[-30:])}


def op_title(args: dict) -> dict:
    text = str(args.get("body") or "").strip()
    if not text:
        raise ValueError("正文为空")
    messages = ai.build_title_messages(text, str(args.get("kind") or ""))
    return {"title": ai.clean_title(ai.chat_once(messages, max_tokens=40))}


def op_probe(args: dict) -> dict:
    return ai.probe(str(args.get("provider") or ""))


def op_models(args: dict) -> dict:
    return ai.list_models(str(args.get("provider") or ""))


def op_config_get(_args: dict) -> dict:
    return ai.public()


def op_config_save(args: dict) -> dict:
    # ★ 保存成功后让旧连接**退役**（⛔ 不是立刻 close —— 流式请求可能正在用）
    result = ai.save(args.get("patch") or {})
    reset_clients()
    return result


HANDLERS = {
    "complete": op_complete,
    "title": op_title,
    "probe": op_probe,
    "models": op_models,
    "config_get": op_config_get,
    "config_save": op_config_save,
}


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    # ★ AI 是 IO 密集（等网络）：core 已线程化，这里不并发就会变成新瓶颈
    #   —— complete 和 title 会在同一个 worker 里互相排队。
    #   ⚠ openai SDK 的 client 池本身有锁，多线程共用安全。
    worker_host.serve(HANDLERS, workers=4)


if __name__ == "__main__":
    main()
