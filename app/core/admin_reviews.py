"""★★ 后台「审核队列」—— 放行 / 打回（带填写窗口）（2026-10-25）⚠

## ★ 所有者原话（逐字）

> 「**许可证审核通过或打回，没有窗口**」

## ★ 之前是什么状况

```\n接口有：GET /api/admin/reviews/  ·  POST …/approve/  ·  POST …/reject/\n页面：   ❌ 一个都没有\n```\n
⇒ 项目进了审核就**卡在那里**：后台看不见队列，也没地方点"放行 / 打回" ⚠

## ★ 本页做什么

```\n待审核列表：项目 / 提交人 / 为什么进审核（★ 用户强调过：必须显示原因）/ 证据\n操作：      放行（可填备注）· 打回（⚠ 理由必填，用户会看到）\n弹窗：      原生 <dialog> —— 不引 JS 库，键盘可关，浏览器自带遮罩 ✅\n```\n
⚠ 放行/打回的实现**不写在这里**，统一调 `core/review_actions.py`（与 API 同一份）⚠
"""
from __future__ import annotations

import math

from django.contrib import admin, messages
from django.http import HttpResponseRedirect
from django.template.response import TemplateResponse
from django.urls import path
from django.utils import timezone

from core import review_actions
from core.models import AuditLog, ProjectReview


def _rows(pending_only: bool = True, limit: int = 500):
    """★ 队列行 ⚠

    · `pending_only=True`  ⇒ 只看待审核
    · `pending_only=False` ⇒ 只看**已决策**的（⛔ 别把待审核混进"已处理"，看着矛盾）⚠
    """
    qs = ProjectReview.objects.select_related("project", "submitted_by", "appeal_of")
    if pending_only:
        qs = qs.filter(decision=ProjectReview.DECISION_PENDING).order_by("-created_at")
    else:
        qs = qs.exclude(decision=ProjectReview.DECISION_PENDING).order_by("-decided_at")
    qs = qs[:limit]

    out = []
    for r in qs:
        out.append(
            {
                "id": r.pk,
                "project": r.project_name or r.project_ref or "(无)",
                "repo": r.repo_url,
                "by": r.submitted_by_name
                or (r.submitted_by.get_username() if r.submitted_by_id else "—"),
                # ★ 用户强调过：**必须能回答「为什么进审核」**（`U3.7`）⚠
                "reason": r.reason_text,
                "reason_code": r.reason_code,
                "suggestion": r.suggestion,
                "appeal": bool(r.appeal_of_id),
                "created": timezone.localtime(r.created_at).strftime("%Y-%m-%d %H:%M"),
                "decision": r.decision,
                "decided_by": r.decided_by.get_username() if r.decided_by_id else "",
                "decided_at": timezone.localtime(r.decided_at).strftime("%Y-%m-%d %H:%M")
                if r.decided_at
                else "",
                "note": r.decision_note,
            }
        )
    return out


def review_queue_view(request):
    """★ `/admin/reviews/` —— 待审核队列 + 放行/打回 ⚠"""
    if request.method == "POST":
        action = (request.POST.get("action") or "").strip()
        rid = (request.POST.get("review_id") or "").strip()
        note = (request.POST.get("note") or "").strip()
        user_message = (request.POST.get("user_message") or "").strip()

        review = ProjectReview.objects.filter(pk=rid).first() if rid.isdigit() else None
        if review is None:
            messages.error(request, "这条审核不存在。")
            return HttpResponseRedirect(request.path)

        if review.decision != ProjectReview.DECISION_PENDING:
            # ⚠ 幂等保护：⛔ 重复点击不该覆盖已经做出的决定 ⚠
            messages.error(request, "这条审核已经处理过了。")
            return HttpResponseRedirect(request.path)

        if action == "approve":
            job = review_actions.approve(review, by=request.user, note=note)
            AuditLog.objects.create(
                actor=request.user,
                action="review.approve",
                target_kind="ProjectReview",
                target_id=str(review.pk),
                detail={"note": note[:200], "dispatched": job is not None},
            )
            if job is not None:
                messages.success(request, f"已放行「{review.project_name}」，已重新投递解析作业")
            else:
                messages.success(request, f"已放行「{review.project_name}」（图已存在，未重投）")

        elif action == "reject":
            if not note:
                # ⚠ 理由必填：用户会看到它（`U3.7`）⚠
                messages.error(request, "打回必须填写理由 —— 用户会看到这句话。")
                return HttpResponseRedirect(request.path)
            try:
                review_actions.reject(
                    review,
                    by=request.user,
                    note=note,
                    user_message=user_message,
                    refund_quota=True,
                )
            except ValueError as exc:
                messages.error(request, f"打回失败：{exc}")
                return HttpResponseRedirect(request.path)
            AuditLog.objects.create(
                actor=request.user,
                action="review.reject",
                target_kind="ProjectReview",
                target_id=str(review.pk),
                detail={"note": note[:200], "refunded": bool(review.quota_refunded)},
            )
            messages.success(request, f"已打回「{review.project_name}」，额度已退还")
        else:
            messages.error(request, "未知操作。")

        return HttpResponseRedirect(request.path)

    # ★ 两张表**各自分页**（⚠ 共用一个 page 参数会互相打架）⚠
    #   `?p=` 待审核   `?page=` 已处理
    def _num(name: str) -> int:
        try:
            return max(1, int(request.GET.get(name) or 1))
        except ValueError:
            return 1

    per_page = 20

    pending_all = _rows(pending_only=True)
    pending_pages = max(1, math.ceil(len(pending_all) / per_page))
    pending_page = min(_num("p"), pending_pages)
    pstart = (pending_page - 1) * per_page

    done_all = _rows(pending_only=False)
    done_pages = max(1, math.ceil(len(done_all) / per_page))
    done_page = min(_num("page"), done_pages)
    dstart = (done_page - 1) * per_page

    context = {
        **admin.site.each_context(request),
        "title": "审核队列",
        "pending": pending_all[pstart : pstart + per_page],
        "pending_total": len(pending_all),
        "pending_page": pending_page,
        "pending_pages": pending_pages,
        "done": done_all[dstart : dstart + per_page],
        "done_total": len(done_all),
        "done_page": done_page,
        "done_pages": done_pages,
    }
    return TemplateResponse(request, "admin/review_queue.html", context)


def register_reviews_url() -> None:
    """★ 把 `/admin/reviews/` 挂进 admin 的 URLconf ⚠"""
    original = admin.site.get_urls

    def get_urls():
        custom = [
            path("reviews/", admin.site.admin_view(review_queue_view), name="review-queue"),
        ]
        return custom + original()

    admin.site.get_urls = get_urls
