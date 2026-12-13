"""★★ **运维概览的数据来源**（2026-10-24）⚠

## ★ 为什么有这个模块

所有者：「Astrolabe 后台可以看到 kuma 的信息吗？还是我每次都要打开这两个页面」

⇒ 后台加一页把三件事汇在一起：

```
① 依赖探活   DB / Redis / Meili（* 与 /readyz 同一套判断）✅
② Kuma 监控  **只读** sqlite（挂载卷 ro）—— ⛔ 不走 iframe（Kuma 有 X-Frame-Options: SAMEORIGIN）
③ 索引状态   队列积压 / 同步进程心跳 / 上次对账日期
```

⚠ 读 Kuma 的库是**只读**（`mode=ro`）：Kuma 自己在写，⛔ 我们绝不能写它 ⚠
"""
from __future__ import annotations

import sqlite3
import time
from datetime import datetime

from django.conf import settings

#: ★ compose 把 Kuma 的数据卷只读挂到这里（见 deploy/docker-compose.yml）⚠
KUMA_DB = "/kuma-data/kuma.db"


# ---------------------------------------------------------------- 依赖探活


def _timed(fn) -> dict:
    started = time.monotonic()
    try:
        fn()
        return {"ok": True, "ms": round((time.monotonic() - started) * 1000, 1)}
    except Exception as exc:  # ⚠ 任何异常都算失败，不往外抛 ⚠
        return {
            "ok": False,
            "ms": round((time.monotonic() - started) * 1000, 1),
            "error": f"{type(exc).__name__}: {str(exc)[:100]}",
        }


def stack_checks() -> dict:
    """★ DB / Redis / Meili 三项探活（* `/readyz` 与后台概览共用）⚠"""
    import urllib.request

    from django.db import connection

    def check_db() -> None:
        with connection.cursor() as cur:
            cur.execute("SELECT 1")
            cur.fetchone()

    def check_redis() -> None:
        import redis as redis_lib

        client = redis_lib.Redis.from_url(
            settings.REDIS_URL, socket_connect_timeout=2, socket_timeout=2
        )
        try:
            if not client.ping():
                raise RuntimeError("PING 无响应")
        finally:
            client.close()

    def check_meili() -> None:
        from search import client as meili

        headers = {}
        key = meili.master_key()
        if key:
            headers["Authorization"] = f"Bearer {key}"
        request = urllib.request.Request(f"{meili.base_url()}/health", headers=headers)
        with urllib.request.urlopen(request, timeout=2) as response:
            if response.status != 200:
                raise RuntimeError(f"HTTP {response.status}")

    return {
        "db": _timed(check_db),
        "redis": _timed(check_redis),
        "meili": _timed(check_meili),
    }


# ---------------------------------------------------------------- Kuma


def kuma_monitors() -> dict:
    """★★ **只读** Kuma 的监控与最近一次心跳 ⚠

    Returns: `{"ok": bool, "items": [...], "error": str}` —— 出错也只是显示红字，
    ⛔ 绝不让后台页面 500 ⚠
    """
    import os

    if not os.path.exists(KUMA_DB):
        return {"ok": False, "items": [], "error": "Kuma 数据卷未挂载（/kuma-data）"}

    try:
        # ⚠ `mode=ro`：只读打开 —— Kuma 正在写，我们绝不能写它 ⚠
        conn = sqlite3.connect(f"file:{KUMA_DB}?mode=ro", uri=True, timeout=2)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """
            SELECT m.id, m.name, m.type, m.active, m.interval, m.url,
                   h.status AS h_status, h.msg AS h_msg, h.ping AS h_ping, h.time AS h_time
            FROM monitor m
            LEFT JOIN heartbeat h
              ON h.id = (SELECT id FROM heartbeat WHERE monitor_id = m.id ORDER BY time DESC LIMIT 1)
            WHERE m.type != 'group'
            ORDER BY m.id
            """
        ).fetchall()
        conn.close()
    except Exception as exc:  # pragma: no cover
        return {"ok": False, "items": [], "error": f"{type(exc).__name__}: {exc}"}

    items = []
    for row in rows:
        items.append(
            {
                "name": row["name"],
                "type": row["type"],
                "url": row["url"],
                "active": bool(row["active"]),
                # ⚠ 1=up 0=down，None = 还没收到过心跳 ⚠
                "status": row["h_status"],
                "msg": row["h_msg"] or "",
                "ping": row["h_ping"],
                "time": row["h_time"] or "",
                "interval": row["interval"],
            }
        )
    return {"ok": True, "items": items, "error": ""}


# ---------------------------------------------------------------- 索引


def index_stats() -> dict:
    """★ 索引队列与同步进程心跳（* 全是 Redis 里现成的 key）⚠"""
    from search import reconcile, sync

    data: dict = {}
    try:
        import redis as redis_lib

        conn = redis_lib.Redis.from_url(
            settings.REDIS_URL, socket_connect_timeout=2, socket_timeout=2
        )
        try:
            data["queue"] = int(conn.llen(sync.QUEUE_KEY))
            data["pending"] = int(conn.scard(sync.PENDING_KEY))
            data["retry"] = int(conn.zcard(sync.RETRY_KEY))
            day = conn.get(reconcile.DAY_KEY)
            data["reconcile_day"] = day.decode() if isinstance(day, bytes) else day
        finally:
            conn.close()
        data["ok"] = True
    except Exception as exc:  # pragma: no cover
        data = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

    try:
        age = reconcile.heartbeat_age()
        data["heartbeat_age"] = round(age, 1) if age is not None else None
    except Exception:
        data["heartbeat_age"] = None

    return data


def backup_status() -> dict:
    """★ 最近一次备份的产出（* 读**清单**，不碰备份文件本身）⚠

    ## ⚠★★ 2026-11-03 改：web 容器**不再挂载备份目录**

    ```
    改前  web 挂 /home/ma/backup（只读）⇒ 后台列出备份
          ⚠ 但网站被攻破时，攻击者能**读走全部备份**（含 password hash、用户数据）
    改后  宿主机定时把「文件名 / 大小 / 时间」写成一份 JSON，
          web 只挂那**一个文件** ⇒ 后台照样能看"备份是否最新"，但拿不到内容 ✅
    ```

    清单由 `deploy/systemd/astrolabe-backup-manifest.sh` 生成（建议 */30 跑一次）。

    Returns:
        `{ok, latest:{name,size,time,age_hours}, count, stale, kuma_latest, error}`
        `stale=True` ⇒ 最新备份超过 36 小时（说明 cron 没跑或脚本失败）
    """
    import json
    import os

    data: dict = {"ok": True, "items": [], "stale": False, "error": ""}
    path = os.environ.get("BACKUP_MANIFEST", "/tmp/backup-manifest.json")
    try:
        if not os.path.exists(path):
            data["ok"] = False
            data["error"] = "备份清单未生成（宿主机 astrolabe-backup-manifest 没跑过）"
            return data

        with open(path, encoding="utf-8") as fh:
            manifest = json.load(fh)

        data["generated_at"] = manifest.get("generated_at") or ""
        data["count"] = int(manifest.get("count") or 0)
        data["kuma_latest"] = manifest.get("kuma_latest") or ""

        latest = manifest.get("latest")
        if not latest:
            data["ok"] = False
            data["error"] = "还没有任何数据库备份"
            return data

        data["latest"] = {
            "name": latest.get("name", ""),
            "size": int(latest.get("size") or 0),
            "time": latest.get("time", ""),
            "age_hours": float(latest.get("age_hours") or 0),
        }
        data["stale"] = data["latest"]["age_hours"] > 36
    except Exception as exc:  # pragma: no cover
        data["ok"] = False
        data["error"] = f"{type(exc).__name__}: {exc}"
    return data


def collected_at() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")
