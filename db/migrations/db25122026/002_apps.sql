-- 002_apps.sql: Konfigurasi aplikasi (Update Pause / Opsional / App Store) & riwayat rilis

CREATE TABLE IF NOT EXISTS app_releases (
  app_slug TEXT PRIMARY KEY,
  app_name TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  developer_name TEXT NOT NULL DEFAULT 'FX Developer',
  category TEXT NOT NULL DEFAULT 'Hiburan',
  icon_url TEXT,
  screenshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  latest_version TEXT NOT NULL DEFAULT '1.0.0',
  min_version TEXT NOT NULL DEFAULT '1.0.0',
  build_number TEXT NOT NULL DEFAULT '',
  file_size TEXT NOT NULL DEFAULT '',
  download_url TEXT NOT NULL DEFAULT '',
  release_notes TEXT NOT NULL DEFAULT '',
  update_mode TEXT NOT NULL DEFAULT 'none' CHECK (update_mode IN ('none', 'optional', 'pause')),
  update_title TEXT NOT NULL DEFAULT '',
  update_message TEXT NOT NULL DEFAULT '',
  download_count INTEGER NOT NULL DEFAULT 0,
  rating_text TEXT NOT NULL DEFAULT '4.9',
  age_rating TEXT NOT NULL DEFAULT '13+',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_release_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_slug TEXT NOT NULL REFERENCES app_releases(app_slug) ON DELETE CASCADE,
  version TEXT NOT NULL,
  build_number TEXT NOT NULL DEFAULT '',
  file_size TEXT NOT NULL DEFAULT '',
  download_url TEXT NOT NULL DEFAULT '',
  release_notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_app_release_history_slug_created
  ON app_release_history (app_slug, created_at DESC);

INSERT INTO app_releases (
  app_slug,
  app_name,
  tagline,
  description,
  developer_name,
  category,
  latest_version,
  min_version,
  build_number,
  file_size,
  release_notes,
  update_mode,
  update_title,
  update_message,
  rating_text,
  age_rating
) VALUES (
  'fx-movie-apk',
  'FX Movie',
  'Streaming film, serial & anime favorit dalam satu aplikasi',
  'FX Movie menghadirkan pengalaman menonton bergaya bioskop langsung di genggamanmu. Jelajahi ribuan katalog film, serial drama, dan anime dengan pembaruan metadata realtime, trailer inline, riwayat tontonan otomatis, dan dukungan mode gelap maupun terang.',
  'FX Developer',
  'Hiburan',
  '2.0.0',
  '1.0.0',
  'build.fxmovie.20.1226',
  '48 MB',
  'Pembaruan antarmuka bergaya Netflix, pemutar fullscreen landscape, riwayat tontonan otomatis, trailer inline, dan deteksi ketersediaan konten.',
  'none',
  'Pembaruan Tersedia',
  'Versi terbaru FX Movie sudah tersedia dengan peningkatan performa dan fitur baru.',
  '4.9',
  '13+'
) ON CONFLICT (app_slug) DO NOTHING;
