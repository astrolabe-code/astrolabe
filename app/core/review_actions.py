"""★★ 审核动作的**唯一实现** —— 放行 / 打回（2026-10-25）⚠

## ★ 为什么单独抽出来

审核有**两个入口**：

```
POST /api/admin/reviews/<id>/approve/    前端 / 脚本
/admin/reviews/<id>/approve/             后台页面        ← 2026-10-25 新增
```

⚠★ 两端各写一遍必然分叉 —— ★ 尤其「放行时要不要重投解析作业」这条：

```\n项目在待审核期间**没有图**（`U3.1` ④：通过后才允许解析）\n⇒ 放行时如果不重投，项目页会**永远空着** ⚠\n```

⇒ 收敛到这里：**API 与后台都调这两个函数** ✅（`U4.8` 纪律：判断只写一处）
"""

from __future__ import annotations


def approve(review, *, by, note: str = ""):
    """★★ **放行** —— 需要时**重投解析作业** ⚠

    Returns: 投出去的作业（`None` = 已经有图，不用重投）
    """
    from core import publish
    from graph import scope

    # ⚠ 问的是「**这个项目绑定的那份基图里有没有节点**」（`B179`）⚠
    #   ★ 而不是"`project_ref` 有没有行" —— 那些行只表示"用户自己新增的节点"
    has_graph = bool(review.project_ref and scope.nodes_of(review.project_ref).exists())

    if has_graph:
        review.approve(by=by, note=note)
        return None

    _, job = publish.approve_and_resume(review, by=by, note=note)
    review.refresh_from_db()
    return job


def reject(
    review,
    *,
    by,
    note: str,
    user_message: str = "",
    refund_quota: bool = True,
):
    """★★ **打回** —— ⚠ **理由必填**（用户要能看见为什么被拒）⚠

    ⚠ `ProjectReview.reject()` 在理由为空时 `raise ValueError`
      ⇒ 调用方必须捕获并翻译成 400，⛔ 否则前端只会看到"服务器错误" ⚠
    """
    review.reject(
        by=by,
        note=(note or "")[:2000],
        user_message=(user_message or "")[:400],
        refund_quota=refund_quota,
    )
    review.refresh_from_db()
    return review
