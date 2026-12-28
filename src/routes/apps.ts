import { Hono } from 'hono';
import { buildServerAppInfo } from '../config/information-app.js';
import { sql } from '../db.js';
import { verifyAccessToken } from '../lib/crypto.js';
import { fail, ok } from '../lib/response.js';
import type { AppEnv } from '../types/hono.js';

export interface DbAppReleaseRow {
  app_slug: string;
  app_name: string;
  tagline: string;
  description: string;
  developer_name: string;
  category: string;
  platform?: string;
  release_status?: string;
  contact_email?: string;
  website_url?: string;
  license_text?: string;
  icon_url: string | null;
  screenshots: string[] | unknown;
  latest_version: string;
  min_version: string;
  build_number: string;
  file_size: string;
  download_url: string;
  release_notes: string;
  update_mode: 'none' | 'optional' | 'pause';
  update_title: string;
  update_message: string;
  download_count: number;
  rating_text: string;
  age_rating: string;
  updated_at: string;
  created_at: string;
}

export interface DbAppHistoryRow {
  id: string;
  app_slug: string;
  version: string;
  build_number: string;
  file_size: string;
  download_url: string;
  release_notes: string;
  created_at: string;
}

export function serializeAppRelease(row: DbAppReleaseRow) {
  const screenshots = Array.isArray(row.screenshots)
    ? row.screenshots.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];

  return {
    appSlug: row.app_slug,
    appName: row.app_name,
    tagline: row.tagline ?? '',
    description: row.description ?? '',
    developerName: row.developer_name ?? 'FX Developer',
    category: row.category ?? 'Hiburan',
    platform: row.platform ?? (row.app_slug.includes('desktop') ? 'windows' : 'android'),
    releaseStatus: row.release_status ?? 'released',
    contactEmail: row.contact_email ?? 'fxdevelopers12@gmail.com',
    websiteUrl: row.website_url ?? 'fx-developer.vercel.app',
    licenseText: row.license_text ?? 'fx-developer.com/license',
    iconUrl: row.icon_url ?? null,
    screenshots,
    latestVersion: row.latest_version ?? '1.0.0',
    minVersion: row.min_version ?? '1.0.0',
    buildNumber: row.build_number ?? '',
    fileSize: row.file_size ?? '',
    downloadUrl: row.download_url ?? '',
    releaseNotes: row.release_notes ?? '',
    updateMode: row.update_mode ?? 'none',
    updateTitle: row.update_title ?? '',
    updateMessage: row.update_message ?? '',
    downloadCount: Number(row.download_count ?? 0),
    ratingText: row.rating_text ?? '4.9',
    ageRating: row.age_rating ?? '13+',
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  };
}

export function serializeAppHistory(row: DbAppHistoryRow) {
  return {
    id: row.id,
    appSlug: row.app_slug,
    version: row.version,
    buildNumber: row.build_number ?? '',
    fileSize: row.file_size ?? '',
    downloadUrl: row.download_url ?? '',
    releaseNotes: row.release_notes ?? '',
    createdAt: row.created_at,
  };
}

const apps = new Hono<AppEnv>();

// GET /api/v1/apps — Daftar publik seluruh aplikasi untuk halaman App Store multi-app
apps.get('/', async (c) => {
  try {
    const rows = await sql`
      SELECT *
      FROM app_releases
      ORDER BY app_name ASC
    `;
    return ok(c, {
      apps: (rows as DbAppReleaseRow[]).map(serializeAppRelease),
    });
  } catch (err) {
    console.error('[PublicListAppsError]', err);
    return fail(c, 500, 'APPS_LIST_FAILED', 'Gagal memuat daftar aplikasi.');
  }
});

// GET /api/v1/apps/:slug/info — Informasi aplikasi terpusat (DB admin -> fallback information-app.ts)
apps.get('/:slug/info', async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  const platform = c.req.query('platform') ?? 'android';
  const lang = c.req.query('lang') ?? 'id';

  let dbOverrides:
    | {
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
      }
    | undefined;

  if (slug && /^[a-z0-9-]+$/.test(slug)) {
    try {
      const appRows = await sql`
        SELECT app_name, tagline, description, developer_name, latest_version, build_number, platform, contact_email, website_url, license_text
        FROM app_releases
        WHERE app_slug = ${slug}
        LIMIT 1
      `;
      if (appRows.length > 0) {
        const r = appRows[0] as {
          app_name: string;
          tagline: string;
          description: string;
          developer_name: string;
          latest_version: string;
          build_number: string;
          platform?: string;
          contact_email?: string;
          website_url?: string;
          license_text?: string;
        };
        dbOverrides = {
          appName: r.app_name,
          tagline: r.tagline,
          description: r.description,
          developerName: r.developer_name,
          latestVersion: r.latest_version,
          buildNumber: r.build_number,
          platform: r.platform,
          contactEmail: r.contact_email,
          websiteUrl: r.website_url,
          license: r.license_text,
        };
      }
    } catch {
      // Tetap kembalikan nilai default dari information-app.ts bila DB sedang sibuk
    }
  }

  return ok(c, buildServerAppInfo({ platform, lang, dbOverrides }));
});

// GET /api/v1/apps/:slug — Dipakai oleh fx-movie-apk & halaman App Store client
apps.get('/:slug', async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
    return fail(c, 400, 'INVALID_APP_SLUG', 'Identifier aplikasi tidak valid.');
  }

  try {
    const appRows = await sql`
      SELECT *
      FROM app_releases
      WHERE app_slug = ${slug}
      LIMIT 1
    `;

    if (appRows.length === 0) {
      return fail(c, 404, 'APP_NOT_FOUND', 'Konfigurasi aplikasi tidak ditemukan.');
    }

    const historyRows = await sql`
      SELECT id, app_slug, version, build_number, file_size, download_url, release_notes, created_at
      FROM app_release_history
      WHERE app_slug = ${slug}
      ORDER BY created_at DESC
      LIMIT 20
    `;

    // Opsional: jika user mengirim Bearer token valid, ikut sertakan status akses terbaru akunnya
    // sekaligus catat versi aplikasi RIIL yang dipakai user ke user_app_versions
    const reportedVersion = (c.req.query('version') ?? '').trim().slice(0, 40);
    const reportedBuild = (c.req.query('build') ?? '').trim().slice(0, 80);
    const reportedPlatform = (c.req.query('platform') ?? (slug.includes('desktop') ? 'windows' : 'android'))
      .trim()
      .toLowerCase()
      .slice(0, 20);
    const reportedDevice = (c.req.query('device') ?? '').trim().slice(0, 120);
    const reportedOs = (c.req.query('os') ?? '').trim().slice(0, 80);
    const clientIp =
      (c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? '')
        .split(',')[0]
        ?.trim()
        .slice(0, 80) || null;

    let versionBlocked: {
      blocked: boolean;
      version: string;
      message: string;
    } | null = null;

    if (reportedVersion) {
      try {
        const blockRows = await sql`
          SELECT is_blocked, block_message
          FROM app_blocked_versions
          WHERE app_slug = ${slug} AND version = ${reportedVersion}
          LIMIT 1
        `;
        if (blockRows.length > 0 && (blockRows[0] as { is_blocked: boolean }).is_blocked) {
          const msg = String((blockRows[0] as { block_message?: string }).block_message ?? '').trim();
          versionBlocked = {
            blocked: true,
            version: reportedVersion,
            message:
              msg ||
              `Versi ${reportedVersion} sudah dinonaktifkan. Perbarui ke versi terbaru untuk melanjutkan.`,
          };
        }
      } catch {
        // Abaikan jika tabel belum tersedia
      }
    }

    let accountStatus: {
      isBanned: boolean;
      bannedReason: string | null;
      accessStatus: string;
      durationText: string | null;
      expiresAt: string | null;
    } | null = null;
    const authHeader = c.req.header('authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice('Bearer '.length).trim();
      if (token) {
        try {
          const userId = await verifyAccessToken(token);

          if (reportedVersion) {
            await sql`
              INSERT INTO user_app_versions (
                user_id, app_slug, app_version, build_number, platform, device_model, os_version, last_ip, last_seen_at
              ) VALUES (
                ${userId}::uuid, ${slug}, ${reportedVersion}, ${reportedBuild},
                ${reportedPlatform}, ${reportedDevice}, ${reportedOs}, ${clientIp}, NOW()
              )
              ON CONFLICT (user_id, app_slug)
              DO UPDATE SET
                app_version = EXCLUDED.app_version,
                build_number = EXCLUDED.build_number,
                platform = EXCLUDED.platform,
                device_model = CASE WHEN EXCLUDED.device_model <> '' THEN EXCLUDED.device_model ELSE user_app_versions.device_model END,
                os_version = CASE WHEN EXCLUDED.os_version <> '' THEN EXCLUDED.os_version ELSE user_app_versions.os_version END,
                last_ip = COALESCE(EXCLUDED.last_ip, user_app_versions.last_ip),
                last_seen_at = NOW()
            `.catch(() => {});
          }

          const uRows = await sql`
            SELECT is_banned, banned_reason, access_status, access_duration_text, access_expires_at
            FROM users
            WHERE id = ${userId}::uuid
            LIMIT 1
          `;
          if (uRows.length > 0) {
            const u = uRows[0] as {
              is_banned: boolean;
              banned_reason: string | null;
              access_status?: string | null;
              access_duration_text?: string | null;
              access_expires_at?: string | null;
            };
            const expired =
              Boolean(u.is_banned) &&
              Boolean(u.access_expires_at) &&
              new Date(u.access_expires_at as string).getTime() <= Date.now();
            if (expired) {
              await sql`
                UPDATE users
                SET is_banned = FALSE, access_status = 'active', banned_reason = NULL,
                    access_duration_text = NULL, access_expires_at = NULL, banned_at = NULL, updated_at = NOW()
                WHERE id = ${userId}::uuid
              `.catch(() => {});
              accountStatus = {
                isBanned: false,
                bannedReason: null,
                accessStatus: 'active',
                durationText: null,
                expiresAt: null,
              };
            } else {
              accountStatus = {
                isBanned: Boolean(u.is_banned),
                bannedReason: u.banned_reason ?? null,
                accessStatus:
                  u.is_banned && u.access_status && u.access_status !== 'active'
                    ? u.access_status
                    : u.is_banned
                      ? 'Dilarang akses'
                      : 'active',
                durationText: u.access_duration_text ?? null,
                expiresAt: u.access_expires_at ?? null,
              };
            }
          }
        } catch {
          // Token expired/invalid tidak menghalangi cek versi aplikasi
        }
      }
    }

    return ok(c, {
      app: serializeAppRelease(appRows[0] as DbAppReleaseRow),
      history: (historyRows as DbAppHistoryRow[]).map(serializeAppHistory),
      accountStatus,
      versionBlocked,
    });
  } catch (err) {
    console.error('[GetAppConfigError]', err);
    return fail(c, 500, 'APP_CONFIG_FAILED', 'Gagal memuat informasi aplikasi.');
  }
});

// POST /api/v1/apps/:slug/download — Tambah counter download dan kembalikan URL APK terbaru
apps.post('/:slug/download', async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
    return fail(c, 400, 'INVALID_APP_SLUG', 'Identifier aplikasi tidak valid.');
  }

  try {
    const updated = await sql`
      UPDATE app_releases
      SET download_count = download_count + 1
      WHERE app_slug = ${slug}
      RETURNING download_url, download_count, latest_version
    `;

    if (updated.length === 0) {
      return fail(c, 404, 'APP_NOT_FOUND', 'Aplikasi tidak ditemukan.');
    }

    const row = updated[0] as {
      download_url: string;
      download_count: number;
      latest_version: string;
    };

    return ok(c, {
      downloadUrl: row.download_url,
      downloadCount: Number(row.download_count),
      latestVersion: row.latest_version,
    });
  } catch (err) {
    console.error('[AppDownloadCountError]', err);
    return fail(c, 500, 'DOWNLOAD_TRACK_FAILED', 'Gagal memproses unduhan.');
  }
});

export default apps;
