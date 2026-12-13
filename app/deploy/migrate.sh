#!/usr/bin/env bash
# Astrolabe · 数据库迁移（★ 必须用 owner 角色，2026-11-03）
#
# ## 为什么要有这个脚本
#
# ```
# 运行时   astrolabe_app   只有 SELECT/INSERT/UPDATE/DELETE     ← 被攻破也不能删表
# 迁移时   astrolabe_owner **表的所有者**，能 CREATE/ALTER/DROP
# ```
#
# 所有者原话：「数据被毁了，也不好。」
# ⇒ 把"能删库"的能力从**应用账号**上摘掉，只在迁移这一下用 owner。
#
# ## 用法
#
# ```bash
# cd app/deploy
# ./migrate.sh                 # 真正执行
# ./migrate.sh --plan          # 只看计划、不改
# ```
#
# ⚠ 忘了用这个脚本、直接 `manage.py migrate` 会失败（应用账号没有 DDL 权限）——
#   这是**故意**的：宁可报错，也不让应用账号有删表能力。

set -euo pipefail

cd "$(dirname "$0")"

if [ ! -f .env ]; then
    echo "找不到 .env（应在 app/deploy/ 下）" >&2
    exit 1
fi

OWNER_USER=$(grep -E '^DB_OWNER_USER=' .env | cut -d= -f2- || true)
OWNER_PASS=$(grep -E '^DB_OWNER_PASSWORD=' .env | cut -d= -f2- || true)

if [ -z "${OWNER_USER}" ] || [ -z "${OWNER_PASS}" ]; then
    echo "缺少 DB_OWNER_USER / DB_OWNER_PASSWORD（见 .env 与 pg_app_role.sql）" >&2
    exit 1
fi

# ⚠ 只在**这一次 exec** 里覆盖成 owner 账号；不改 .env、不影响正在跑的 web
exec docker compose exec -T \
    -e DB_APP_USER="${OWNER_USER}" \
    -e DB_APP_PASSWORD="${OWNER_PASS}" \
    web python manage.py migrate "$@"
