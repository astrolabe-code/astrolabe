#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ OpenAI SDK 的薄封装：只接管「传输 + 协议」，⛔ 不管业务。

所有者原话（2026-11-30）：

> 「现在 SDK 只接管「传输 + 协议」这一层。注意不要顺手把
>   pydantic-ai / openai-agents 加进来。」

## 职责边界

| 归这里 | 不归这里 |
|---|---|
| Client 构造与复用 | prompt 组装 |
| 流式 chunk → 内部 event | agent 循环 / 取消策略 |
| SDK 异常 → 用户能懂的中文 | 业务判断（要不要重试由调用方定） |
| stdout 降噪 | 配置读写（在 settings.py） |

## 三个必须记住的坑

1. `delta.reasoning_content` **不在类型定义里** —— 它是 pydantic 的
   `extra="allow"` 字段，只能从 `delta.model_extra` 取。
2. 最后一个 chunk 的 `choices` 是 `[]`（只有 usage）⇒ 直接 `choices[0]` 会 IndexError。
3. `finish_reason == "length"` = 被 max_tokens 截断（推理模型吃思考时高发），
   ⛔ 不能当正常结束 —— 用户会看到「答到一半没了」。
"""

from __future__ import annotations

import json
import logging
import threading
from typing import Any

import openai as _oai
from openai import OpenAI, Timeout

from ai_core.settings import get as provider_config, snapshot

# ============================================================================
# stdout 隔离：sidecar 的 stdout 是 JSON 协议，⛔ 不能让 SDK 往里打日志
# ============================================================================
for _name in ("openai", "httpx", "httpcore", "httpx2", "httpcore2"):
    logging.getLogger(_name).setLevel(logging.WARNING)

# ============================================================================
# Client 池：每家一个实例（连接复用在这里，⛔ 不要每次请求都 new）
# ============================================================================
_clients: dict[str, OpenAI] = {}
_pool_lock = threading.Lock()
_stamp: str = ""


def _fingerprint() -> str:
    """配置指纹：变了就把池子整个清掉重建。

    ⚠ 只取「会影响连接」的部分；key 不进指纹（只记长度），免得明文满天飞。
    """
    try:
        # ★ 用带 TTL 的快照：一轮问答里 active / provider_config / 这里
        #   会各要一次配置，不缓存就是 3 次磁盘读
        cfg = snapshot()
    except Exception:  # noqa: BLE001 —— 配置读不出来时退化为「每次重建」
        return ""
    items = []
    for pid, p in (cfg.get("providers") or {}).items():
        items.append(
            [
                pid,
                str(p.get("base_url") or ""),
                str(p.get("model") or ""),
                len(str(p.get("api_key") or "")),
            ]
        )
    items.sort()
    return json.dumps([cfg.get("active"), items], ensure_ascii=False, sort_keys=True)


def reset_clients() -> None:
    """配置改动（settings.save）后调用：丢掉旧连接。"""
    global _stamp
    with _pool_lock:
        for c in _clients.values():
            try:
                c.close()
            except Exception:  # noqa: BLE001
                pass
        _clients.clear()
        _stamp = ""


def get_client(pid: str | None = None) -> OpenAI:
    """拿当前 provider（或指定 pid）的 SDK client。

    缓存策略：`_clients[pid]` + 配置指纹。指纹变了整体重建，
    所以 `settings.save()` 之后即使忘了调 `reset_clients()` 也不会用旧配置。
    """
    global _stamp
    # ★ 按**指定的** provider 取配置（不传 = 当前 active），⛔ 不是「pid 只当缓存键」
    act = provider_config(pid or "")
    key = str(act.get("id") or "")
    fp = _fingerprint()

    with _pool_lock:
        if fp != _stamp:
            for c in _clients.values():
                try:
                    c.close()
                except Exception:  # noqa: BLE001
                    pass
            _clients.clear()
            _stamp = fp
        hit = _clients.get(key)
        if hit is not None:
            return hit

        base = str(act.get("base_url") or "").rstrip("/")
        if not base:
            raise RuntimeError("AI 配置不完整（缺 base_url）")
        if act.get("needs_key") and not act.get("api_key"):
            raise RuntimeError("还没有填 API Key（设置 → AI）")

        client = OpenAI(
            base_url=base,
            # ⚠ SDK 不接受 None；本地 Ollama 不给 key 会抛 OpenAIError ⇒ 兜占位串
            api_key=str(act.get("api_key") or "not-needed"),
            # 原来是 urllib 的 socket 超时，语义不同：这里分连接/读/写/取连接
            # ⚠ SDK 3.x 要求四项都给（少给 pool 会抛 Timeout 校验错误）
            timeout=Timeout(connect=10, read=90, write=30, pool=10),
            # 408/409/429/5xx/连接失败才重试；一旦开始 yield chunk 就不再重试
            max_retries=2,
        )
        _clients[key] = client
        return client


# ============================================================================
# chunk → 内部 event
# ============================================================================
def _num(v: Any) -> int:
    try:
        return int(v or 0)
    except Exception:  # noqa: BLE001
        return 0


def usage_event(u: Any) -> dict | None:
    """SDK 的 CompletionUsage → 现有的 usage 事件形状。

    ⚠ 本地 Ollama 可能不返回 usage（`include_usage` 被忽略）⇒ 返回 None，
      调用方记 null 即可，⛔ 不要报错。
    """
    if u is None:
        return None
    pin = _num(getattr(u, "prompt_tokens", 0))
    pout = _num(getattr(u, "completion_tokens", 0))
    total = _num(getattr(u, "total_tokens", 0)) or (pin + pout)

    # ★ 各家缓存字段不一致，都要认（extra="allow" 的顶层字段在 model_extra 里）
    #   ① OpenAI / 新版兼容层：prompt_tokens_details.cached_tokens
    #   ② DeepSeek：顶层 prompt_cache_hit_tokens / prompt_cache_miss_tokens
    extra = getattr(u, "model_extra", None) or {}

    hit = 0
    pdet = getattr(u, "prompt_tokens_details", None)
    if pdet is not None:
        hit = _num(getattr(pdet, "cached_tokens", 0))
    if not hit:
        hit = _num(extra.get("prompt_cache_hit_tokens"))

    miss = _num(extra.get("prompt_cache_miss_tokens"))
    if not miss:
        miss = max(0, pin - hit) if pin else 0

    write = _num(extra.get("prompt_cache_write_tokens") or extra.get("cache_write_tokens"))

    think = 0
    cdet = getattr(u, "completion_tokens_details", None)
    if cdet is not None:
        think = _num(getattr(cdet, "reasoning_tokens", 0))
    if not think:
        think = _num(extra.get("reasoning_tokens"))

    return {
        "event": "usage",
        "in": pin,
        "out": pout,
        "total": total,
        "hit": hit,
        "miss": miss,
        "write": write,
        "think": think,
        "response": max(0, pout - think),
    }


def chunk_events(chunk: Any) -> list[dict]:
    """一个流式 chunk → 0~2 条内部事件（think / delta）。

    ⛔ 不处理 tool_calls（多轮循环的事，调用方按 index 累积）；
    ⛔ 不处理 usage（它在 choices 为空的 chunk 上）。
    """
    out: list[dict] = []
    choices = getattr(chunk, "choices", None)
    # ★ 最后一个 chunk 只有 usage，choices 是 []
    if not choices:
        return out

    ch = choices[0]
    d = getattr(ch, "delta", None)
    if d is None:
        return out

    # ★ reasoning_content 是 extra 字段，类型定义里没有
    extra = getattr(d, "model_extra", None) or {}
    think = extra.get("reasoning_content") or extra.get("reasoning")
    if think:
        out.append({"event": "think", "text": str(think)})

    content = getattr(d, "content", None)
    if content:
        out.append({"event": "delta", "text": str(content)})

    return out


def finish_reason(chunk: Any) -> str | None:
    """取 finish_reason（只在带 choices 的 chunk 上有值）。"""
    choices = getattr(chunk, "choices", None)
    if not choices:
        return None
    return getattr(choices[0], "finish_reason", None)


def delta_tool_calls(chunk: Any) -> list:
    """取本 chunk 的 tool_calls 分片（可能为空）。"""
    choices = getattr(chunk, "choices", None)
    if not choices:
        return []
    d = getattr(choices[0], "delta", None)
    if d is None:
        return []
    return list(getattr(d, "tool_calls", None) or [])


def _err_detail(e: BaseException) -> str:
    """尽量从 SDK 异常里挖出服务商的原话。"""
    body = getattr(e, "body", None)
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict):
            m = err.get("message") or err.get("msg")
            if m:
                return str(m)[:300]
        if isinstance(err, str) and err:
            return err[:300]
        m = body.get("message")
        if m:
            return str(m)[:300]
    txt = str(e or "").strip()
    return txt[:300]


def map_error(exc: BaseException) -> RuntimeError:
    """把 SDK 异常翻译成一句人话（最后统一过 redact，防 key 泄漏）。"""
    from ai_core.settings import redact  # 延迟 import，避免环

    e = exc
    # ★★ 顺序要紧：SDK 里 APITimeoutError 继承 APIConnectionError，
    #    先判 Connection 会让所有超时都报成「连不上」（最高频的失败路径指错方向）
    if isinstance(e, _oai.APITimeoutError):
        msg = "首字超时。本地大模型在 CPU 上可能需要更久，请稍后重试"
    elif isinstance(e, _oai.APIConnectionError):
        msg = (
            "连不上 AI 服务。本地模型请先运行 `ollama serve`；"
            "远程服务商可能要求把 OLLAMA_HOST 设为 0.0.0.0"
        )
    elif isinstance(e, _oai.AuthenticationError):
        msg = "API Key 无效"
    elif isinstance(e, _oai.NotFoundError):
        msg = "模型名或地址不对（base_url 需要带 /v1）"
    elif isinstance(e, _oai.RateLimitError):
        msg = "请求太频繁（限流），请稍后再试"
    elif isinstance(e, _oai.InternalServerError):
        msg = "服务商内部错误（5xx），请稍后再试"
    elif isinstance(e, _oai.BadRequestError):
        detail = _err_detail(e)
        msg = f"请求被拒绝：{detail}" if detail else "请求被拒绝（400）"
    elif isinstance(e, _oai.APIStatusError):
        detail = _err_detail(e)
        code = getattr(e, "status_code", "")
        msg = f"AI 服务返回 {code}：{detail}" if detail else f"AI 服务返回 {code}"
    elif isinstance(e, _oai.OpenAIError):
        msg = f"AI 调用失败：{_err_detail(e)}"
    else:
        msg = str(e)

    return RuntimeError(redact(str(msg)))


# ============================================================================
# 流式用量开关
# ============================================================================
def include_usage(pid: str) -> dict | None:
    """流式请求要不要带 `stream_options={"include_usage": True}`。

    ⚠ 不加就完全拿不到 usage；但**本地 Ollama 会忽略它**（有的兼容层甚至直接
      400），所以本地不传 —— 上层拿到 usage 为 None 时按「无统计」处理，
      ⛔ 不要报错。

    ★ 这里只有一个判断，所以不再单开 models.py 能力表
      （所有者 2026-11-30：「models.py 没必要，这只是在假设 ai 能不能返回 json，
        我现在几乎不用 json，只要前缀正确用正则提取就完了」）。
    """
    return None if str(pid or "") == "local" else {"include_usage": True}
