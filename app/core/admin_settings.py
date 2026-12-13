"""★★ 后台「站点参数」—— 中文、带说明、带校验（2026-10-25）⚠

## ★ 所有者原话（逐字）

> 「站点参数栏是什么意思？有什么作用。」
> 「**对，就这样改，还有，不要整英文呀，用中文写。**」

## ★ 为什么要重做

原来侧栏指向的是 `AppSetting` 的**裸表编辑器**：只有 `键 / 值 / 谁改的 / 时间` 四列，
改值等于**手填一段 JSON**。三个问题：

```\\n① 没有说明   ⇒ 半年后没人知道 paused 是干什么的（`KeySpec` 里明明写了）\n② 没有校验   ⇒ 在 ttl 里填「七天」当场保存成功，运行时才 500\n③ 门禁没保护 ⇒ `gated=True` 只在 API 生效，后台里谁都能改 paused\n```\\n
⇒ 本页：**分组显示 + 中文名 + 说明 + 类型校验 + 门禁只有超管能改** ✅
  ⚠ 保存统一走 `appsettings.set_value()` —— 它自带类型归一、门禁判断、审计留痕 ⚠

⚠ 裸表编辑器**保留**（应急改库用），只是侧栏入口改成这一页。
"""
from __future__ import annotations

import json
import logging

from django.contrib import admin, messages
from django.http import HttpResponseRedirect
from django.template.response import TemplateResponse
from django.urls import path

from core import appsettings
from core.appsettings import KEYS, QUOTA_FIELDS

logger = logging.getLogger("astrolabe.admin")

#: ★ 分组（* 按"出事时先看哪一块"排，不按字典序）⚠
#: ⚠ 新增参数请加到对应分组；漏掉的会被归到「其他」，不会消失 ✅
GROUPS = (
    ("site", "整站开关", "影响所有人能不能访问、能不能注册 —— ⚠ 改之前先想清楚"),
    ("invite", "邀请码", "新建邀请码时的默认值"),
    ("auth", "登录与会话", "登录有效期、第三方授权的临时会话"),
    ("quota", "配额与限制", "每类用户能做什么、能做多少"),
    ("ui", "界面行为", "前台的一些阈值 —— 只影响体验，不影响数据"),
    ("other", "其他", ""),
)


def _group_of(key: str) -> str:
    """★ 键 ⇒ 分组（* 用前缀猜，规则简单可预测）⚠"""
    if key in ("paused", "registration_open", "login_open", "invite_required"):
        return "site"
    if key in ("license_require_file",):
        return "site"
    if key.startswith("invite."):
        return "invite"
    if key.startswith(("auth.", "oauth.")):
        return "auth"
    if key.startswith("quota."):
        return "quota"
    if key.startswith("ui."):
        return "ui"
    return "other"


def _dict_fields(key: str) -> list[dict]:
    """★ 字典类参数的**字段说明表**（* 现在只有配额用到）⚠"""
    current = appsettings.get(key)
    if not (key.startswith("quota.") and isinstance(current, dict)):
        return []
    out = []
    for name, value in current.items():
        out.append(
            {
                "name": name,
                "desc": QUOTA_FIELDS.get(name, "（⚠ 还没写说明，请补到 QUOTA_FIELDS）"),
                "value": f"{value:,}" if isinstance(value, int) else value,
                "bytes": isinstance(value, int)
                and (name.endswith("_bytes_max") or name.endswith("_bytes")),
                "readable": _human_bytes(value)
                if isinstance(value, int) and name.endswith(("_bytes_max", "_bytes"))
                else "",
            }
        )
    return out


def _human_seconds(n: int) -> str:
    """★ 秒数转人话（* 防止「多打一个 0」看不出来）⚠

    ⚠ 所有者：「不要硬拦截……这个上下限，没测试过，我根本不知道选什么好」
      ⇒ **不做范围校验**，只做换算：1200 秒 → 「20 分钟」，一眼看穿 ⚠
    """
    if n <= 0:
        return "关闭"
    if n < 60:
        return f"{n} 秒"
    if n % 60 == 0:
        return f"{n // 60} 分钟"
    return f"{n // 60} 分 {n % 60} 秒"


def _human_bytes(n: int) -> str:
    """★ 字节数转人话（* 512 MB / 5 GB）⚠"""
    for unit, size in (("GB", 1024**3), ("MB", 1024**2), ("KB", 1024)):
        if n >= size and n % size == 0:
            return f"{n // size} {unit}"
    return ""


def _parse(spec, raw):
    """★★ 把表单里的字符串转成参数该有的类型（⚠ 转不了就抛 `ValueError`）⚠

    ⚠ 这里是**唯一**拦「填错类型」的地方 ——
      ⛔ 不要指望 `set_value` 兜底：它只做防御性归一（`int("七天")` 会静默返回原串）⚠
    """
    if spec.type is bool:
        return str(raw).strip().lower() in ("1", "true", "on", "yes")

    if spec.type is int:
        text = str(raw).strip()
        if not text:
            raise ValueError("不能为空")
        try:
            return int(text)
        except ValueError as exc:
            raise ValueError("必须是整数") from exc

    if spec.type is dict:
        text = str(raw).strip()
        if not text:
            return {}
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValueError(f"不是合法 JSON（{exc.msg}）") from exc
        if not isinstance(parsed, dict):
            raise ValueError("必须是 JSON 对象，例如 {\"project_per_day\": 3}")
        return parsed

    return raw


def site_settings_view(request):
    """★ `/admin/settings/` —— 分组表单 ⚠"""
    editable_gated = bool(getattr(request.user, "is_superuser", False))

    if request.method == "POST":
        # ★★★ 2026-11-04：**保护模式开关**（保命按钮）⚠
        #   所有者：「我不是写了一个后台网页吗？在上面加个按钮就行了呗。」
        #   ⚠ 单独处理并立即返回：它与下面的"参数保存"是两件不同的事
        action = (request.POST.get("protect_action") or "").strip()
        if action in ("on", "off"):
            from core import maintenance

            actor = request.user.get_username()
            if action == "on":
                changed = maintenance.enable(actor=actor)
                msg = "站点保护模式已**打开**：未登录只能只读浏览，搜索/登录/写将返回 503" if changed else "站点保护模式本来就是打开的"
            else:
                changed = maintenance.disable()
                msg = "站点保护模式已**关闭**：所有功能恢复正常" if changed else "站点保护模式本来就是关闭的"

            # ★ 留痕（后台「最近动作」里能看到是谁拨的）
            try:
                from django.contrib.admin.models import CHANGE, LogEntry
                from django.contrib.contenttypes.models import ContentType

                LogEntry.objects.log_action(
                    user_id=request.user.pk,
                    content_type_id=ContentType.objects.get_for_model(request.user.__class__).pk,
                    object_id="",
                    object_repr="站点保护模式",
                    action_flag=CHANGE,
                    change_message=msg,
                )
            except Exception:  # pragma: no cover —— 留痕失败不该挡住开关
                pass

            logger.warning("protect_mode 由 %s 切换为 %s", actor, action)
            messages.success(request, msg)
            return HttpResponseRedirect(request.path)

        ok, failed, blocked = [], [], []
        for key, spec in KEYS.items():
            if request.POST.get(f"_has_{key}") != "1":
                continue  # ⚠ 这个字段没提交（* 比如被禁用的门禁项）⚠
            if spec.gated and not editable_gated:
                blocked.append(spec.label)
                continue
            # ★ 布尔用 "0/1" 两个 input ⇒ 取最后一个（勾了就是 1）⚠
            raw = (request.POST.getlist(key) or [""])[-1]
            try:
                value = _parse(spec, raw)
            except ValueError as exc:
                failed.append(f"{spec.label}：{exc}")
                continue
            if value != appsettings.get(key):
                appsettings.set_value(key, value, actor=request.user)
                ok.append(spec.label)

        if ok:
            messages.success(request, "已保存：" + "、".join(ok))
        if failed:
            messages.error(request, "未保存 —— " + "；".join(failed))
        if blocked:
            messages.error(request, "以下门禁项只有超级管理员能改：" + "、".join(blocked))
        if not (ok or failed or blocked):
            messages.info(request, "没有任何改动。")
        return HttpResponseRedirect(request.path)

    # ★ 组装分组视图（* 每组都带已登记的 spec，没写进库的用默认值）⚠
    grouped = {key: [] for key, _, _ in GROUPS}
    for key, spec in KEYS.items():
        grouped[_group_of(key)].append(
            {
                "key": key,
                "label": spec.label,
                "note": spec.note,
                "gated": spec.gated,
                "type": spec.type.__name__,
                "value": appsettings.get(key),
                "value_json": json.dumps(appsettings.get(key), ensure_ascii=False, indent=2)
                if isinstance(appsettings.get(key), dict) else "",
                # ★ dict 类参数（配额）：逐字段列「键 / 含义 / 当前值」⚠
                #   ⛔ 不再写"键含义见 XXX" —— 那等于让人回去翻代码 ⚠
                "fields": _dict_fields(key),
                # ★ 秒级参数给个人话换算（* 不拦范围，只让人看懂）⚠
                "readable": _human_seconds(int(appsettings.get(key) or 0))
                if key.endswith("_seconds")
                else "",
                "default": spec.default,
                "editable": (not spec.gated) or editable_gated,
            }
        )

    sections = [
        {"key": gkey, "title": title, "hint": hint, "items": grouped[gkey]}
        for gkey, title, hint in GROUPS
        if grouped[gkey]
    ]

    from core import maintenance

    context = {
        **admin.site.each_context(request),
        "title": "站点参数",
        "sections": sections,
        "is_superuser": editable_gated,
        # ★ 保护模式当前状态（模板据此显示"打开/关闭"按钮）
        "protect_on": maintenance.is_on(),
    }
    return TemplateResponse(request, "admin/site_settings.html", context)


def register_settings_url() -> None:
    """★ 把 `/admin/settings/` 挂进 admin 的 URLconf ⚠"""
    original = admin.site.get_urls

    def get_urls():
        custom = [
            path("settings/", admin.site.admin_view(site_settings_view), name="site-settings"),
        ]
        return custom + original()

    admin.site.get_urls = get_urls
