"""Astrolabe · **站点保护模式**（保命开关 · 2026-11-04）

## 它解决什么

```
被人拿脚本刷（花钱雇人的那种）时，最要紧的不是"反击"，而是**让站点活着**：
  · 已登录用户（尤其是 admin）照常使用
  · 未登录访客只能**只读浏览**，不能搜索、不能登录、不能写
  ⇒ 后端最贵的两个入口（搜索、解析提交）立刻断流，CPU/DB 压力骤降
```

## 为什么用**文件**而不是数据库 / Redis

```
打 DDoS 时数据库或 Redis 可能正忙、甚至已挂
⇒ 状态必须存在"读取不依赖任何服务"的地方
⇒ 一个文件：os.path.exists() 是 O(1)，永远不会成为新的故障点
```

## 文件在哪

```
容器内   /app/data/uploads/.runtime/maintenance.flag   （uploads 是 rw 挂载）
宿主机   /home/ma/astrolabe/data/uploads/.runtime/maintenance.flag
切换     deploy/maintenance.sh on|off|status（SSH 上执行，永远最高优先级）
```

⚠ 文件存在 = 保护模式**开**；不存在 = 正常。

## 判定顺序（见 `web/middleware.ProtectModeMiddleware`）

```
① 保护模式关             ⇒ 一切照旧
② 已登录且 is_staff      ⇒ 放行（admin 必须能进来解除，见所有者原话）
③ /healthz /readyz       ⇒ 放行（监控要靠它）
④ /api/auth/login/       ⇒ 放行到视图，由视图判断"是不是 staff"（非 staff 拒绝）
⑤ 无 q 的 GET            ⇒ 放行（只读浏览）
⑥ 其余（搜索/写/登录/注册）⇒ 503
```
"""

from __future__ import annotations

import os
import time

from django.conf import settings

#: 缓存 1 秒 —— ⚠ 每个请求都 stat 一次也可以，但没必要；1 秒足够"立刻生效"
_CACHE: dict[str, float | bool] = {"at": 0.0, "on": False}
_TTL = 1.0


def flag_path() -> str:
    """★ 保护模式标志文件的位置（env 优先，便于测试与换机器）"""
    return os.environ.get("MAINTENANCE_FLAG") or getattr(
        settings, "MAINTENANCE_FLAG", "/app/data/uploads/.runtime/maintenance.flag"
    )


def is_on() -> bool:
    """★★ 保护模式是否开启（* 读不到就当作"关"，⛔ 不让它自己把站点锁死）"""
    now = time.monotonic()
    if now - float(_CACHE["at"]) < _TTL:
        return bool(_CACHE["on"])

    try:
        on = os.path.exists(flag_path())
    except Exception:  # noqa: BLE001 —— 任何异常都按"关"处理
        on = False

    _CACHE["at"] = now
    _CACHE["on"] = on
    return on


def enable(actor: str = "") -> bool:
    """★★ 打开保护模式（* 后台按钮与 CLI 都走这里）

    Returns:
        True = 本次真的从"关"变成"开"；False = 本来就是开的（幂等）

    ⚠ 文件权限必须是 0644：容器里以 uid 1001 运行，读不到 0600 的文件
    """
    path = flag_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    existed = os.path.exists(path)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(f"protect mode enabled by {actor or 'unknown'}\n")
    try:
        os.chmod(path, 0o644)
        os.chmod(os.path.dirname(path), 0o755)
    except OSError:
        pass
    reset_cache()
    return not existed


def disable() -> bool:
    """★ 关闭保护模式（幂等）"""
    existed = os.path.exists(flag_path())
    try:
        os.remove(flag_path())
    except FileNotFoundError:
        pass
    reset_cache()
    return existed


def reset_cache() -> None:
    """★ 测试用：强制下一次重新读盘"""
    _CACHE["at"] = 0.0
    _CACHE["on"] = False
