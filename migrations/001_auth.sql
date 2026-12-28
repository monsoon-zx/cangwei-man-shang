BEGIN;
CREATE SCHEMA IF NOT EXISTS app_private;
REVOKE ALL ON SCHEMA app_private FROM PUBLIC;

CREATE TABLE IF NOT EXISTS app_private.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  must_change_password boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower ON app_private.users (lower(email));

CREATE TABLE IF NOT EXISTS app_private.sessions (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL REFERENCES app_private.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  user_agent text,
  ip text
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON app_private.sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON app_private.sessions (expires_at);
REVOKE ALL ON app_private.users, app_private.sessions FROM PUBLIC;
DO $r$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL ON SCHEMA app_private FROM anon';
    EXECUTE 'REVOKE ALL ON app_private.users, app_private.sessions FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    EXECUTE 'REVOKE ALL ON SCHEMA app_private FROM authenticated';
    EXECUTE 'REVOKE ALL ON app_private.users, app_private.sessions FROM authenticated';
  END IF;
END $r$;

CREATE OR REPLACE FUNCTION app_private.lock_users() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'unsupported users write';
  END IF;
  PERFORM pg_advisory_xact_lock(7805,1);
  RETURN NULL;
END; $$;
DROP TRIGGER IF EXISTS lock_users ON app_private.users;
CREATE TRIGGER lock_users BEFORE UPDATE OR DELETE OR TRUNCATE ON app_private.users
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.lock_users();

CREATE OR REPLACE FUNCTION app_private.check_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM app_private.users WHERE role='admin' AND status='active') = 0 THEN
    RAISE EXCEPTION 'last_admin_guard' USING ERRCODE='23514', CONSTRAINT='last_admin_guard';
  END IF;
  RETURN NULL;
END; $$;
DROP TRIGGER IF EXISTS check_admin ON app_private.users;
CREATE TRIGGER check_admin AFTER UPDATE OR DELETE ON app_private.users
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.check_admin();

-- 登录只更新 last_login_at / updated_at，不能使其他设备的会话失效。
CREATE OR REPLACE FUNCTION app_private.revoke_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app_private.sessions WHERE user_id = OLD.id;
  RETURN NULL;
END; $$;
DROP TRIGGER IF EXISTS revoke_sessions ON app_private.users;
CREATE TRIGGER revoke_sessions AFTER UPDATE ON app_private.users FOR EACH ROW
  WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status
        OR OLD.password_hash IS DISTINCT FROM NEW.password_hash)
  EXECUTE FUNCTION app_private.revoke_sessions();
COMMIT;
