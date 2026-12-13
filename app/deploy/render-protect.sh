#!/usr/bin/env bash
# Astrolabe · 把保护模式提示页渲染成静态文件（给 nginx 用）
#
# ## 为什么需要这一步
#
# ```
# 保护模式的提示页有两个入口，用的是**同一份模板**：
#   ① Django 中间件      → core/templates/protect.html（render_to_string）
#   ② nginx 入口页拦截    → deploy/protect.html（静态，挂进容器）
#
# ⚠ nginx 不能渲染 Django 模板 ⇒ 必须是静态副本
#   ⇒ 改了模板就必须重新生成，否则两个入口长得不一样
# ```
#
# 用法（在服务器上执行）：
#
# ```bash
# cd app/deploy && ./render-protect.sh
# # 然后让 nginx 重新读文件（内容变了不用 reload，但为了稳妥可以 up -d）
# ```
#
# ⚠ 什么时候要跑：改了 `core/templates/protect.html` 之后。

set -euo pipefail

COMPOSE_DIR="${COMPOSE_DIR:-/home/ma/astrolabe/app/deploy}"
cd "$COMPOSE_DIR"

docker compose exec -T web python -c "
import os, django
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')
django.setup()
from django.template.loader import render_to_string
print(render_to_string('protect.html', {'refresh_seconds': 30}), end='')
" > protect.html

echo "已生成 $(pwd)/protect.html（$(wc -c < protect.html) 字节）"
echo "⚠ 若 nginx 未挂载该文件，见 docker-compose.yml 的 nginx.volumes"
