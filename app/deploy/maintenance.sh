#!/usr/bin/env bash
# Astrolabe · 站点保护模式开关（★ 2026-11-04）
#
# ## 用途（所有者原话）
#
# > 「这个开关要做，打开后，只能已经登陆的用户才能搜索等一切功能正常，
# >   其他用户就只能读，不能搜索，也不能登陆了，这是最后防 ddos 攻击的方法。」
# > 「打开了，admin 也要能登陆呀，否则我怎么解除这个呢？」
#
# ## 打开后
#
# ```
# 已登录 + is_staff   ⇒ 一切正常（admin 能进来解除开关）
# 未登录              ⇒ **只能只读浏览**；搜索 / 登录 / 写操作 一律 503
# 已登录但非 staff    ⇒ 同上
# /healthz /readyz    ⇒ 放行（监控要靠它，否则报的是"站点挂了"而不是"在保护中"）
# 解析队列            ⇒ 暂停领取新作业（已在跑的不硬中断）
# ```
#
# ## 用法（SSH 上执行，永远最高优先级）
#
# ```bash
# sudo app/deploy/maintenance.sh on       # 打开
# sudo app/deploy/maintenance.sh off      # 关闭
# sudo app/deploy/maintenance.sh status   # 查看
# ```
#
# ⚠ 为什么不用数据库/Redis 记状态：被打时它们可能正忙或已挂，
#   文件读取是 O(1)，永远不会成为新的故障点。
# ⚠ 生效延迟最长 1 秒（代码里有 1 秒缓存）。

set -euo pipefail

RUNTIME_DIR="${RUNTIME_DIR:-/home/ma/astrolabe/data/uploads/.runtime}"
FLAG="${FLAG:-$RUNTIME_DIR/maintenance.flag}"

show() {
    if [ -f "$FLAG" ]; then
        echo "保护模式：**开**（$FLAG）"
        echo "  · 未登录只能只读浏览；搜索/登录/写 = 503"
        echo "  · admin 登录与全部功能正常"
        echo "  · 解析队列暂停领取新作业"
    else
        echo "保护模式：关（$FLAG 不存在）"
    fi
}

case "${1:-status}" in
    on)
        # ⚠★ 关键：目录必须**与 uploads 同属主**（userns 下是 101001），
        #   否则容器里的 uid 1001 写不进去 ⇒ 后台按钮会报 Permission denied
        #   ⛔ 不要 chown 成 astrolabe(1001)：userns 映射后宿主 uid 是 100000+1001
        install -d -m 0775 "$RUNTIME_DIR"
        chown --reference="$(dirname "$RUNTIME_DIR")" "$RUNTIME_DIR" 2>/dev/null || true
        printf 'protect mode enabled at %s\n' "$(date '+%F %T')" > "$FLAG"
        chmod 0644 "$FLAG"
        chown --reference="$(dirname "$RUNTIME_DIR")" "$FLAG" 2>/dev/null || true
        show
        echo
        echo "⚠ 1 秒内生效。解除：$0 off"
        ;;
    off)
        rm -f "$FLAG"
        show
        ;;
    status)
        show
        ;;
    *)
        echo "用法: $0 {on|off|status}" >&2
        exit 2
        ;;
esac
