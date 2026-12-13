"""★ `core` 的 AppConfig —— **只为了在启动时注册信号** ⚠"""

from django.apps import AppConfig


class CoreConfig(AppConfig):
    name = "core"
    verbose_name = "内容"

    def ready(self):
        # ⚠ 必须 import：* 信号是在 `search.sync` 模块导入时注册的 ⚠
        from search import sync  # noqa: F401

        # ★ 登录时把 IP / 设备 / 时间写进 session（* 后台「在线会话」要显示）⚠
        from core import session_meta  # noqa: F401
