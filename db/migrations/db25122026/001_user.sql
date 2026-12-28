-- 001_user.sql: Tambah kolom status ban akun pada tabel users

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_banned BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS banned_reason TEXT;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ;
