BEGIN;

-- 三级角色：user（普通用户）、admin（管理员）、super_admin（超级管理员，仅站长）。
-- 仅在约束未含 super_admin 时重建，保证每次启动幂等且不重复加表锁。
DO $c$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'app_private.users'::regclass
      AND conname = 'users_role_check'
      AND pg_get_constraintdef(oid) LIKE '%super_admin%'
  ) THEN
    ALTER TABLE app_private.users DROP CONSTRAINT IF EXISTS users_role_check;
    ALTER TABLE app_private.users ADD CONSTRAINT users_role_check
      CHECK (role IN ('user', 'admin', 'super_admin'));
  END IF;
END $c$;

-- last_admin_guard 口径同步扩展：至少保留一名启用状态的管理角色（admin 或 super_admin）。
CREATE OR REPLACE FUNCTION app_private.check_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM app_private.users WHERE role IN ('admin','super_admin') AND status='active') = 0 THEN
    RAISE EXCEPTION 'last_admin_guard' USING ERRCODE='23514', CONSTRAINT='last_admin_guard';
  END IF;
  RETURN NULL;
END; $$;

-- 站长账号升级为超级管理员。role 已变更后不再命中，避免重启触发 revoke_sessions 注销会话。
-- 包 IF EXISTS 防止空库（尚未有任何管理员）执行 0 行 UPDATE 触发语句级 last_admin_guard。
DO $u$
BEGIN
  IF EXISTS (SELECT 1 FROM app_private.users WHERE lower(email)='1071023840@qq.com' AND role <> 'super_admin') THEN
    UPDATE app_private.users SET role='super_admin', updated_at=now()
      WHERE lower(email)='1071023840@qq.com' AND role <> 'super_admin';
  END IF;
END $u$;

-- 数据库层兜底：全库最多 1 名超管；超管不可被降级、禁用或删除（本人改密码不受影响）。
CREATE OR REPLACE FUNCTION app_private.protect_super_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.role = 'super_admin' THEN
      RAISE EXCEPTION 'super_admin_protected' USING ERRCODE='23514', CONSTRAINT='super_admin_protected';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.role = 'super_admin' AND EXISTS (SELECT 1 FROM app_private.users WHERE role='super_admin') THEN
      RAISE EXCEPTION 'super_admin_protected' USING ERRCODE='23514', CONSTRAINT='super_admin_protected';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.role = 'super_admin' AND (NEW.role <> 'super_admin' OR NEW.status IS DISTINCT FROM OLD.status) THEN
    RAISE EXCEPTION 'super_admin_protected' USING ERRCODE='23514', CONSTRAINT='super_admin_protected';
  END IF;
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS protect_super_admin ON app_private.users;
CREATE TRIGGER protect_super_admin BEFORE INSERT OR UPDATE OR DELETE ON app_private.users
  FOR EACH ROW EXECUTE FUNCTION app_private.protect_super_admin();

COMMIT;
