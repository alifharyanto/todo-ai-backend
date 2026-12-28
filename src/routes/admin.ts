import { put } from '@vercel/blob';
import { Hono } from 'hono';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { sql } from '../db.js';
import { hashPassword, signAdminToken, verifyPassword } from '../lib/crypto.js';
import {
  lookupIpRegion,
  parseDurationToExpiry,
  parseUserAgent,
} from '../lib/duration.js';
import { fail, ok, validateJson } from '../lib/response.js';
import { requireAdmin } from '../middleware/auth.js';
import { timingSafeEqualStr } from '../request.js';
import {
  type DbAppHistoryRow,
  type DbAppReleaseRow,
  serializeAppHistory,
  serializeAppRelease,
} from './apps.js';
import type { AppEnv } from '../types/hono.js';

const adminLoginSchema = z.object({
  email: z.string().trim().email('Email admin tidak valid.'),
  password: z.string().min(1, 'Password admin wajib diisi.'),
});

const optionalUrlSchema = z
  .string()
  .trim()
  .max(2000)
  .refine(
    (val) => val === '' || /^https?:\/\//i.test(val),
    'URL harus diawali http:// atau https://',
  );

const appPlatformSchema = z.enum(['android', 'windows', 'ios', 'macos', 'linux', 'web']);
const releaseStatusSchema = z.enum(['released', 'maintenance', 'coming_soon', 'beta']);

const updateAppSchema = z.object({
  appName: z.string().trim().min(1).max(80).optional(),
  tagline: z.string().trim().max(200).optional(),
  description: z.string().trim().max(3000).optional(),
  developerName: z.string().trim().min(1).max(80).optional(),
  category: z.string().trim().min(1).max(60).optional(),
  platform: appPlatformSchema.optional(),
  releaseStatus: releaseStatusSchema.optional(),
  contactEmail: z.string().trim().max(120).optional(),
  websiteUrl: z.string().trim().max(200).optional(),
  licenseText: z.string().trim().max(200).optional(),
  iconUrl: optionalUrlSchema.nullable().optional(),
  screenshots: z.array(optionalUrlSchema.refine((u) => u.length > 0)).max(12).optional(),
  latestVersion: z.string().trim().min(1).max(40).optional(),
  minVersion: z.string().trim().min(1).max(40).optional(),
  buildNumber: z.string().trim().max(80).optional(),
  fileSize: z.string().trim().max(40).optional(),
  downloadUrl: optionalUrlSchema.optional(),
  releaseNotes: z.string().trim().max(4000).optional(),
  updateMode: z.enum(['none', 'optional', 'pause']).optional(),
  updateTitle: z.string().trim().max(120).optional(),
  updateMessage: z.string().trim().max(1000).optional(),
  ratingText: z.string().trim().max(10).optional(),
  ageRating: z.string().trim().max(10).optional(),
});

const createReleaseSchema = z.object({
  version: z.string().trim().min(1, 'Versi wajib diisi.').max(40),
  buildNumber: z.string().trim().max(80).optional().default(''),
  fileSize: z.string().trim().max(40).optional().default(''),
  downloadUrl: optionalUrlSchema.optional().default(''),
  releaseNotes: z.string().trim().max(4000).optional().default(''),
  setAsLatest: z.boolean().optional().default(true),
});

const createAppSchema = z.object({
  appSlug: z
    .string()
    .trim()
    .toLowerCase()
    .min(2, 'Slug minimal 2 karakter.')
    .max(60)
    .regex(/^[a-z0-9-]+$/, 'Slug hanya boleh huruf kecil, angka, dan tanda strip (-).'),
  appName: z.string().trim().min(1, 'Nama aplikasi wajib diisi.').max(80),
  tagline: z.string().trim().max(200).optional().default(''),
  description: z.string().trim().max(3000).optional().default(''),
  developerName: z.string().trim().min(1).max(80).optional().default('FX Developer'),
  category: z.string().trim().min(1).max(60).optional().default('Hiburan'),
  platform: appPlatformSchema.optional().default('android'),
  releaseStatus: releaseStatusSchema.optional().default('released'),
  contactEmail: z.string().trim().max(120).optional().default('fxdevelopers12@gmail.com'),
  websiteUrl: z.string().trim().max(200).optional().default('fx-developer.vercel.app'),
  licenseText: z.string().trim().max(200).optional().default('fx-developer.com/license'),
  iconUrl: optionalUrlSchema.nullable().optional(),
  latestVersion: z.string().trim().min(1).max(40).optional().default('1.0.0'),
  minVersion: z.string().trim().min(1).max(40).optional().default('1.0.0'),
  buildNumber: z.string().trim().max(80).optional().default(''),
  fileSize: z.string().trim().max(40).optional().default(''),
  downloadUrl: optionalUrlSchema.optional().default(''),
  releaseNotes: z.string().trim().max(4000).optional().default(''),
  ratingText: z.string().trim().max(10).optional().default('4.9'),
  ageRating: z.string().trim().max(10).optional().default('13+'),
});

const adminUpdateUserSchema = z.object({
  fullName: z.string().trim().min(2).max(100).optional(),
  email: z.string().trim().email('Format email tidak valid.').max(255).optional(),
  emailVerified: z.boolean().optional(),
  newPassword: z.string().min(8, 'Password baru minimal 8 karakter.').max(72).optional(),
});

const accessUpdateSchema = z.object({
  restricted: z.boolean(),
  statusLabel: z.string().trim().max(80).optional().default('Dilarang akses'),
  message: z.string().trim().max(1000).optional().default(''),
  durationText: z.string().trim().max(80).optional().default(''),
  expiresAt: z.string().trim().max(64).optional().nullable(),
});

const banUserSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

const admin = new Hono<AppEnv>();

// POST /api/v1/admin/login — Panel login admin khusus (email + password dari ENV)
admin.post('/login', validateJson(adminLoginSchema), async (c) => {
  const { email, password } = c.req.valid('json');
  const env = getEnv();
  const configuredEmail = env.ADMIN_EMAIL.trim().toLowerCase();
  const configuredPassword = env.ADMIN_PASSWORD;

  if (!configuredEmail || !configuredPassword) {
    return fail(
      c,
      503,
      'ADMIN_NOT_CONFIGURED',
      'ADMIN_EMAIL atau ADMIN_PASSWORD belum dikonfigurasi di backend-fx-developer/.env.',
    );
  }

  const emailMatches = timingSafeEqualStr(email.trim().toLowerCase(), configuredEmail);
  let passwordMatches = false;

  if (configuredPassword.startsWith('$2a$') || configuredPassword.startsWith('$2b$')) {
    passwordMatches = await verifyPassword(password, configuredPassword);
  } else {
    passwordMatches = timingSafeEqualStr(password, configuredPassword);
  }

  if (!emailMatches || !passwordMatches) {
    return fail(c, 401, 'INVALID_ADMIN_CREDENTIALS', 'Email admin atau password salah.');
  }

  const session = await signAdminToken(configuredEmail);
  return ok(c, {
    token: session.token,
    email: configuredEmail,
    expiresIn: session.expiresIn,
  });
});

// Semua endpoint admin di bawah wajib JWT admin
admin.use('*', requireAdmin);

// GET /api/v1/admin/me
admin.get('/me', (c) => {
  return ok(c, { email: c.get('adminEmail') });
});

// GET /api/v1/admin/overview — Ringkasan SaaS lintas seluruh aplikasi & pengguna
admin.get('/overview', async (c) => {
  try {
    const [appRows, userStatsRows, sessionStatsRows, recentReleaseRows] = await Promise.all([
      sql`SELECT * FROM app_releases ORDER BY app_name ASC`,
      sql`
        SELECT
          COUNT(*)::int AS total_users,
          COUNT(*) FILTER (WHERE is_banned = TRUE)::int AS banned_users,
          COUNT(*) FILTER (WHERE email_verified = TRUE)::int AS verified_users
        FROM users
      `,
      sql`
        SELECT COUNT(*)::int AS active_sessions
        FROM refresh_tokens
        WHERE revoked_at IS NULL AND expires_at > NOW()
      `,
      sql`
        SELECT h.id, h.app_slug, h.version, h.build_number, h.file_size, h.download_url, h.release_notes, h.created_at, a.app_name
        FROM app_release_history h
        INNER JOIN app_releases a ON a.app_slug = h.app_slug
        ORDER BY h.created_at DESC
        LIMIT 8
      `,
    ]);

    const apps = (appRows as DbAppReleaseRow[]).map(serializeAppRelease);
    const totalDownloads = apps.reduce((sum, a) => sum + (a.downloadCount || 0), 0);
    const pausedApps = apps.filter((a) => a.updateMode === 'pause').length;
    const optionalApps = apps.filter((a) => a.updateMode === 'optional').length;
    const userStats = (userStatsRows[0] ?? {
      total_users: 0,
      banned_users: 0,
      verified_users: 0,
    }) as {
      total_users: number;
      banned_users: number;
      verified_users: number;
    };
    const activeSessions = Number(
      (sessionStatsRows[0] as { active_sessions?: number } | undefined)?.active_sessions ?? 0,
    );

    const recentReleases = recentReleaseRows.map((r) => {
      const row = r as DbAppHistoryRow & { app_name: string };
      return {
        ...serializeAppHistory(row),
        appName: row.app_name,
      };
    });

    return ok(c, {
      apps,
      stats: {
        totalApps: apps.length,
        pausedApps,
        optionalApps,
        activeApps: Math.max(0, apps.length - pausedApps),
        totalDownloads,
        totalUsers: Number(userStats.total_users ?? 0),
        bannedUsers: Number(userStats.banned_users ?? 0),
        verifiedUsers: Number(userStats.verified_users ?? 0),
        activeSessions,
      },
      recentReleases,
    });
  } catch (err) {
    console.error('[AdminOverviewError]', err);
    return fail(c, 500, 'ADMIN_OVERVIEW_FAILED', 'Gagal memuat ringkasan dashboard.');
  }
});

// GET /api/v1/admin/apps
admin.get('/apps', async (c) => {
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
    console.error('[AdminListAppsError]', err);
    return fail(c, 500, 'ADMIN_APPS_FAILED', 'Gagal memuat daftar aplikasi.');
  }
});

// POST /api/v1/admin/apps — Tambah aplikasi baru untuk dikontrol di Admin Panel
admin.post('/apps', validateJson(createAppSchema), async (c) => {
  const body = c.req.valid('json');
  try {
    const existing = await sql`
      SELECT app_slug FROM app_releases WHERE app_slug = ${body.appSlug} LIMIT 1
    `;
    if (existing.length > 0) {
      return fail(c, 409, 'APP_EXISTS', `Aplikasi dengan slug "${body.appSlug}" sudah terdaftar.`);
    }

    const inserted = await sql`
      INSERT INTO app_releases (
        app_slug, app_name, tagline, description, developer_name, category,
        platform, release_status, contact_email, website_url, license_text, icon_url,
        latest_version, min_version, build_number, file_size, download_url, release_notes,
        rating_text, age_rating, update_mode, update_title, update_message
      ) VALUES (
        ${body.appSlug},
        ${body.appName},
        ${body.tagline},
        ${body.description},
        ${body.developerName},
        ${body.category},
        ${body.platform},
        ${body.releaseStatus},
        ${body.contactEmail},
        ${body.websiteUrl},
        ${body.licenseText},
        ${body.iconUrl ?? null},
        ${body.latestVersion},
        ${body.minVersion},
        ${body.buildNumber},
        ${body.fileSize},
        ${body.downloadUrl},
        ${body.releaseNotes},
        ${body.ratingText},
        ${body.ageRating},
        'none',
        'Pembaruan Tersedia',
        ${`Versi terbaru ${body.appName} sudah tersedia.`}
      )
      RETURNING *
    `;

    return ok(
      c,
      { app: serializeAppRelease(inserted[0] as DbAppReleaseRow) },
      undefined,
      201,
    );
  } catch (err) {
    console.error('[AdminCreateAppError]', err);
    return fail(c, 500, 'ADMIN_CREATE_APP_FAILED', 'Gagal menambahkan aplikasi baru.');
  }
});

// DELETE /api/v1/admin/apps/:slug — Hapus aplikasi dari daftar kontrol admin
admin.delete('/apps/:slug', async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  try {
    const deleted = await sql`
      DELETE FROM app_releases
      WHERE app_slug = ${slug}
      RETURNING app_slug
    `;
    if (deleted.length === 0) {
      return fail(c, 404, 'APP_NOT_FOUND', 'Aplikasi tidak ditemukan.');
    }
    return ok(c, { deleted: true, appSlug: slug });
  } catch (err) {
    console.error('[AdminDeleteAppError]', err);
    return fail(c, 500, 'ADMIN_DELETE_APP_FAILED', 'Gagal menghapus aplikasi.');
  }
});

// GET /api/v1/admin/apps/:slug
admin.get('/apps/:slug', async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  try {
    const [appRows, historyRows, userStatsRows] = await Promise.all([
      sql`SELECT * FROM app_releases WHERE app_slug = ${slug} LIMIT 1`,
      sql`
        SELECT id, app_slug, version, build_number, file_size, download_url, release_notes, created_at
        FROM app_release_history
        WHERE app_slug = ${slug}
        ORDER BY created_at DESC
        LIMIT 30
      `,
      sql`
        SELECT
          COUNT(*)::int AS total_users,
          COUNT(*) FILTER (WHERE is_banned = TRUE)::int AS banned_users
        FROM users
      `,
    ]);

    if (appRows.length === 0) {
      return fail(c, 404, 'APP_NOT_FOUND', 'Aplikasi tidak ditemukan.');
    }

    const stats = (userStatsRows[0] ?? { total_users: 0, banned_users: 0 }) as {
      total_users: number;
      banned_users: number;
    };

    return ok(c, {
      app: serializeAppRelease(appRows[0] as DbAppReleaseRow),
      history: (historyRows as DbAppHistoryRow[]).map(serializeAppHistory),
      stats: {
        totalUsers: Number(stats.total_users ?? 0),
        bannedUsers: Number(stats.banned_users ?? 0),
      },
    });
  } catch (err) {
    console.error('[AdminGetAppError]', err);
    return fail(c, 500, 'ADMIN_APP_FAILED', 'Gagal memuat konfigurasi aplikasi.');
  }
});

// PATCH /api/v1/admin/apps/:slug
admin.patch('/apps/:slug', validateJson(updateAppSchema), async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  const body = c.req.valid('json');

  try {
    const existingRows = await sql`
      SELECT * FROM app_releases WHERE app_slug = ${slug} LIMIT 1
    `;
    if (existingRows.length === 0) {
      return fail(c, 404, 'APP_NOT_FOUND', 'Aplikasi tidak ditemukan.');
    }

    const current = existingRows[0] as DbAppReleaseRow;
    const currentScreenshots = Array.isArray(current.screenshots)
      ? current.screenshots.filter((s): s is string => typeof s === 'string')
      : [];

    const nextScreenshots =
      body.screenshots !== undefined ? body.screenshots : currentScreenshots;

    const updated = await sql`
      UPDATE app_releases
      SET
        app_name = ${body.appName ?? current.app_name},
        tagline = ${body.tagline ?? current.tagline},
        description = ${body.description ?? current.description},
        developer_name = ${body.developerName ?? current.developer_name},
        category = ${body.category ?? current.category},
        platform = ${body.platform ?? current.platform ?? 'android'},
        release_status = ${body.releaseStatus ?? current.release_status ?? 'released'},
        contact_email = ${body.contactEmail ?? current.contact_email ?? 'fxdevelopers12@gmail.com'},
        website_url = ${body.websiteUrl ?? current.website_url ?? 'fx-developer.vercel.app'},
        license_text = ${body.licenseText ?? current.license_text ?? 'fx-developer.com/license'},
        icon_url = ${body.iconUrl === undefined ? current.icon_url : body.iconUrl || null},
        screenshots = ${JSON.stringify(nextScreenshots)}::jsonb,
        latest_version = ${body.latestVersion ?? current.latest_version},
        min_version = ${body.minVersion ?? current.min_version},
        build_number = ${body.buildNumber ?? current.build_number},
        file_size = ${body.fileSize ?? current.file_size},
        download_url = ${body.downloadUrl ?? current.download_url},
        release_notes = ${body.releaseNotes ?? current.release_notes},
        update_mode = ${body.updateMode ?? current.update_mode},
        update_title = ${body.updateTitle ?? current.update_title},
        update_message = ${body.updateMessage ?? current.update_message},
        rating_text = ${body.ratingText ?? current.rating_text},
        age_rating = ${body.ageRating ?? current.age_rating},
        updated_at = NOW()
      WHERE app_slug = ${slug}
      RETURNING *
    `;

    return ok(c, {
      app: serializeAppRelease(updated[0] as DbAppReleaseRow),
    });
  } catch (err) {
    console.error('[AdminUpdateAppError]', err);
    return fail(c, 500, 'ADMIN_UPDATE_APP_FAILED', 'Gagal memperbarui konfigurasi aplikasi.');
  }
});

// POST /api/v1/admin/apps/:slug/releases — Simpan catatan rilis baru ke riwayat versi
admin.post('/apps/:slug/releases', validateJson(createReleaseSchema), async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  const body = c.req.valid('json');

  try {
    const appRows = await sql`
      SELECT app_slug FROM app_releases WHERE app_slug = ${slug} LIMIT 1
    `;
    if (appRows.length === 0) {
      return fail(c, 404, 'APP_NOT_FOUND', 'Aplikasi tidak ditemukan.');
    }

    const inserted = await sql`
      INSERT INTO app_release_history (
        app_slug, version, build_number, file_size, download_url, release_notes
      ) VALUES (
        ${slug},
        ${body.version},
        ${body.buildNumber},
        ${body.fileSize},
        ${body.downloadUrl},
        ${body.releaseNotes}
      )
      RETURNING *
    `;

    let updatedApp: ReturnType<typeof serializeAppRelease> | null = null;
    if (body.setAsLatest) {
      const updated = await sql`
        UPDATE app_releases
        SET
          latest_version = ${body.version},
          build_number = CASE WHEN ${body.buildNumber} <> '' THEN ${body.buildNumber} ELSE build_number END,
          file_size = CASE WHEN ${body.fileSize} <> '' THEN ${body.fileSize} ELSE file_size END,
          download_url = CASE WHEN ${body.downloadUrl} <> '' THEN ${body.downloadUrl} ELSE download_url END,
          release_notes = CASE WHEN ${body.releaseNotes} <> '' THEN ${body.releaseNotes} ELSE release_notes END,
          updated_at = NOW()
        WHERE app_slug = ${slug}
        RETURNING *
      `;
      if (updated.length > 0) {
        updatedApp = serializeAppRelease(updated[0] as DbAppReleaseRow);
      }
    }

    return ok(
      c,
      {
        release: serializeAppHistory(inserted[0] as DbAppHistoryRow),
        app: updatedApp,
      },
      undefined,
      201,
    );
  } catch (err) {
    console.error('[AdminCreateReleaseError]', err);
    return fail(c, 500, 'ADMIN_RELEASE_FAILED', 'Gagal menambahkan riwayat rilis.');
  }
});

// Helper slug versi: "2.0.0" <-> "v2-0-0"
function versionToSlug(version: string): string {
  return `v${version.trim().replace(/^v/i, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
}

function normalizeVersionFromSlug(versionSlug: string): string {
  return versionSlug.trim().replace(/^v/i, '').replace(/-/g, '.');
}

const toggleVersionBlockSchema = z.object({
  isBlocked: z.boolean(),
  blockMessage: z.string().trim().max(500).optional().default(''),
});

// GET /api/v1/admin/apps/:slug/versions — Rekap semua versi riil dari rilis & pengguna aktif
admin.get('/apps/:slug/versions', async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  try {
    const [appRows, historyRows, userVersionRows, blockedRows] = await Promise.all([
      sql`SELECT latest_version FROM app_releases WHERE app_slug = ${slug} LIMIT 1`,
      sql`SELECT DISTINCT version FROM app_release_history WHERE app_slug = ${slug}`,
      sql`
        SELECT app_version, COUNT(*)::int AS user_count, MAX(last_seen_at) AS last_seen_at
        FROM user_app_versions
        WHERE app_slug = ${slug}
        GROUP BY app_version
      `.catch(() => []),
      sql`
        SELECT version, is_blocked, block_message
        FROM app_blocked_versions
        WHERE app_slug = ${slug}
      `.catch(() => []),
    ]);

    if (appRows.length === 0) {
      return fail(c, 404, 'APP_NOT_FOUND', 'Aplikasi tidak ditemukan.');
    }

    const latestVersion = String((appRows[0] as { latest_version: string }).latest_version);
    const map = new Map<
      string,
      {
        version: string;
        versionSlug: string;
        userCount: number;
        isBlocked: boolean;
        blockMessage: string;
        isLatest: boolean;
        lastSeenAt: string | null;
      }
    >();

    const ensure = (ver: string) => {
      const clean = ver.trim().replace(/^v/i, '');
      if (!clean) return null;
      if (!map.has(clean)) {
        map.set(clean, {
          version: clean,
          versionSlug: versionToSlug(clean),
          userCount: 0,
          isBlocked: false,
          blockMessage: '',
          isLatest: clean === latestVersion.replace(/^v/i, ''),
          lastSeenAt: null,
        });
      }
      return map.get(clean)!;
    };

    ensure(latestVersion);
    for (const r of historyRows) ensure(String((r as { version: string }).version));
    for (const r of userVersionRows) {
      const row = r as { app_version: string; user_count: number; last_seen_at: string | null };
      const entry = ensure(row.app_version);
      if (entry) {
        entry.userCount = Number(row.user_count ?? 0);
        entry.lastSeenAt = row.last_seen_at;
      }
    }
    for (const r of blockedRows) {
      const row = r as { version: string; is_blocked: boolean; block_message: string };
      const entry = ensure(row.version);
      if (entry) {
        entry.isBlocked = Boolean(row.is_blocked);
        entry.blockMessage = row.block_message ?? '';
      }
    }

    const versions = Array.from(map.values()).sort((a, b) => {
      if (a.isLatest !== b.isLatest) return a.isLatest ? -1 : 1;
      return b.version.localeCompare(a.version, undefined, { numeric: true });
    });

    return ok(c, { versions });
  } catch (err) {
    console.error('[AdminAppVersionsError]', err);
    return fail(c, 500, 'ADMIN_VERSIONS_FAILED', 'Gagal memuat daftar versi.');
  }
});

// GET /api/v1/admin/apps/:slug/versions/:versionSlug/users — Daftar user pada versi tertentu
admin.get('/apps/:slug/versions/:versionSlug/users', async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  const rawSlug = c.req.param('versionSlug').trim();
  const version = normalizeVersionFromSlug(rawSlug);

  try {
    const [appRows, userRows, blockRows] = await Promise.all([
      sql`SELECT app_name, latest_version FROM app_releases WHERE app_slug = ${slug} LIMIT 1`,
      sql`
        SELECT
          u.id,
          u.email,
          u.full_name,
          u.email_verified,
          u.is_banned,
          u.access_status,
          v.app_version,
          v.build_number,
          v.platform,
          v.device_model,
          v.os_version,
          v.last_ip,
          v.last_seen_at
        FROM user_app_versions v
        INNER JOIN users u ON u.id = v.user_id
        WHERE v.app_slug = ${slug}
          AND v.app_version = ${version}
        ORDER BY v.last_seen_at DESC
        LIMIT 300
      `,
      sql`
        SELECT is_blocked, block_message
        FROM app_blocked_versions
        WHERE app_slug = ${slug} AND version = ${version}
        LIMIT 1
      `.catch(() => []),
    ]);

    if (appRows.length === 0) {
      return fail(c, 404, 'APP_NOT_FOUND', 'Aplikasi tidak ditemukan.');
    }

    const appMeta = appRows[0] as { app_name: string; latest_version: string };
    const blk = blockRows[0] as { is_blocked?: boolean; block_message?: string } | undefined;

    const users = userRows.map((r) => {
      const row = r as {
        id: string;
        email: string;
        full_name: string;
        email_verified: boolean;
        is_banned: boolean;
        access_status: string | null;
        app_version: string;
        build_number: string;
        platform: string;
        device_model: string;
        os_version: string;
        last_ip: string | null;
        last_seen_at: string;
      };
      return {
        id: row.id,
        email: String(row.email),
        fullName: row.full_name,
        emailVerified: Boolean(row.email_verified),
        isBanned: Boolean(row.is_banned),
        accessStatus: row.access_status ?? 'active',
        appVersion: row.app_version,
        buildNumber: row.build_number,
        platform: row.platform,
        deviceModel: row.device_model,
        osVersion: row.os_version,
        lastIp: row.last_ip,
        lastSeenAt: row.last_seen_at,
      };
    });

    return ok(c, {
      appName: appMeta.app_name,
      latestVersion: appMeta.latest_version,
      version,
      versionSlug: versionToSlug(version),
      isBlocked: Boolean(blk?.is_blocked),
      blockMessage: blk?.block_message ?? '',
      users,
    });
  } catch (err) {
    console.error('[AdminVersionUsersError]', err);
    return fail(c, 500, 'ADMIN_VERSION_USERS_FAILED', 'Gagal memuat pengguna versi ini.');
  }
});

// PATCH /api/v1/admin/apps/:slug/versions/:versionSlug/toggle — Offline / larang akses versi tertentu
admin.patch(
  '/apps/:slug/versions/:versionSlug/toggle',
  validateJson(toggleVersionBlockSchema),
  async (c) => {
    const slug = c.req.param('slug').trim().toLowerCase();
    const rawSlug = c.req.param('versionSlug').trim();
    const version = normalizeVersionFromSlug(rawSlug);
    const body = c.req.valid('json');

    try {
      await sql`
        INSERT INTO app_blocked_versions (app_slug, version, is_blocked, block_message, updated_at)
        VALUES (${slug}, ${version}, ${body.isBlocked}, ${body.blockMessage}, NOW())
        ON CONFLICT (app_slug, version)
        DO UPDATE SET
          is_blocked = EXCLUDED.is_blocked,
          block_message = EXCLUDED.block_message,
          updated_at = NOW()
      `;

      return ok(c, {
        appSlug: slug,
        version,
        versionSlug: versionToSlug(version),
        isBlocked: body.isBlocked,
        blockMessage: body.blockMessage,
      });
    } catch (err) {
      console.error('[AdminToggleVersionError]', err);
      return fail(c, 500, 'ADMIN_TOGGLE_VERSION_FAILED', 'Gagal memperbarui status versi.');
    }
  },
);

// DELETE /api/v1/admin/apps/:slug/releases/:id
admin.delete('/apps/:slug/releases/:id', async (c) => {
  const slug = c.req.param('slug').trim().toLowerCase();
  const id = c.req.param('id').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return fail(c, 400, 'INVALID_ID', 'ID rilis tidak valid.');
  }

  try {
    await sql`
      DELETE FROM app_release_history
      WHERE id = ${id}::uuid AND app_slug = ${slug}
    `;
    return ok(c, { deleted: true });
  } catch (err) {
    console.error('[AdminDeleteReleaseError]', err);
    return fail(c, 500, 'ADMIN_DELETE_RELEASE_FAILED', 'Gagal menghapus riwayat rilis.');
  }
});

// POST /api/v1/admin/upload — Upload ikon, screenshot, atau APK ke Vercel Blob
admin.post('/upload', async (c) => {
  const env = getEnv();
  if (!env.BLOB_READ_WRITE_TOKEN.trim()) {
    return fail(
      c,
      503,
      'BLOB_NOT_CONFIGURED',
      'BLOB_READ_WRITE_TOKEN belum diatur di backend-fx-developer/.env. Kamu juga bisa menempelkan URL file secara manual.',
    );
  }

  try {
    const formData = await c.req.formData();
    const file = formData.get('file');
    const folderRaw = String(formData.get('folder') ?? 'fx-movie-apk')
      .trim()
      .replace(/[^a-zA-Z0-9/_-]/g, '');

    if (!(file instanceof File)) {
      return fail(c, 400, 'FILE_REQUIRED', 'Pilih file untuk diunggah.');
    }

    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const pathname = `${folderRaw || 'fx-movie-apk'}/${Date.now()}-${safeName}`;

    const blob = await put(pathname, file, {
      access: 'public',
      token: env.BLOB_READ_WRITE_TOKEN.trim(),
    });

    return ok(c, {
      url: blob.url,
      pathname: blob.pathname,
      size: file.size,
      contentType: file.type,
    });
  } catch (err) {
    console.error('[AdminBlobUploadError]', err);
    return fail(c, 500, 'UPLOAD_FAILED', 'Gagal mengunggah file ke Vercel Blob.');
  }
});

// GET /api/v1/admin/users?q=...
admin.get('/users', async (c) => {
  const q = (c.req.query('q') ?? '').trim().toLowerCase();
  const pattern = `%${q}%`;

  try {
    const rows = q
      ? await sql`
          SELECT
            u.id,
            u.email,
            u.full_name,
            u.avatar_url,
            u.email_verified,
            u.is_banned,
            u.banned_reason,
            u.banned_at,
            u.created_at,
            COUNT(rt.id) FILTER (WHERE rt.revoked_at IS NULL AND rt.expires_at > NOW())::int AS active_sessions
          FROM users u
          LEFT JOIN refresh_tokens rt ON rt.user_id = u.id
          WHERE LOWER(u.email::text) LIKE ${pattern}
             OR LOWER(u.full_name) LIKE ${pattern}
          GROUP BY u.id
          ORDER BY u.is_banned DESC, u.created_at DESC
          LIMIT 200
        `
      : await sql`
          SELECT
            u.id,
            u.email,
            u.full_name,
            u.avatar_url,
            u.email_verified,
            u.is_banned,
            u.banned_reason,
            u.banned_at,
            u.created_at,
            COUNT(rt.id) FILTER (WHERE rt.revoked_at IS NULL AND rt.expires_at > NOW())::int AS active_sessions
          FROM users u
          LEFT JOIN refresh_tokens rt ON rt.user_id = u.id
          GROUP BY u.id
          ORDER BY u.is_banned DESC, u.created_at DESC
          LIMIT 200
        `;

    const users = rows.map((r) => {
      const row = r as {
        id: string;
        email: string;
        full_name: string;
        avatar_url: string | null;
        email_verified: boolean;
        is_banned: boolean;
        banned_reason: string | null;
        banned_at: string | null;
        created_at: string;
        active_sessions: number;
      };
      return {
        id: row.id,
        email: String(row.email),
        fullName: row.full_name,
        avatarUrl: row.avatar_url,
        emailVerified: Boolean(row.email_verified),
        isBanned: Boolean(row.is_banned),
        bannedReason: row.banned_reason ?? null,
        bannedAt: row.banned_at ?? null,
        createdAt: row.created_at,
        activeSessions: Number(row.active_sessions ?? 0),
      };
    });

    return ok(c, { users });
  } catch (err) {
    console.error('[AdminListUsersError]', err);
    return fail(c, 500, 'ADMIN_USERS_FAILED', 'Gagal memuat daftar pengguna.');
  }
});

// GET /api/v1/admin/users/:id — Detail lengkap akun (profil, sesi, riwayat tontonan, watchlist, like, personalisasi)
// CATATAN KEAMANAN: Password tidak pernah disimpan/ditampilkan sebagai plaintext (hanya hash bcrypt).
admin.get('/users/:id', async (c) => {
  const userId = c.req.param('id').trim();
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    return fail(c, 400, 'INVALID_USER_ID', 'ID pengguna tidak valid.');
  }

  try {
    const [userRows, sessionRows, progressRows, watchlistRows, ratingRows, prefRows] =
      await Promise.all([
        sql`
          SELECT id, email, full_name, avatar_url, password_hash, google_id, email_verified, timezone,
                 is_banned, banned_reason, access_status, access_duration_text, access_expires_at,
                 banned_at, created_at, updated_at
          FROM users
          WHERE id = ${userId}::uuid
          LIMIT 1
        `,
        sql`
          SELECT id, user_agent, ip, created_at, expires_at, revoked_at
          FROM refresh_tokens
          WHERE user_id = ${userId}::uuid
            AND revoked_at IS NULL
            AND expires_at > NOW()
          ORDER BY created_at DESC
          LIMIT 20
        `,
        sql`
          SELECT media_id, entry_json, last_updated, updated_at
          FROM user_movie_progress
          WHERE user_id = ${userId}::uuid
          ORDER BY last_updated DESC
          LIMIT 50
        `,
        sql`
          SELECT media_type, media_id, item_json, created_at
          FROM user_movie_watchlist
          WHERE user_id = ${userId}::uuid
          ORDER BY created_at DESC
          LIMIT 50
        `,
        sql`
          SELECT media_type, media_id, rating, updated_at
          FROM user_movie_ratings
          WHERE user_id = ${userId}::uuid
          ORDER BY updated_at DESC
          LIMIT 100
        `,
        sql`
          SELECT status, enabled, selected_genres, ai_summary, updated_at
          FROM user_movie_personalization
          WHERE user_id = ${userId}::uuid
          LIMIT 1
        `.catch(() => []),
      ]);

    if (userRows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const u = userRows[0] as {
      id: string;
      email: string;
      full_name: string;
      avatar_url: string | null;
      password_hash: string | null;
      google_id: string | null;
      email_verified: boolean;
      timezone: string;
      is_banned: boolean;
      banned_reason: string | null;
      access_status?: string | null;
      access_duration_text?: string | null;
      access_expires_at?: string | null;
      banned_at: string | null;
      created_at: string;
      updated_at: string;
    };

    // Enrich sesi aktif dengan detail perangkat & lokasi IP (region/kota/negara/ISP)
    const enrichedSessions = await Promise.all(
      sessionRows.map(async (raw) => {
        const s = raw as {
          id: string;
          user_agent: string | null;
          ip: string | null;
          created_at: string;
          expires_at: string;
        };
        const [device, location] = await Promise.all([
          Promise.resolve(parseUserAgent(s.user_agent)),
          lookupIpRegion(s.ip),
        ]);
        return {
          ...s,
          device,
          location,
        };
      }),
    );

    const watchHistory = progressRows.map((r) => {
      const row = r as {
        media_id: string;
        entry_json: {
          id?: number;
          type?: string;
          title?: string;
          poster_path?: string | null;
          last_season_watched?: string;
          last_episode_watched?: string;
          progress?: { watched?: number; duration?: number };
          show_progress?: Record<string, { progress?: { watched?: number; duration?: number } }>;
        };
        last_updated: number;
      };
      const entry = row.entry_json ?? {};
      const epKey =
        entry.last_season_watched && entry.last_episode_watched
          ? `s${entry.last_season_watched}e${entry.last_episode_watched}`
          : '';
      const epProg = epKey ? entry.show_progress?.[epKey]?.progress : undefined;
      const watched = Number(epProg?.watched ?? entry.progress?.watched ?? 0);
      const duration = Number(epProg?.duration ?? entry.progress?.duration ?? 0);
      const percent =
        duration > 0 ? Math.min(100, Math.round((watched / duration) * 100)) : 0;

      return {
        mediaId: row.media_id,
        type: entry.type ?? 'movie',
        title: entry.title ?? `Media #${row.media_id}`,
        posterPath: entry.poster_path ?? null,
        season: entry.last_season_watched ?? null,
        episode: entry.last_episode_watched ?? null,
        watchedSec: Math.max(0, Math.round(watched)),
        durationSec: Math.max(0, Math.round(duration)),
        percent,
        lastUpdated: Number(row.last_updated ?? 0),
      };
    });

    const watchlist = watchlistRows.map((r) => {
      const row = r as {
        media_type: string;
        media_id: number;
        item_json?: { title?: string; posterPath?: string | null; year?: string };
        created_at: string;
      };
      return {
        mediaType: row.media_type,
        mediaId: row.media_id,
        title: row.item_json?.title ?? `Media #${row.media_id}`,
        posterPath: row.item_json?.posterPath ?? null,
        year: row.item_json?.year ?? '',
        createdAt: row.created_at,
      };
    });

    const ratings = ratingRows.map((r) => {
      const row = r as {
        media_type: string;
        media_id: number;
        rating: 'dislike' | 'like' | 'love';
        updated_at: string;
      };
      const matchWatch =
        watchlist.find((w) => w.mediaType === row.media_type && w.mediaId === row.media_id)?.title ??
        watchHistory.find((h) => h.type === row.media_type && h.mediaId === String(row.media_id))?.title ??
        `${row.media_type.toUpperCase()} #${row.media_id}`;
      return {
        mediaType: row.media_type,
        mediaId: row.media_id,
        title: matchWatch,
        rating: row.rating,
        updatedAt: row.updated_at,
      };
    });

    const prefRow = prefRows[0] as
      | {
          status: string;
          enabled: boolean;
          selected_genres: unknown;
          ai_summary: string | null;
          updated_at: string;
        }
      | undefined;

    return ok(c, {
      user: {
        id: u.id,
        email: String(u.email),
        fullName: u.full_name,
        avatarUrl: u.avatar_url,
        hasPassword: Boolean(u.password_hash),
        hasGoogleLinked: Boolean(u.google_id),
        emailVerified: Boolean(u.email_verified),
        timezone: u.timezone,
        isBanned: Boolean(u.is_banned),
        bannedReason: u.banned_reason ?? null,
        accessStatus: u.access_status ?? 'active',
        accessDurationText: u.access_duration_text ?? null,
        accessExpiresAt: u.access_expires_at ?? null,
        bannedAt: u.banned_at ?? null,
        createdAt: u.created_at,
        updatedAt: u.updated_at,
      },
      sessions: enrichedSessions,
      watchHistory,
      watchlist,
      ratings,
      personalization: prefRow
        ? {
            status: prefRow.status,
            enabled: Boolean(prefRow.enabled),
            selectedGenres: Array.isArray(prefRow.selected_genres) ? prefRow.selected_genres : [],
            summary: prefRow.ai_summary,
            updatedAt: prefRow.updated_at,
          }
        : null,
    });
  } catch (err) {
    console.error('[AdminGetUserDetailError]', err);
    return fail(c, 500, 'ADMIN_USER_DETAIL_FAILED', 'Gagal memuat detail pengguna.');
  }
});

// PATCH /api/v1/admin/users/:id — Perbarui nama, email, verifikasi, atau reset password (ter-hash bcrypt)
admin.patch('/users/:id', validateJson(adminUpdateUserSchema), async (c) => {
  const userId = c.req.param('id').trim();
  const body = c.req.valid('json');
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    return fail(c, 400, 'INVALID_USER_ID', 'ID pengguna tidak valid.');
  }

  try {
    const existingRows = await sql`
      SELECT id, email, full_name, email_verified, password_hash
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;
    if (existingRows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const current = existingRows[0] as {
      id: string;
      email: string;
      full_name: string;
      email_verified: boolean;
      password_hash: string | null;
    };

    const nextEmail = body.email ? body.email.trim().toLowerCase() : String(current.email);
    if (nextEmail !== String(current.email).toLowerCase()) {
      const conflict = await sql`
        SELECT id FROM users WHERE email = ${nextEmail} AND id <> ${userId}::uuid LIMIT 1
      `;
      if (conflict.length > 0) {
        return fail(c, 409, 'EMAIL_EXISTS', 'Email tersebut sudah digunakan akun lain.');
      }
    }

    const nextPasswordHash = body.newPassword
      ? await hashPassword(body.newPassword)
      : current.password_hash;

    const updated = await sql`
      UPDATE users
      SET
        full_name = ${body.fullName ?? current.full_name},
        email = ${nextEmail},
        email_verified = ${body.emailVerified ?? current.email_verified},
        password_hash = ${nextPasswordHash},
        updated_at = NOW()
      WHERE id = ${userId}::uuid
      RETURNING id, email, full_name, email_verified, is_banned, banned_reason, updated_at
    `;

    if (body.newPassword) {
      await sql`
        UPDATE refresh_tokens
        SET revoked_at = NOW()
        WHERE user_id = ${userId}::uuid AND revoked_at IS NULL
      `;
    }

    return ok(c, { user: updated[0], passwordUpdated: Boolean(body.newPassword) });
  } catch (err) {
    console.error('[AdminUpdateUserError]', err);
    return fail(c, 500, 'ADMIN_UPDATE_USER_FAILED', 'Gagal memperbarui akun pengguna.');
  }
});

// DELETE /api/v1/admin/users/:id/sessions — Keluarkan seluruh sesi login aktif pengguna
admin.delete('/users/:id/sessions', async (c) => {
  const userId = c.req.param('id').trim();
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    return fail(c, 400, 'INVALID_USER_ID', 'ID pengguna tidak valid.');
  }
  try {
    await sql`
      UPDATE refresh_tokens
      SET revoked_at = NOW()
      WHERE user_id = ${userId}::uuid AND revoked_at IS NULL
    `;
    return ok(c, { revoked: true });
  } catch (err) {
    console.error('[AdminRevokeSessionsError]', err);
    return fail(c, 500, 'ADMIN_REVOKE_FAILED', 'Gagal mencabut sesi.');
  }
});

// DELETE /api/v1/admin/users/:id — Hapus akun pengguna permanen
admin.delete('/users/:id', async (c) => {
  const userId = c.req.param('id').trim();
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    return fail(c, 400, 'INVALID_USER_ID', 'ID pengguna tidak valid.');
  }
  try {
    const deleted = await sql`
      DELETE FROM users
      WHERE id = ${userId}::uuid
      RETURNING id
    `;
    if (deleted.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }
    return ok(c, { deleted: true, id: userId });
  } catch (err) {
    console.error('[AdminDeleteUserError]', err);
    return fail(c, 500, 'ADMIN_DELETE_USER_FAILED', 'Gagal menghapus akun pengguna.');
  }
});

// POST /api/v1/admin/users/:id/access — Atur pembatasan akses (Dilarang akses, Ditangguhkan, Banned, kustom) + durasi opsional
// PENTING: TIDAK mencabut refresh_tokens agar saat akses dipulihkan user langsung lanjut tanpa login ulang!
admin.post('/users/:id/access', validateJson(accessUpdateSchema), async (c) => {
  const userId = c.req.param('id').trim();
  const body = c.req.valid('json');
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    return fail(c, 400, 'INVALID_USER_ID', 'ID pengguna tidak valid.');
  }

  try {
    if (!body.restricted) {
      const updated = await sql`
        UPDATE users
        SET
          is_banned = FALSE,
          access_status = 'active',
          banned_reason = NULL,
          access_duration_text = NULL,
          access_expires_at = NULL,
          banned_at = NULL,
          updated_at = NOW()
        WHERE id = ${userId}::uuid
        RETURNING id, email, full_name, is_banned, access_status, banned_reason, access_duration_text, access_expires_at
      `;
      if (updated.length === 0) {
        return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
      }
      return ok(c, { user: updated[0], restored: true });
    }

    const label = body.statusLabel.trim() || 'Dilarang akses';
    const message = body.message.trim() || null;
    const parsedDur = parseDurationToExpiry(body.durationText);

    // Bila admin memilih tanggal & waktu pasti (expiresAt), gunakan itu sebagai prioritas
    let finalExpiresAt: string | null = parsedDur.expiresAt;
    let finalDurationText: string | null = parsedDur.normalizedText;
    if (body.expiresAt && body.expiresAt.trim()) {
      const parsedDate = new Date(body.expiresAt.trim());
      if (Number.isFinite(parsedDate.getTime()) && parsedDate.getTime() > Date.now()) {
        finalExpiresAt = parsedDate.toISOString();
        if (!finalDurationText) {
          finalDurationText = null;
        }
      }
    }

    const updated = await sql`
      UPDATE users
      SET
        is_banned = TRUE,
        access_status = ${label},
        banned_reason = ${message},
        access_duration_text = ${finalDurationText},
        access_expires_at = ${finalExpiresAt}::timestamptz,
        banned_at = NOW(),
        updated_at = NOW()
      WHERE id = ${userId}::uuid
      RETURNING id, email, full_name, is_banned, access_status, banned_reason, access_duration_text, access_expires_at
    `;

    if (updated.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    return ok(c, { user: updated[0], restored: false });
  } catch (err) {
    console.error('[AdminAccessControlError]', err);
    return fail(c, 500, 'ADMIN_ACCESS_FAILED', 'Gagal memperbarui status akses pengguna.');
  }
});

// POST /api/v1/admin/users/:id/ban (kompatibilitas lama — tetap mempertahankan sesi user agar tidak perlu login ulang saat di-unban)
admin.post('/users/:id/ban', validateJson(banUserSchema), async (c) => {
  const userId = c.req.param('id').trim();
  const { reason } = c.req.valid('json');
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    return fail(c, 400, 'INVALID_USER_ID', 'ID pengguna tidak valid.');
  }

  const normalizedReason = reason.trim() ? reason.trim() : null;

  try {
    const updated = await sql`
      UPDATE users
      SET
        is_banned = TRUE,
        access_status = 'Banned',
        banned_reason = ${normalizedReason},
        banned_at = NOW(),
        updated_at = NOW()
      WHERE id = ${userId}::uuid
      RETURNING id, email, full_name, is_banned, banned_reason, banned_at
    `;

    if (updated.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const row = updated[0] as {
      id: string;
      email: string;
      full_name: string;
      is_banned: boolean;
      banned_reason: string | null;
      banned_at: string | null;
    };

    return ok(c, {
      user: {
        id: row.id,
        email: String(row.email),
        fullName: row.full_name,
        isBanned: Boolean(row.is_banned),
        bannedReason: row.banned_reason ?? null,
        bannedAt: row.banned_at ?? null,
      },
    });
  } catch (err) {
    console.error('[AdminBanUserError]', err);
    return fail(c, 500, 'ADMIN_BAN_FAILED', 'Gagal membanned pengguna.');
  }
});

// POST /api/v1/admin/users/:id/unban
admin.post('/users/:id/unban', async (c) => {
  const userId = c.req.param('id').trim();
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    return fail(c, 400, 'INVALID_USER_ID', 'ID pengguna tidak valid.');
  }

  try {
    const updated = await sql`
      UPDATE users
      SET
        is_banned = FALSE,
        access_status = 'active',
        banned_reason = NULL,
        access_duration_text = NULL,
        access_expires_at = NULL,
        banned_at = NULL,
        updated_at = NOW()
      WHERE id = ${userId}::uuid
      RETURNING id, email, full_name, is_banned, banned_reason, banned_at
    `;

    if (updated.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const row = updated[0] as {
      id: string;
      email: string;
      full_name: string;
      is_banned: boolean;
      banned_reason: string | null;
      banned_at: string | null;
    };

    return ok(c, {
      user: {
        id: row.id,
        email: String(row.email),
        fullName: row.full_name,
        isBanned: Boolean(row.is_banned),
        bannedReason: row.banned_reason ?? null,
        bannedAt: row.banned_at ?? null,
      },
    });
  } catch (err) {
    console.error('[AdminUnbanUserError]', err);
    return fail(c, 500, 'ADMIN_UNBAN_FAILED', 'Gagal membuka ban pengguna.');
  }
});

export default admin;
