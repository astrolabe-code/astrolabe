#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ 模型能力表：哪些服务商支持什么（只有数据和判断，⛔ 不发请求）。

为什么单独一个文件（所有者 2026-11-30）：

> 「能力表放 models.py 里，新建一个 models.py 就行。」

## 为什么需要它

各家「OpenAI 兼容层」的兼容深度差别很大：

| 能力 | 谁支持 |
|---|---|
| `response_format: json_schema`（严格模式） | OpenAI、DeepSeek（部分）、智谱 GLM-4 系列 |
| `response_format: json_object`（宽松） | 大多数云端；Ollama `/v1` 不可靠 |
| `reasoning_content`（思考回流） | DeepSeek reasoner、部分国产推理模型 |
| `stream_options.include_usage` | 云端基本支持；Ollama 可能直接忽略 |

⇒ **不靠 try/except 逐次试**（白白多花一次请求），而是查表决定发什么。

## 降级链（结构化输出）

```
1. json_schema(strict=True)   ← 最强约束，模型必须产出合法 JSON
2. json_object                ← 只保证是 JSON，字段靠 prompt
3. 纯 prompt + _extract_json  ← 最后兜底（本地 Ollama 走这条）
```

`pick_response_format()` 按 provider 能力返回第 1 或第 2 级；
返回 None 表示只能走第 3 级 —— 调用方保留原有的 `_extract_json` 兜底。
"""

from __future__ import annotations

# ============================================================================
# 能力表
# ============================================================================
# json_schema   : 支持 response_format={"type":"json_schema", strict:True}
# json_object   : 支持 response_format={"type":"json_object"}
# reasoning     : 是否可能返回 reasoning_content（None = 未知，取了也不报错）
# usage_stream  : 支持 stream_options={"include_usage": True}
CAPS: dict[str, dict] = {
    "openai": {
        "json_schema": True,
        "json_object": True,
        "reasoning": True,   # o 系列 / gpt-5 系列
        "usage_stream": True,
    },
    "deepseek": {
        "json_schema": True,   # 新版支持；旧版忽略该字段，退化成 json_object 行为
        "json_object": True,
        "reasoning": True,     # deepseek-reasoner 会吐 reasoning_content
        "usage_stream": True,
    },
    "kimi": {
        "json_schema": False,
        "json_object": True,
        "reasoning": None,
        "usage_stream": True,
    },
    "glm": {
        "json_schema": False,
        "json_object": True,
        "reasoning": None,
        "usage_stream": True,
    },
    "qwen": {
        "json_schema": False,
        "json_object": True,
        "reasoning": None,
        "usage_stream": True,
    },
    "local": {
        # ★ Ollama 的 /v1 对 response_format 支持不可靠（它原生的约束是 format 参数）
        #   ⇒ 一律走 prompt + _extract_json 兜底
        "json_schema": False,
        "json_object": False,
        "reasoning": True,     # deepseek-r1:7b 这类本地推理模型会吐
        "usage_stream": False,  # include_usage 可能被忽略 ⇒ usage 为 None 是正常的
    },
}

# 未知 provider 的保守默认：什么都不敢保证
DEFAULT_CAPS: dict = {
    "json_schema": False,
    "json_object": False,
    "reasoning": None,
    "usage_stream": False,
}


def caps(pid: str) -> dict:
    """取某个服务商的能力（未知的走保守默认）。"""
    return CAPS.get(str(pid or "").strip(), DEFAULT_CAPS)


def supports(pid: str, feature: str) -> bool:
    """单项能力判断。"""
    return bool(caps(pid).get(str(feature or ""), False))


# ============================================================================
# 结构化输出：按能力挑 response_format
# ============================================================================
def pick_response_format(pid: str, schema: dict, name: str = "result") -> dict | None:
    """按服务商能力挑最合适的 `response_format`。

    | 返回 | 含义 |
    |---|---|
    | `{"type": "json_schema", ...}` | 最强约束（strict） |
    | `{"type": "json_object"}` | 只保证是 JSON，字段靠 prompt 约束 |
    | `None` | 不支持 ⇒ 调用方走「纯 prompt + _extract_json」兜底 |

    ⚠ `strict=True` 要求 schema 里每个 object 都写 `additionalProperties: False`
      且 `required` 列全字段 —— 调用方自己保证，这里不校验。
    """
    c = caps(pid)
    if c.get("json_schema") and schema:
        return {
            "type": "json_schema",
            "json_schema": {"name": str(name or "result"), "strict": True, "schema": schema},
        }
    if c.get("json_object"):
        return {"type": "json_object"}
    return None


def stream_options(pid: str) -> dict | None:
    """流式请求里要不要带 `include_usage`。

    ⛔ 不支持的 provider 传了可能报 400，所以查表决定。
    """
    return {"include_usage": True} if caps(pid).get("usage_stream") else None
