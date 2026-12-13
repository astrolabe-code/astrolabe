"""★ `graph` 的 AppConfig —— 只为把后台里的应用名写成中文 ⚠"""

from django.apps import AppConfig


class GraphConfig(AppConfig):
    name = "graph"
    verbose_name = "图谱"
