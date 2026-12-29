BEGIN;

-- 用户名（展示昵称）：可空；非空时 2–20 字符，支持中文、英文、数字与常用符号，允许重名。
-- 首设免费不占额度；设置后每滚动 365 天最多修改 6 次，历史记录落在 username_changes（首设不写此表）。
ALTER TABLE app_private.users ADD COLUMN IF NOT EXISTS username text;

DO $c$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'app_private.users'::regclass AND conname = 'users_username_check'
  ) THEN
    ALTER TABLE app_private.users ADD CONSTRAINT users_username_check
      CHECK (username IS NULL OR (
        char_length(username) BETWEEN 2 AND 20
        AND username = btrim(username)
        AND username ~ '^[一-龥A-Za-z0-9_.@#!?&*+=~$%-]{2,20}$'
      ));
  END IF;
END $c$;

CREATE TABLE IF NOT EXISTS app_private.username_changes (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app_private.users(id) ON DELETE CASCADE,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS username_changes_user_time_idx
  ON app_private.username_changes (user_id, changed_at);

REVOKE ALL ON app_private.username_changes FROM PUBLIC;
DO $r$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL ON app_private.username_changes FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    EXECUTE 'REVOKE ALL ON app_private.username_changes FROM authenticated';
  END IF;
END $r$;

COMMIT;
