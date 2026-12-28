-- 005_user_access_control.sql: Status akses kustom (Dilarang akses, Ditangguhkan, Banned, dll.) & durasi opsional

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS access_status TEXT NOT NULL DEFAULT 'active';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS access_duration_text TEXT;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS access_expires_at TIMESTAMPTZ;
