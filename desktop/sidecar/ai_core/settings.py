#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""★★ AI 服务商配置：预设表 / 读写 ai.json / Key 打码与擦除。

从 `client.py` 拆出（2026-11-30）：换上 OpenAI SDK 后，
「配置」和「协议」是两件不同的事 —— 这里只管前者，⛔ 不碰任何请求。

## 三条铁律（沿用 client.py 的原始约定）

```
① Key 不泄露
   · 存 ASTROLABE_DATA_DIR/ai.json（⛔ 不在项目目录 ⇒ 不会被 git 带走）
   · 文件权限 600
   · 任何日志 / 异常 / 接口返回前都过一遍 redact()
② 前缀稳定
   · ⛔ 不往配置里塞时间戳 / 随机 id（会让 provider 缓存全部失效）
```

## 谁用

· `client.py`（re-export 出去，保持 `ai.public()` / `ai.save()` 等旧调用不断）
· `provider.py`（拿 active() 构造 SDK client）
· `main.py`（配置相关的 HTTP 端点）
"""

from __future__ import annotations

import json
import os
import stat
import threading
import time

import library




# ============================================================================
# 预设（选中自动填 base_url，用户只需填 key）
# ============================================================================
PRESETS: dict[str, dict] = {
    "local": {
        "label": "Ollama（本地）",
        "base_url": "http://localhost:11434/v1",
        "model": "qwen2.5-coder:7b",
                "models": [
            "qwen2.5-coder:7b",
            "qwen2.5-coder:14b",
            "qwen2.5-coder:32b",
            "llama3.2",
            "deepseek-r1:7b",
            "codellama:13b",
        ],
"needs_key": False,
    },
    "deepseek": {
        "label": "DeepSeek",
        "base_url": "https://api.deepseek.com/v1",
        "model": "deepseek-chat",
                "models": [
            "deepseek-chat",
            "deepseek-reasoner",
        ],
"needs_key": True,
    },
    "kimi": {
        "label": "Kimi（月之暗面）",
        "base_url": "https://api.moonshot.cn/v1",
        "model": "moonshot-v1-32k",
                "models": [
            "moonshot-v1-8k",
            "moonshot-v1-32k",
            "moonshot-v1-128k",
        ],
"needs_key": True,
    },
    "glm": {
        "label": "智谱 GLM",
        "base_url": "https://open.bigmodel.cn/api/paas/v4",
        "model": "glm-4-flash",
                "models": [
            "glm-4-flash",
            "glm-4-air",
            "glm-4-plus",
        ],
"needs_key": True,
    },
    "qwen": {
        "label": "通义千问",
        "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "model": "qwen-plus",
                "models": [
            "qwen-plus",
            "qwen-turbo",
            "qwen-max",
            "qwen2.5-coder-32b-instruct",
        ],
"needs_key": True,
    },
    "openai": {
        "label": "OpenAI",
        "base_url": "https://api.openai.com/v1",
        "model": "gpt-4o-mini",
                "models": [
            "gpt-4o-mini",
            "gpt-4o",
            "gpt-4.1-mini",
        ],
"needs_key": True,
    },
}

DEFAULT_ACTIVE = "local"


# ============================================================================
# 配置读写
# ============================================================================
def config_path() -> str:
    """`ai.json` 放**全局数据目录**（exe 旁的 data/），⛔ 不在项目目录里。"""
    return os.path.join(library.data_dir(), "ai.json")


def _defaults() -> dict:
    return {
        "active": DEFAULT_ACTIVE,
        "providers": {
            pid: {
                "base_url": p["base_url"],
                "model": p["model"],
                "api_key": "",
            }
            for pid, p in PRESETS.items()
        },
    }


def load() -> dict:
    """读配置；坏文件/缺字段都退回默认值（⛔ 不因为配置文件坏了就崩）。"""
    base = _defaults()
    try:
        with open(config_path(), encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:  # noqa: BLE001
        return base
    if not isinstance(raw, dict):
        return base

    active = str(raw.get("active") or DEFAULT_ACTIVE)
    if active not in PRESETS:
        active = DEFAULT_ACTIVE
    base["active"] = active

    providers = raw.get("providers")
    if isinstance(providers, dict):
        for pid, p in providers.items():
            if pid not in base["providers"] or not isinstance(p, dict):
                continue
            for field in ("base_url", "model", "api_key"):
                if isinstance(p.get(field), str):
                    base["providers"][pid][field] = p[field].strip()
    return base


# ============================================================================
# 配置快照（1 秒 TTL）
# ============================================================================
# ★ 为什么需要：一轮问答会反复要配置 —— stream_chat 的 active()、
#   get_client() 的 provider_config()、_fingerprint() 的 load()，加起来每轮 3 次
#   磁盘读；3 轮对话就是 9 次。ai.json 很小，但没必要重复读。
# ★ save() 会主动让缓存失效，所以「改完配置立刻生效」不受影响。
_cfg_at = 0.0
_cfg_val: dict | None = None
_cfg_lock = threading.Lock()


def snapshot(max_age: float = 1.0) -> dict:
    """带 TTL 的配置快照（只读，⛔ 不要直接改它）。"""
    global _cfg_at, _cfg_val
    now = time.time()
    with _cfg_lock:
        if _cfg_val is not None and (now - _cfg_at) < max_age:
            return _cfg_val
    cfg = load()
    with _cfg_lock:
        _cfg_at, _cfg_val = now, cfg
    return cfg


def _invalidate() -> None:
    global _cfg_at, _cfg_val
    with _cfg_lock:
        _cfg_at, _cfg_val = 0.0, None


def save(patch: dict) -> dict:
    """合并保存；**空 key 表示不改**（前端不会拿回明文，所以不能靠它回填）。"""
    cfg = load()
    _invalidate()  # ★ 保存后立刻失效，下一次 get() 读到新值
    patch = patch if isinstance(patch, dict) else {}

    active = patch.get("active")
    if isinstance(active, str) and active in PRESETS:
        cfg["active"] = active

    incoming = patch.get("providers")
    if isinstance(incoming, dict):
        for pid, p in incoming.items():
            if pid not in cfg["providers"] or not isinstance(p, dict):
                continue
            cur = cfg["providers"][pid]
            for field in ("base_url", "model"):
                if isinstance(p.get(field), str) and p[field].strip():
                    cur[field] = p[field].strip()
            key = p.get("api_key")
            # ★ 只有显式传了非空 key 才覆盖；传 "" / 不传 ⇒ 保留原 key
            if isinstance(key, str) and key.strip():
                cur["api_key"] = key.strip()

    path = config_path()
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    try:
        os.chmod(tmp, stat.S_IRUSR | stat.S_IWUSR)  # 600：仅本人可读
    except Exception:  # noqa: BLE001 —— Windows 上 chmod 支持有限
        pass
    os.replace(tmp, path)
    return public()


# ============================================================================
# 密钥脱敏（所有对外文本都要过这一层）
# ============================================================================
def _known_keys() -> list[str]:
    cfg = load()
    return [
        (p.get("api_key") or "").strip()
        for p in cfg["providers"].values()
        if (p.get("api_key") or "").strip()
    ]


def redact(text: str) -> str:
    """把任何已知 key 从文本里抹掉。

    ⚠ 这是最后一道闸：异常信息、HTTP 响应体、第三方库的报错都可能带上 key。
    """
    out = str(text or "")
    for key in _known_keys():
        if len(key) > 8:
            out = out.replace(key, "***")
    # 兜底：形如 sk-xxxx 的串一律打码（哪怕不是我们配置里的）
    import re

    return re.sub(r"\b(sk|pk)-[A-Za-z0-9_\-]{8,}", "***", out)


def mask(key: str) -> str:
    k = (key or "").strip()
    if not k:
        return ""
    if len(k) <= 8:
        return "***"
    return f"{k[:3]}****{k[-4:]}"


def public() -> dict:
    """对外视图：**不含 key 明文**。"""
    cfg = load()
    items = []
    for pid, preset in PRESETS.items():
        p = cfg["providers"].get(pid) or {}
        key = (p.get("api_key") or "").strip()
        items.append(
            {
                "id": pid,
                "label": preset["label"],
                "base_url": p.get("base_url") or preset["base_url"],
                "model": p.get("model") or preset["model"],
                "models": list(preset.get("models") or []),
                "needs_key": bool(preset.get("needs_key")),
                "has_key": bool(key),
                "key_masked": mask(key),
            }
        )
    return {"active": cfg["active"], "items": items, "path": config_path()}


def get(pid: str = "") -> dict:
    """某个服务商的**生效配置**（不传 = 当前 active）。含明文 key，⛔ 只在服务端内部用。

    ★ 之所以参数化：`provider.get_client(pid)` 要对**指定的** provider 生效，
      ⛔ 不能让 pid 只当缓存键、配置却永远取自 active（换 provider 后行为会诡异）。
    """
    cfg = snapshot()
    key = str(pid or cfg.get("active") or "")
    p = (cfg.get("providers") or {}).get(key) or {}
    preset = PRESETS.get(key) or {}
    return {
        "id": key,
        "label": preset.get("label") or key,
        "base_url": (p.get("base_url") or preset.get("base_url") or "").rstrip("/"),
        "model": p.get("model") or preset.get("model") or "",
        "api_key": (p.get("api_key") or "").strip(),
        "needs_key": bool(preset.get("needs_key")),
    }


def active() -> dict:
    """当前生效的服务商（`get()` 的薄包装）。"""
    return get()
