import type { MiddlewareHandler } from 'hono';
import { sql } from '../db.js';
import { verifyAccessToken, verifyAdminToken } from '../lib/crypto.js';
import { fail } from '../lib/response.js';
import type { AppEnv } from '../types/hono.js';

/**
 * Middleware autentikasi Bearer JWT user.
 * Memverifikasi token sekaligus memeriksa apakah akun sedang dibanned.
 */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const authHeader = c.req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return fail(
      c,
      401,
      'UNAUTHORIZED',
      'Autentikasi diperlukan. Silakan masuk terlebih dahulu.',
    );
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return fail(c, 401, 'UNAUTHORIZED', 'Token akses tidak valid.');
  }

  let userId: string;
  try {
    userId = await verifyAccessToken(token);
  } catch {
    return fail(
      c,
      401,
      'UNAUTHORIZED',
      'Sesi telah berakhir atau token tidak valid.',
    );
  }

  try {
    const rows = await sql`
      SELECT is_banned, banned_reason, access_status, access_duration_text, access_expires_at
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;
    if (rows.length > 0) {
      const row = rows[0] as {
        is_banned: boolean;
        banned_reason: string | null;
        access_status?: string | null;
        access_duration_text?: string | null;
        access_expires_at?: string | null;
      };
      if (row.is_banned) {
        // Jika durasi pembatasan sudah berakhir -> otomatis pulihkan tanpa perlu login ulang
        if (row.access_expires_at && new Date(row.access_expires_at).getTime() <= Date.now()) {
          await sql`
            UPDATE users
            SET is_banned = FALSE, access_status = 'active', banned_reason = NULL,
                access_duration_text = NULL, access_expires_at = NULL, banned_at = NULL, updated_at = NOW()
            WHERE id = ${userId}::uuid
          `.catch(() => {});
        } else {
          const reason = (row.banned_reason ?? '').trim();
          const statusLabel =
            row.access_status && row.access_status !== 'active'
              ? row.access_status.trim()
              : 'Dilarang akses';
          return fail(
            c,
            403,
            'ACCOUNT_BANNED',
            reason || `Akses akun saat ini berstatus: ${statusLabel}.`,
            {
              ...(reason ? { reason: [reason] } : {}),
              status: [statusLabel],
              ...(row.access_duration_text ? { duration: [row.access_duration_text] } : {}),
              ...(row.access_expires_at ? { expiresAt: [row.access_expires_at] } : {}),
            },
          );
        }
      }
    }
  } catch (err) {
    console.error('[RequireAuthBanCheckError]', err);
  }

  c.set('userId', userId);
  await next();
  return undefined;
};

/**
 * Middleware autentikasi khusus Admin Panel (terpisah dari user biasa).
 */
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const authHeader = c.req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return fail(c, 401, 'ADMIN_UNAUTHORIZED', 'Login admin diperlukan.');
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return fail(c, 401, 'ADMIN_UNAUTHORIZED', 'Token admin tidak valid.');
  }

  try {
    const adminEmail = await verifyAdminToken(token);
    c.set('adminEmail', adminEmail);
    await next();
    return undefined;
  } catch {
    return fail(c, 401, 'ADMIN_UNAUTHORIZED', 'Sesi admin berakhir atau tidak valid.');
  }
};
