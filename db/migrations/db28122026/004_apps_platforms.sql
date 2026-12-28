-- 004_apps_platforms.sql: Tambah kolom platform, release_status, kontak, website, dan lisensi di app_releases

ALTER TABLE app_releases
  ADD COLUMN IF NOT EXISTS platform TEXT NOT NULL DEFAULT 'android';

ALTER TABLE app_releases
  ADD COLUMN IF NOT EXISTS release_status TEXT NOT NULL DEFAULT 'released';

ALTER TABLE app_releases
  ADD COLUMN IF NOT EXISTS contact_email TEXT NOT NULL DEFAULT 'fxdevelopers12@gmail.com';

ALTER TABLE app_releases
  ADD COLUMN IF NOT EXISTS website_url TEXT NOT NULL DEFAULT 'fx-developer.vercel.app';

ALTER TABLE app_releases
  ADD COLUMN IF NOT EXISTS license_text TEXT NOT NULL DEFAULT 'fx-developer.com/license';

UPDATE app_releases
SET platform = 'android'
WHERE app_slug = 'fx-movie-apk';

UPDATE app_releases
SET platform = 'windows'
WHERE app_slug = 'fx-movie-desktop';
