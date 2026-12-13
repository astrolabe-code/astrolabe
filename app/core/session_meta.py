"""★★ 会话元信息：登录时记下 **IP / 设备 / 时间**（2026-10-25）⚠

## ★ 所有者原话（逐字）

> 「**admin 一个用户有五个记录，太奇怪了吧？**」

根因不是「会话太多」（多设备登录本来就该有多条），
而是**那五行长得一模一样** —— 没有 IP、没有设备、没有登录时间，
分不出「这是哪台设备」，看着就像重复数据 ⚠

## ★★ 为什么用信号，而不是写在 `web/auth.py::login_user` 里

```\n登录入口有两条：\n  · POST /api/auth/login/   → 走我们的 `login_user()`\n  · POST /admin/login/      → 走 Django 自己的 `django.contrib.auth.login()`\n\n⚠ 只在 `login_user` 里写 ⇒ **后台登录的会话永远是空的**（实测第 4 行就是"—"）⚠\n⇒ 挂在 `user_logged_in` 信号上：**任何登录路径**都会记上 ✅\n```

⚠ 只用于**展示**；⛔ 任何权限判断都不读这些键 ⚠
"""

from __future__ import annotations

from django.contrib.auth.signals import user_logged_in
from django.dispatch import receiver
from django.utils import timezone

#: ★ 键名（* 下划线开头，避免和 Django 自己的键撞）⚠
SESSION_IP = "_at_ip"
SESSION_UA = "_at_ua"
SESSION_AT = "_at_at"


@receiver(user_logged_in)
def stamp_session_meta(sender, request, user, **kwargs) -> None:
    """★ 登录成功后，把来源信息写进 session（⚠ 失败绝不打断登录）⚠"""
    if request is None:  # pragma: no cover - 少数调用不带 request
        return
    try:
        from core.device import client_ip

        request.session[SESSION_IP] = (client_ip(request) or "")[:64]
        request.session[SESSION_UA] = (request.META.get("HTTP_USER_AGENT") or "")[:200]
        # ⚠ 存**本地时区**：直接存 UTC 会在后台显示成 8 小时前（踩过）⚠
        request.session[SESSION_AT] = timezone.localtime().isoformat(timespec="seconds")
    except Exception:  # pragma: no cover - 元信息失败不影响登录
        pass
