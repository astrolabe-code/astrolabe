"""★★ 后台：**基图与仓库**（2026-10-25）⚠

## ★ 为什么只注册这两张

```\nRepo / BaseGraph   几行到几十行 ⇒ 适合后台看「这张图从哪拉的、许可核验结果是什么」✅\nNode / Edge        几十万行级别 ⇒ ⛔ 不进后台（列表页会卡死，也没人会一页页翻）⚠\n```

> 所有者：「基图/仓库 2 个基图、1 个仓库，**看不出"这张图从哪拉的、什么时候"**」

⚠ **全只读** —— 图由解析作业产出，后台手改会让索引和数据库对不上 ⚠
"""

from __future__ import annotations

from django.contrib import admin

from graph.models import BaseGraph, Repo


class ReadOnlyAdmin(admin.ModelAdmin):
    """★ 只读基类（⚠ 必须显式放行查看，否则详情页会被一并禁掉）⚠"""

    def has_view_permission(self, request, obj=None):
        return True

    def has_change_permission(self, request, obj=None):
        return False

    def has_add_permission(self, request):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(Repo)
class RepoAdmin(ReadOnlyAdmin):
    list_display = ("repo_id", "repo_full_name", "provider")
    search_fields = ("repo_full_name",)
    search_help_text = "输入仓库全名（owner/repo）"
    ordering = ("repo_full_name",)
    list_per_page = 20
    readonly_fields = [f.name for f in Repo._meta.fields]

    @admin.display(description="编号", ordering="id")
    def repo_id(self, obj):
        return obj.pk


@admin.register(BaseGraph)
class BaseGraphAdmin(ReadOnlyAdmin):
    """★ 一张基图 = 一次「从仓库拉到源码并解析」的结果 ⚠

    ⚠ 这里的**许可核验结果**（`license_spdx` / `license_decision`）就是
      「审核队列」里那条 `license_pending` 最终要落成的东西 ✅
    """

    list_display = (
        "graph_id",
        "repo_full_name",
        "short_sha",
        "license_spdx",
        "license_decision",
        "node_count",
        "edge_count",
        "built_at",
    )
    list_filter = ("provider", "license_decision", "edges_generated")
    search_fields = ("repo_full_name", "sha", "license_spdx", "ref")
    search_help_text = "输入仓库名 / 提交号 / 许可证"
    ordering = ("-built_at",)
    list_per_page = 20

    fieldsets = (
        ("来源", {"fields": ("provider", "repo_full_name", "ref", "default_branch", "sha", "request_url")}),
        ("许可核验", {
            "fields": ("license_decision", "license_spdx", "license_reason_code", "license_reason_text", "license_evidence"),
        }),
        ("规模", {"fields": ("node_count", "edge_count", "edges_generated", "graph_key")}),
        ("时间", {"fields": ("built_at",)}),
    )
    readonly_fields = [f.name for f in BaseGraph._meta.fields]

    @admin.display(description="编号", ordering="id")
    def graph_id(self, obj):
        return obj.pk

    @admin.display(description="提交号")
    def short_sha(self, obj):
        return (obj.sha or "")[:10]
