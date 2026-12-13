"""★★ 后台「在线会话」—— 谁现在登录着（2026-10-25）⚠

## ★ 所有者原话（逐字）

> 「我在上面地方查看那些用户在线呢？」

## ★ 为什么要读 Django 自己的 session 表

换成 session 认证后，「谁在线」的**唯一事实来源**就是 `django_session` ⚠
⛔ 不另建表、⛔ 不缓存 —— 两处记状态早晚对不上（`U4.8` 纪律）✅

## ★ 能做什么

```\n看到：用户名 / 到期时间 / 剩余多久 / 会话标识前 8 位\n能做：勾选 → 踢下线（删 session 行 ⇒ 对方下一次请求就是 401）⚠\n```

⚠ 会话标识**只显示前 8 位**：完整 key 等于对方的登录凭证，⛔ 不该出现在页面上 ⚠
"""
from __future__ import annotations

from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.utils import timezone


def online_sessions(limit: int = 200) -> tuple[list[dict], int]:
    """★★ 当前**所有未过期**的会话（含会话里的用户）⚠

    ⚠ 遍历 + 解码：session_data 是压缩+base64，**没法用 SQL 过滤**
      （`_auth_user_id` 在编码后的串里，字面匹配不上 —— 踩过）⚠
    ⚠ 单机部署会话数在百级 ⇒ 一次遍历 < 10ms，可接受 ⚠

    ## ★★ 为什么要过滤「孤儿会话」

    ⚠ 实测发现库里躺着 **180 个会话**，绝大多数是**用户已被删除**留下的
      （冒烟脚本 `force_login` 建的）—— 它们永远不会再用到，列出来只会干扰判断 ⚠
    ⇒ 只返回**用户还存在**的会话；孤儿的数量单独返回，交给「清理无效会话」处理 ✅

    Returns: `(rows, orphan_count)`
    """
    now = timezone.now()
    rows = []
    ids = set()
    for sess in Session.objects.filter(expire_date__gt=now).only("pk", "session_data", "expire_date"):
        try:
            data = sess.get_decoded()
        except Exception:  # pragma: no cover - 坏会话跳过
            continue
        uid = data.get("_auth_user_id")
        if uid is None:
            continue  # ⚠ 没有用户的会话（匿名）不列，那不是"在线用户"⚠
        rows.append(
            {
                "key": sess.pk,
                "user_id": str(uid),
                "expire_date": sess.expire_date,
                # ★ 登录时写进去的元信息（* 老会话没有 ⇒ 显示 "—"）⚠
                "ip": data.get("_at_ip") or "",
                "ua": data.get("_at_ua") or "",
                "login_at": data.get("_at_at") or "",
            }
        )
        ids.add(str(uid))

    # ★ 一次性取用户名（* 避免 N+1）⚠
    names = dict(
        get_user_model()
        .objects.filter(pk__in=[int(i) for i in ids if str(i).isdigit()])
        .values_list("pk", "username")
    )

    alive: list[dict] = []
    orphans = 0
    for r in rows:
        uid = int(r["user_id"]) if str(r["user_id"]).isdigit() else None
        name = names.get(uid) if uid is not None else None
        if name is None:
            orphans += 1          # ⚠ 用户已删除 ⇒ 孤儿会话，不列 ⚠
            continue
        r["username"] = name
        r["left"] = _human_left(r["expire_date"])
        r["device"] = _device_label(r["ua"])
        alive.append(r)

    # ★★ 2026-10-25 调整：**登录时间倒序**（最近的在最上面）⚠
    #   · · 原来按「到期早」排 ⇒ 新建的会话到期最晚，被挤到**最后一页**，
    #     刚登录完在列表里找不到自己（* 实测踩到）⚠
    #   · · 没有登录时间的旧会话排在最后（* 它们本来也分不清）⚠
    alive.sort(key=lambda r: (r["login_at"] or "", r["expire_date"]), reverse=True)
    return alive[:limit], orphans


def _device_label(ua: str) -> str:
    """★ 把 User-Agent 压成一句人话（* 表格里放不下整串）⚠

    ```
    Mozilla/5.0 (X11; Linux x86_64) … Chrome/131.0 …  ⇒  Chrome / Linux
    Mozilla/5.0 (iPhone; …) … Mobile/15E148 Safari  ⇒  Safari / iOS
    Uptime-Kuma/2.5.7                              ⇒  Uptime-Kuma
    ```

    """
    if not ua:
        return "—"
    low = ua.lower()

    # ★ 先认浏览器（顺序有讲究：Edge/Chrome 的 UA 里都带 Safari）⚠
    if "edg/" in low:
        browser = "Edge"
    elif "firefox/" in low:
        browser = "Firefox"
    elif "chrome/" in low and "safari/" in low:
        browser = "Chrome"
    elif "safari/" in low:
        browser = "Safari"
    elif "curl/" in low:
        browser = "curl"
    elif "python" in low or "uptime" in low:
        browser = "脚本"
    else:
        browser = "未知"

    if "iphone" in low or "ipad" in low:
        os_name = "iOS"
    elif "android" in low:
        os_name = "Android"
    elif "windows" in low:
        os_name = "Windows"
    elif "mac os" in low or "macintosh" in low:
        os_name = "macOS"
    elif "linux" in low:
        os_name = "Linux"
    else:
        os_name = ""

    return f"{browser} / {os_name}" if os_name else browser


def _human_left(expire) -> str:
    """★ 还剩多久（* 给用户看的，不是给机器看的）⚠"""
    seconds = max(0, int((expire - timezone.now()).total_seconds()))
    if seconds >= 86400:
        return f"{seconds // 86400} 天"
    if seconds >= 3600:
        return f"{seconds // 3600} 小时"
    if seconds >= 60:
        return f"{seconds // 60} 分钟"
    return "不到 1 分钟"


def kick(keys: list[str]) -> int:
    """★★ **踢下线** —— 删掉这些会话（对方下一次请求即 401）⚠

    ⚠ 只删 session 行，不碰账号本身（要停号请用「用户 → 禁止登录」）⚠
    """
    keys = [k for k in keys if k]
    if not keys:
        return 0
    deleted, _ = Session.objects.filter(pk__in=keys).delete()
    return deleted


def purge_dead() -> tuple[int, int]:
    """★★ **清理无效会话**：过期的 + 用户已删除的 ⚠

    ```\n    过期         expire_date < now
    孤儿         _auth_user_id 指向已不存在的用户
    ```\n
    ⚠ 只删**确实没用**的，⛔ 不碰任何有效会话 ⚠
    Returns: `(过期数, 孤儿数)`
    """
    expired, _ = Session.objects.filter(expire_date__lt=timezone.now()).delete()

    alive_users = set(
        str(x) for x in get_user_model().objects.values_list("pk", flat=True)
    )
    dead_keys = []
    for sess in Session.objects.only("pk", "session_data"):
        try:
            uid = sess.get_decoded().get("_auth_user_id")
        except Exception:  # pragma: no cover
            dead_keys.append(sess.pk)
            continue
        if uid is None or str(uid) not in alive_users:
            dead_keys.append(sess.pk)
    orphans, _ = Session.objects.filter(pk__in=dead_keys).delete() if dead_keys else (0, None)
    return expired, orphans
