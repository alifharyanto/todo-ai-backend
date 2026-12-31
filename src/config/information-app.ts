/**
 * Sumber informasi aplikasi TERPUSAT di backend (`backend-fx-developer`).
 * Ubah file ini untuk langsung memperbarui nama, versi, build, kontak, lisensi,
 * atau baris informasi kustom di aplikasi Android (.apk) & Windows (.exe)
 * TANPA perlu user mengunduh atau install ulang aplikasi!
 */
export interface BackendAppInfoRow {
  label: string;
  value: string;
  mono?: boolean;
}

export interface BackendAppInfoConfig {
  appName: string;
  tagline: string;
  description: string;
  developer: string;
  version: string;
  buildNumber: string;
  buildType: string;
  contactEmail: string;
  websiteUrl: string;
  license: string;
  platforms: {
    android: {
      platformLabel: string;
      packageId: string;
      buildNumber?: string;
    };
    windows: {
      platformLabel: string;
      packageId: string;
      buildNumber?: string;
    };
  };
  extraRows: {
    id: BackendAppInfoRow[];
    en: BackendAppInfoRow[];
  };
}

export const INFORMATION_APP: BackendAppInfoConfig = {
  appName: 'FX Movie',
  tagline: 'Streaming film, serial & anime',
  description: 'Pengalaman menonton film, serial, dan anime bergaya bioskop langsung dari FX Developer.',
  developer: 'FX Developer',
  version: '4.1.0',
  buildNumber: 'build.fxmovie.31.1226',
  buildType: 'com.fxmovie.android',
  contactEmail: 'fxdevelopers12@gmail.com',
  websiteUrl: 'fx-developer.vercel.app',
  license: 'fx-developer.com/license',
  platforms: {
    android: {
      platformLabel: 'Android',
      packageId: 'com.fxmovie.android',
      buildNumber: 'build.fxmovie.31.1226',
    },
    windows: {
      platformLabel: 'Windows',
      packageId: 'com.fxdeveloper.fxmovie',
      buildNumber: 'build.fxmovie.win.31.1226',
    },
  },
  extraRows: {
    id: [
      // Tambahkan baris kustom bahasa Indonesia di sini kapan saja:
      // { label: 'Server API', value: 'FX Developer Cloud' },
    ],
    en: [
      // Add custom English rows here anytime:
      // { label: 'API Server', value: 'FX Developer Cloud' },
    ],
  },
};

export function buildServerAppInfo(opts: {
  platform?: string;
  lang?: string;
  dbOverrides?: {
    appName?: string;
    tagline?: string;
    description?: string;
    developerName?: string;
    latestVersion?: string;
    buildNumber?: string;
    platform?: string;
    contactEmail?: string;
    websiteUrl?: string;
    license?: string;
  };
}) {
  const isEn = (opts.lang ?? '').toLowerCase().startsWith('en');
  const requestedPlatform = (opts.platform ?? '').trim().toLowerCase();
  const isWindows =
    requestedPlatform === 'windows' ||
    (!requestedPlatform && (opts.dbOverrides?.platform ?? '').toLowerCase() === 'windows');
  const plat = isWindows ? INFORMATION_APP.platforms.windows : INFORMATION_APP.platforms.android;
  const db = opts.dbOverrides ?? {};

  const info = {
    appName: db.appName?.trim() || INFORMATION_APP.appName,
    tagline: db.tagline?.trim() || INFORMATION_APP.tagline,
    description: db.description?.trim() ?? INFORMATION_APP.description,
    developer: db.developerName?.trim() || INFORMATION_APP.developer,
    version: db.latestVersion?.trim() || INFORMATION_APP.version,
    buildNumber: db.buildNumber?.trim() || plat.buildNumber || INFORMATION_APP.buildNumber,
    buildType: plat.packageId,
    platform: requestedPlatform ? plat.platformLabel : db.platform?.trim() || plat.platformLabel,
    contactEmail: db.contactEmail?.trim() || INFORMATION_APP.contactEmail,
    websiteUrl: db.websiteUrl?.trim() || INFORMATION_APP.websiteUrl,
    license: db.license?.trim() || INFORMATION_APP.license,
  };

  const rows: BackendAppInfoRow[] = isEn
    ? [
        { label: 'App Name', value: info.appName },
        { label: 'Developer', value: info.developer },
        { label: 'Version', value: info.version, mono: true },
        { label: 'Build Number', value: info.buildNumber, mono: true },
        { label: 'App ID', value: info.buildType, mono: true },
        { label: 'Platform', value: info.platform },
        { label: 'Contact', value: info.contactEmail, mono: true },
        ...(info.websiteUrl ? [{ label: 'Website', value: info.websiteUrl }] : []),
        { label: 'License', value: info.license },
        ...INFORMATION_APP.extraRows.en,
      ]
    : [
        { label: 'Nama Aplikasi', value: info.appName },
        { label: 'Pengembang', value: info.developer },
        { label: 'Versi Aplikasi', value: info.version, mono: true },
        { label: 'Build Number', value: info.buildNumber, mono: true },
        { label: 'Tipe Build', value: info.buildType, mono: true },
        { label: 'Platform', value: info.platform },
        { label: 'Kontak', value: info.contactEmail, mono: true },
        ...(info.websiteUrl ? [{ label: 'Website', value: info.websiteUrl }] : []),
        { label: 'Lisensi', value: info.license },
        ...INFORMATION_APP.extraRows.id,
      ];

  return { info, rows };
}
