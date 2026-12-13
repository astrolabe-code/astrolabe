# 镜像清单 · 版本锁定（2026-11-02）

> 目的：**换机器 / 重装 / 给别人部署时，装的必须是同一批镜像**。
> 每次改 `docker-compose.yml` 的 `image:`，**同时改这张表**，否则这里就是错的。

## 一、需要哪些镜像

| 用途 | compose 里的 tag | 实际版本 | 大小 |
|---|---|---|---|
| 数据库 | `postgres:17` | PostgreSQL **17.11** | 645 MB |
| 队列 / 缓存 | `valkey/valkey:8.0-alpine` | Valkey **8.0.11** | 68.5 MB |
| 搜索 | `getmeili/meilisearch:v1.55.0` | Meilisearch **1.55.0** | 482 MB |
| 反向代理 | `nginxinc/nginx-unprivileged:1.30.6-alpine` | nginx **1.30.6** | 90.1 MB |
| 监控告警 | `louislam/uptime-kuma:2` | Uptime Kuma **2.5.7** | 2.53 GB |
| **构建用**基础镜像 | `python:3.12-slim` | Python 3.12.x | ~180 MB |

⚠ `astrolabe-web` 是**本地构建**的（`docker compose build web`），不从仓库拉。

## 二、digest（要"一模一样"时用这个）

```text
postgres:17                                sha256:67f41722b7a8cbdb868a44a4995c846eddfdc2973bccb291ce937dce88ad5675
valkey/valkey:8.0-alpine                   sha256:656173190c39393f2ba848d7cb29a059df345bfc85b40df8fa1795ab9daeabd8
getmeili/meilisearch:v1.55.0               sha256:ff546679970126f8822e15d1b6a06bfbff1f2ce2e43f810cfb5258012f92de5c
nginxinc/nginx-unprivileged:1.30.6-alpine  sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
louislam/uptime-kuma:2                     sha256:4b95dbe7ac5343b768f8e04e3035ccd59997872b1a35ab9b0f082d2cc279070e
```

⚠ `postgres:17` / `valkey:8.0-alpine` / `louislam/uptime-kuma:2` 是**漂移 tag**（会跟着发新补丁），
所以同时记下 digest：

```
按 tag 拉    简单，但别人可能拿到更新的补丁版（通常没问题）
按 digest 拉  完全一致（审计/复现问题时用）
  docker pull postgres@sha256:67f41722...
```

## 三、给帮忙下载的人（一台机器上跑完，打成 tar）

```bash
docker pull postgres:17
docker pull valkey/valkey:8.0-alpine
docker pull getmeili/meilisearch:v1.55.0
docker pull nginxinc/nginx-unprivileged:1.30.6-alpine
docker pull louislam/uptime-kuma:2
docker pull python:3.12-slim

docker save -o astrolabe-images.tar \
  postgres:17 \
  valkey/valkey:8.0-alpine \
  getmeili/meilisearch:v1.55.0 \
  nginxinc/nginx-unprivileged:1.30.6-alpine \
  louislam/uptime-kuma:2 \
  python:3.12-slim
```

体积约 **4 GB**（kuma 独占 2.5 GB）。

## 四、新机器部署（四步）

```bash
# 1  导入镜像（不需要联网）
docker load -i astrolabe-images.tar

# 2  准备目录与配置
#    · /home/ma/astrolabe/{app,data/{uploads,repos,static}}
#    · deploy/.env（照着现有机器抄，⚠ 密钥要换新的）
#    · deploy/nginx.conf、deploy/docker-compose.yml

# 3  构建应用镜像（这一步要联网：apt + pip 都走国内源）
cd /home/ma/astrolabe/app/deploy
docker compose build web

# 4  起站
docker compose up -d
docker compose exec -T web python manage.py migrate
```

## 五、版本更新规则（重要）

```
① 只升**补丁/次版本**，不跨主版本（postgres 17 → 18 要 pg_dump 迁移，不能换镜像了事）
② 升 nginx / 基础镜像这类"有安全公告"的，要**当场记进这张表**（含 digest）
③ 改 tag 时同步改 docker-compose.yml 与本文件，两处一起提交
④ 查当前实际版本：
     docker compose exec -T nginx nginx -v
     docker compose exec -T db postgres -V
     docker compose exec -T redis sh -c 'valkey-server -v'
     docker compose exec -T web python -c "import django;print(django.get_version())"
```

## 六、应用依赖版本（不是镜像，但换机器要一致）

> 镜像锁住了，但 `pip install` 装什么取决于 `app/requirements.txt`。
> 这张表是**当前跑着的实际版本**（`importlib.metadata` 读出来的，不是照抄 requirements）。

| 包 | 版本 | 说明 |
|---|---|---|
| Python | **3.12.16** | 由 `python:3.12-slim` 提供 |
| Django | **5.2.18** | ★ LTS，支持到 **2028-04** |
| django-unfold | **0.110.1** | 要求 `django>=5.2` + `python>=3.12`（⛔ 降 Django 会连带降它）|
| psycopg | 3.2.3 | `[binary]` 变体 |
| gunicorn | 23.0.0 | `--worker-class gthread` 3×4 |
| uvicorn | 0.34.0 | 已不再用于 web（保留是因为 ASGI 就绪）|
| redis | 5.2.1 | 阻塞客户端 + 快客户端共用 |
| tree-sitter | 0.23.2 | 解析器核心 |
| tree-sitter-python / c / cpp / java | 0.23.6 / 0.23.4 / 0.23.4 / 0.23.5 | 各语言语法包 |
| python-dotenv | 1.2.4 | |
| markdown-it-py | 3.0.0 | |

⚠ **已移除**：`djangorestframework`（3.15.2）—— 全仓 0 处引用，留着只是多一个依赖面。

### 怎么核对（不用装东西）

```bash
cd app/deploy
docker compose exec -T web python -c "import importlib.metadata as m; print(m.version('Django'))"
```

### 漏洞扫描（每天自动跑）

```
/opt/astrolabe-audit             venv + pip-audit
/usr/local/bin/astrolabe-deps-audit.sh
systemd astrolabe-deps-audit.timer      每天 05:20
有发现 → 邮件通知；结果落盘 /var/lib/astrolabe/deps-audit.json
```

⚠ 换机器要重装一次：

```bash
python3 -m venv /opt/astrolabe-audit
/opt/astrolabe-audit/bin/pip install -i https://pypi.tuna.tsinghua.edu.cn/simple pip-audit
cp app/deploy/systemd/astrolabe-deps-audit.sh /usr/local/bin/
cp app/deploy/systemd/astrolabe-deps-audit.{service,timer} /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now astrolabe-deps-audit.timer
```

---

## 七、最近一次升级记录

```
2026-11-02  nginx 1.27.5 → 1.30.6（修 5 个 CVE，见 nginx.org 2026-10-14）
            CVE-2026-15176 / 93479 / 95101 / 97205 / 97629

2026-11-03  Django 5.1.4 → 5.2.18 LTS；django-unfold 0.80.0 → 0.110.1
            python-dotenv 1.0.1 → 1.2.4；**删除 djangorestframework**（未使用）
            pip-audit 复扫：40 条已知漏洞 → **0 条**
```
