-- 003_apps_desktop.sql: Daftarkan aplikasi FX Movie Desktop (Windows .exe) agar bisa dikontrol dari fx-developer-admin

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
  'fx-movie-desktop',
  'FX Movie Desktop',
  'Pengalaman bioskop layar lebar di Windows PC & Laptop',
  'FX Movie Desktop adalah aplikasi native Windows berbasis Electron dengan tampilan ala Netflix layar lebar. Dilengkapi preview trailer otomatis, pencarian instan, pemutar video fullscreen, riwayat tontonan lintas perangkat, serta sinkronisasi penuh dengan aplikasi Android.',
  'FX Developer',
  'Hiburan',
  '2.0.0',
  '1.0.0',
  'build.fxmovie.win.28.1226',
  '82 MB',
  'Rilis perdana aplikasi Windows dengan tampilan layar lebar ala Netflix, preview trailer saat hover, sinkronisasi akun lintas perangkat, dan pemutar video penuh.',
  'none',
  'Pembaruan Tersedia',
  'Versi terbaru FX Movie Desktop untuk Windows sudah tersedia.',
  '4.9',
  '13+'
) ON CONFLICT (app_slug) DO NOTHING;
