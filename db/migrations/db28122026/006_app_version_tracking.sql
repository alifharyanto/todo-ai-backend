-- 006_app_version_tracking.sql: Tracking versi riil per user/aplikasi & blokir versi spesifik (offline/dilarang akses)

CREATE TABLE IF NOT EXISTS user_app_versions (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  app_slug TEXT NOT NULL,
  app_version TEXT NOT NULL,
  build_number TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT 'android',
  device_model TEXT NOT NULL DEFAULT '',
  os_version TEXT NOT NULL DEFAULT '',
  last_ip TEXT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, app_slug)
);

CREATE INDEX IF NOT EXISTS idx_user_app_versions_slug_ver
  ON user_app_versions (app_slug, app_version, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS app_blocked_versions (
  app_slug TEXT NOT NULL,
  version TEXT NOT NULL,
  is_blocked BOOLEAN NOT NULL DEFAULT TRUE,
  block_message TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app_slug, version)
);
