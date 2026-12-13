-- ============================================================================
-- Astrolabe · 应用数据库角色（★ 2026-11-03）
--
-- ## 为什么要有这个文件
--
-- ```
-- 改前：应用连库用的是 **superuser**（`astrolabe`）
--   ⇒ web 一旦被攻破 = 全库控制，而且 `COPY ... FROM PROGRAM` 能在 db 容器里**执行命令**
--   ⇒ 那是"读一个网页漏洞"变成"拿到数据库服务器执行权"
-- 改后：运行时用 `astrolabe_app`
--   ⇒ 它**拥有**表/序列（所以迁移的 DDL 照常能跑），但 **不是 superuser**
--   ⇒ COPY TO/FROM PROGRAM、pg_read_file、CREATE ROLE 全部被拒（实测）
-- ```
--
-- ## 用法（新机器 / 重建库之后跑一次）
--
-- ```bash
-- cd app/deploy
-- PW="$(openssl rand -hex 16)"
-- echo "$PW" | tee /root/.pg_app_password >/dev/null && chmod 600 /root/.pg_app_password
-- docker compose exec -T db psql -U astrolabe -d astrolabe \
--     -v ON_ERROR_STOP=1 -v pw="$PW" -f - < pg_app_role.sql
-- # 然后把 DB_APP_USER / DB_APP_PASSWORD 写进 .env，重建 web / worker / heat / searchsync
-- ```
--
-- ⚠ `psql -v pw=...` 传进来的密码用 `:'pw'` 引用（会自动加引号并转义）。
-- ⚠ 之后**新建的表**会自动归 `astrolabe_app`（因为库和 schema 的所有者已经是它）。
-- ============================================================================

-- 1) 角色：能登录、但不是超级用户、不能建库/建角色
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'astrolabe_app') THEN
        EXECUTE format(
            'CREATE ROLE astrolabe_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L',
            :'pw'
        );
    ELSE
        EXECUTE format(
            'ALTER ROLE astrolabe_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L',
            :'pw'
        );
    END IF;
END
$$;

-- 2) 库与 schema 的所有权交给它（⇒ 迁移的 DDL 有权限，且新对象自动归它）
ALTER DATABASE astrolabe OWNER TO astrolabe_app;
ALTER SCHEMA public OWNER TO astrolabe_app;

-- 3) 已有对象一并转移（表 / 序列 / 视图）
DO $$
DECLARE
    r record;
BEGIN
    FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
        EXECUTE format('ALTER TABLE public.%I OWNER TO astrolabe_app', r.tablename);
    END LOOP;
    FOR r IN SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' LOOP
        EXECUTE format('ALTER SEQUENCE public.%I OWNER TO astrolabe_app', r.sequencename);
    END LOOP;
    FOR r IN SELECT viewname FROM pg_views WHERE schemaname = 'public' LOOP
        EXECUTE format('ALTER VIEW public.%I OWNER TO astrolabe_app', r.viewname);
    END LOOP;
END
$$;

-- 4) 自检：应当输出 astrolabe_app | f（false = 不是超级用户）
SELECT current_user AS conn_user,
       (SELECT rolsuper FROM pg_roles WHERE rolname = 'astrolabe_app') AS app_is_super;
