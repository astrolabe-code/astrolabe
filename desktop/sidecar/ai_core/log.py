#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""诊断日志（写 stderr；stdout 是 JSON 协议，⛔ 不能混）。"""

import sys

def _log(*parts) -> None:
    """诊断日志写 stderr（stdout 是 JSON 协议，⛔ 不能混）。

    所有者原话（2026-11-19）：「你要写个日志不要瞎猜呀。代码写的应该有问题」
    ⇒ 出题链路的每一步都留痕：路由命中 / 缓存 / 节点 / 每次事件。
    """
    try:
        sys.stderr.write("[astrolabe] " + " ".join(str(x) for x in parts) + "\n")
        sys.stderr.flush()
    except Exception:  # noqa: BLE001
        pass
