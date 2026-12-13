"""★ `jobs` 的 AppConfig —— 只为把后台里的应用名写成中文 ⚠"""

from django.apps import AppConfig


class JobsConfig(AppConfig):
    name = "jobs"
    verbose_name = "作业"
