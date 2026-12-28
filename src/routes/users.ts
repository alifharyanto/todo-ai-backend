import { Hono } from 'hono';
import { z } from 'zod';
import { sql } from '../db.js';
import {
  hashPassword,
  sha256Hex,
  verifyPassword,
} from '../lib/crypto.js';
import {
  createAndSendOtpChallenge,
  verifyAndConsumeOtpChallenge,
} from '../lib/otp.js';
import { fail, ok, validateJson } from '../lib/response.js';
import { requireAuth } from '../middleware/auth.js';
import {
  DEFAULT_AI_PERSONALIZATION,
  normalizeAiPersonalization,
} from '../services/todoContext.js';
import { serializeUser } from './auth.js';
import type { AppEnv } from '../types/hono.js';

function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const updateProfileSchema = z
  .object({
    fullName: z
      .string()
      .trim()
      .min(2, 'Nama lengkap minimal 2 karakter.')
      .max(100, 'Nama lengkap maksimal 100 karakter.')
      .optional(),
    avatarUrl: z
      .string()
      .trim()
      .url('Format URL avatar tidak valid.')
      .max(500)
      .nullable()
      .optional(),
    timezone: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(isValidTimezone, 'Zona waktu tidak valid (contoh: Asia/Jakarta).')
      .optional(),
  })
  .refine(
    (data) =>
      data.fullName !== undefined ||
      data.avatarUrl !== undefined ||
      data.timezone !== undefined,
    { message: 'Minimal satu field profil harus diisi untuk diperbarui.' },
  );

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Password saat ini wajib diisi.').max(72),
  newPassword: z
    .string()
    .min(8, 'Password baru minimal 8 karakter.')
    .max(72, 'Password baru maksimal 72 karakter.'),
  currentRefreshToken: z.string().min(10).max(512).optional(),
});

const deleteAccountSchema = z.object({
  password: z.string().max(72).optional(),
  confirm: z.string().optional(),
});

const personalizationSchema = z.object({
  aiName: z
    .string()
    .trim()
    .min(1, 'Nama AI wajib diisi.')
    .max(40, 'Nama AI maksimal 40 karakter.')
    .optional(),
  languageStyle: z
    .enum(['seimbang', 'formal', 'santai', 'ringkas', 'suportif'])
    .optional(),
  emojiLevel: z.enum(['tidak_ada', 'sedikit', 'banyak']).optional(),
  customPrompt: z
    .string()
    .trim()
    .max(1500, 'Custom prompt maksimal 1500 karakter.')
    .optional(),
  importedMemory: z
    .string()
    .trim()
    .max(4000, 'Memori impor maksimal 4000 karakter.')
    .optional(),
});

const users = new Hono<AppEnv>();

users.use('*', requireAuth);

// GET /api/v1/users/me
users.get('/me', async (c) => {
  const userId = c.get('userId');

  try {
    const rows = await sql`
      SELECT id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, is_banned, banned_reason, banned_at, created_at, updated_at
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    return ok(c, { user: serializeUser(rows[0] as Parameters<typeof serializeUser>[0]) });
  } catch (err) {
    console.error('[GetMeError]', err);
    return fail(c, 500, 'GET_PROFILE_FAILED', 'Gagal mengambil data profil.');
  }
});

// PATCH /api/v1/users/me
users.patch('/me', validateJson(updateProfileSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');

  try {
    const rows = await sql`
      SELECT id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, is_banned, banned_reason, banned_at, created_at, updated_at
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const current = rows[0] as Parameters<typeof serializeUser>[0];
    const nextFullName = body.fullName ?? current.full_name;
    const nextAvatarUrl =
      body.avatarUrl !== undefined ? body.avatarUrl : current.avatar_url;
    const nextTimezone = body.timezone ?? current.timezone;

    const updated = await sql`
      UPDATE users
      SET
        full_name = ${nextFullName},
        avatar_url = ${nextAvatarUrl},
        timezone = ${nextTimezone},
        updated_at = NOW()
      WHERE id = ${userId}::uuid
      RETURNING id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, created_at, updated_at
    `;

    return ok(c, { user: serializeUser(updated[0] as Parameters<typeof serializeUser>[0]) });
  } catch (err) {
    console.error('[UpdateMeError]', err);
    return fail(c, 500, 'UPDATE_PROFILE_FAILED', 'Gagal memperbarui profil.');
  }
});

// POST /api/v1/users/me/change-password
users.post('/me/change-password', validateJson(changePasswordSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');

  try {
    const rows = await sql`
      SELECT id, password_hash
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const user = rows[0] as { id: string; password_hash: string | null };
    if (!user.password_hash) {
      return fail(
        c,
        400,
        'NO_PASSWORD_SET',
        'Akun ini masuk menggunakan Google dan belum memiliki password.',
      );
    }

    const valid = await verifyPassword(body.currentPassword, user.password_hash);
    if (!valid) {
      return fail(c, 401, 'INVALID_PASSWORD', 'Password saat ini tidak sesuai.');
    }

    const nextHash = await hashPassword(body.newPassword);
    await sql`
      UPDATE users
      SET password_hash = ${nextHash}, updated_at = NOW()
      WHERE id = ${userId}::uuid
    `;

    // Cabut sesi lain (pertahankan hanya currentRefreshToken bila dikirim)
    if (body.currentRefreshToken) {
      const currentHash = sha256Hex(body.currentRefreshToken);
      await sql`
        UPDATE refresh_tokens
        SET revoked_at = NOW()
        WHERE user_id = ${userId}::uuid
          AND revoked_at IS NULL
          AND token_hash <> ${currentHash}
      `;
    } else {
      await sql`
        UPDATE refresh_tokens
        SET revoked_at = NOW()
        WHERE user_id = ${userId}::uuid
          AND revoked_at IS NULL
      `;
    }

    return ok(c, { message: 'Password berhasil diubah dan sesi lain telah dikeluarkan.' });
  } catch (err) {
    console.error('[ChangePasswordError]', err);
    return fail(c, 500, 'CHANGE_PASSWORD_FAILED', 'Gagal mengubah password.');
  }
});

const requestEmailOtpSchema = z.object({
  newEmail: z.string().trim().email('Format email baru tidak valid.').max(255),
  currentPassword: z.string().min(1, 'Password saat ini wajib diisi.').max(72),
});

const confirmOtpSchema = z.object({
  challengeId: z.string().uuid('ID tantangan OTP tidak valid.'),
  code: z.string().trim().regex(/^\d{6}$/, 'Kode OTP harus 6 digit angka.'),
});

const requestPasswordOtpSchema = z.object({
  currentPassword: z.string().min(1, 'Password saat ini wajib diisi.').max(72),
  newPassword: z
    .string()
    .min(8, 'Password baru minimal 8 karakter.')
    .max(72, 'Password baru maksimal 72 karakter.'),
});

// POST /api/v1/users/me/email/request-otp
users.post('/me/email/request-otp', validateJson(requestEmailOtpSchema), async (c) => {
  const userId = c.get('userId');
  const { newEmail, currentPassword } = c.req.valid('json');
  const normalizedNewEmail = newEmail.toLowerCase();

  try {
    const rows = await sql`
      SELECT id, email, password_hash, full_name
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;
    if (rows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const user = rows[0] as {
      id: string;
      email: string;
      password_hash: string | null;
      full_name: string;
    };

    if (!user.password_hash) {
      return fail(c, 400, 'NO_PASSWORD_SET', 'Akun Google belum memiliki password.');
    }

    if (String(user.email).toLowerCase() === normalizedNewEmail) {
      return fail(c, 422, 'SAME_EMAIL', 'Email baru tidak boleh sama dengan email saat ini.');
    }

    const valid = await verifyPassword(currentPassword, user.password_hash);
    if (!valid) {
      return fail(c, 401, 'INVALID_PASSWORD', 'Password saat ini tidak sesuai.');
    }

    const existing = await sql`
      SELECT id FROM users WHERE email = ${normalizedNewEmail} LIMIT 1
    `;
    if (existing.length > 0) {
      return fail(c, 409, 'EMAIL_EXISTS', 'Email baru sudah digunakan akun lain.');
    }

    const challenge = await createAndSendOtpChallenge({
      userId,
      targetEmail: normalizedNewEmail,
      fullName: user.full_name,
      purpose: 'change_email',
      payload: { newEmail: normalizedNewEmail },
    });

    if (!challenge.delivered) {
      return fail(c, 502, 'OTP_DELIVERY_FAILED', 'Gagal mengirim kode OTP ke email baru.');
    }

    return ok(c, {
      challengeId: challenge.challengeId,
      emailMasked: challenge.emailMasked,
      expiresIn: challenge.expiresIn,
      deliveryChannel: challenge.deliveryChannel,
    });
  } catch (err) {
    console.error('[RequestEmailOtpError]', err);
    return fail(c, 500, 'OTP_REQUEST_FAILED', 'Gagal meminta kode OTP ganti email.');
  }
});

// POST /api/v1/users/me/email/confirm-otp
users.post('/me/email/confirm-otp', validateJson(confirmOtpSchema), async (c) => {
  const userId = c.get('userId');
  const { challengeId, code } = c.req.valid('json');

  try {
    const verified = await verifyAndConsumeOtpChallenge({
      challengeId,
      code,
      purpose: 'change_email',
      expectedUserId: userId,
    });

    if (!verified.ok) {
      return fail(c, verified.status, verified.code, verified.message);
    }

    const newEmail = String(verified.record.payload_json.newEmail ?? verified.record.email)
      .trim()
      .toLowerCase();

    const conflict = await sql`
      SELECT id FROM users WHERE email = ${newEmail} AND id <> ${userId}::uuid LIMIT 1
    `;
    if (conflict.length > 0) {
      return fail(c, 409, 'EMAIL_EXISTS', 'Email baru sudah digunakan akun lain.');
    }

    const updated = await sql`
      UPDATE users
      SET email = ${newEmail}, email_verified = TRUE, updated_at = NOW()
      WHERE id = ${userId}::uuid
      RETURNING id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, created_at, updated_at
    `;

    return ok(c, {
      user: serializeUser(updated[0] as Parameters<typeof serializeUser>[0]),
      message: 'Email akun berhasil diperbarui.',
    });
  } catch (err) {
    console.error('[ConfirmEmailOtpError]', err);
    return fail(c, 500, 'OTP_CONFIRM_FAILED', 'Gagal memperbarui email.');
  }
});

// POST /api/v1/users/me/password/request-otp
users.post('/me/password/request-otp', validateJson(requestPasswordOtpSchema), async (c) => {
  const userId = c.get('userId');
  const { currentPassword, newPassword } = c.req.valid('json');

  try {
    const rows = await sql`
      SELECT id, email, password_hash, full_name
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;
    if (rows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const user = rows[0] as {
      id: string;
      email: string;
      password_hash: string | null;
      full_name: string;
    };

    if (!user.password_hash) {
      return fail(c, 400, 'NO_PASSWORD_SET', 'Akun Google belum memiliki password.');
    }

    const valid = await verifyPassword(currentPassword, user.password_hash);
    if (!valid) {
      return fail(c, 401, 'INVALID_PASSWORD', 'Password saat ini tidak sesuai.');
    }

    const nextHash = await hashPassword(newPassword);
    const challenge = await createAndSendOtpChallenge({
      userId,
      targetEmail: String(user.email),
      fullName: user.full_name,
      purpose: 'change_password',
      payload: { newPasswordHash: nextHash },
    });

    if (!challenge.delivered) {
      return fail(c, 502, 'OTP_DELIVERY_FAILED', 'Gagal mengirim kode OTP ke email kamu.');
    }

    return ok(c, {
      challengeId: challenge.challengeId,
      emailMasked: challenge.emailMasked,
      expiresIn: challenge.expiresIn,
      deliveryChannel: challenge.deliveryChannel,
    });
  } catch (err) {
    console.error('[RequestPasswordOtpError]', err);
    return fail(c, 500, 'OTP_REQUEST_FAILED', 'Gagal meminta kode OTP ganti password.');
  }
});

const forgotPasswordOtpSchema = z.object({
  newPassword: z
    .string()
    .min(8, 'Password baru minimal 8 karakter.')
    .max(72, 'Password baru maksimal 72 karakter.'),
});

// POST /api/v1/users/me/password/forgot-otp (kirim OTP reset password tanpa perlu ingat password lama)
users.post('/me/password/forgot-otp', validateJson(forgotPasswordOtpSchema), async (c) => {
  const userId = c.get('userId');
  const { newPassword } = c.req.valid('json');

  try {
    const rows = await sql`
      SELECT id, email, full_name
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;
    if (rows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const user = rows[0] as { id: string; email: string; full_name: string };
    const nextHash = await hashPassword(newPassword);
    const challenge = await createAndSendOtpChallenge({
      userId,
      targetEmail: String(user.email),
      fullName: user.full_name,
      purpose: 'change_password',
      payload: { newPasswordHash: nextHash },
    });

    if (!challenge.delivered) {
      return fail(c, 502, 'OTP_DELIVERY_FAILED', 'Gagal mengirim kode OTP ke email kamu.');
    }

    return ok(c, {
      challengeId: challenge.challengeId,
      emailMasked: challenge.emailMasked,
      expiresIn: challenge.expiresIn,
      deliveryChannel: challenge.deliveryChannel,
    });
  } catch (err) {
    console.error('[ForgotPasswordOtpError]', err);
    return fail(c, 500, 'OTP_REQUEST_FAILED', 'Gagal mengirim kode OTP.');
  }
});

// POST /api/v1/users/me/password/confirm-otp
users.post('/me/password/confirm-otp', validateJson(confirmOtpSchema), async (c) => {
  const userId = c.get('userId');
  const { challengeId, code } = c.req.valid('json');

  try {
    const verified = await verifyAndConsumeOtpChallenge({
      challengeId,
      code,
      purpose: 'change_password',
      expectedUserId: userId,
    });

    if (!verified.ok) {
      return fail(c, verified.status, verified.code, verified.message);
    }

    const newPasswordHash = verified.record.payload_json.newPasswordHash;
    if (typeof newPasswordHash !== 'string' || !newPasswordHash) {
      return fail(c, 400, 'OTP_INVALID_PAYLOAD', 'Data password baru tidak valid. Ulangi proses.');
    }

    await sql`
      UPDATE users
      SET password_hash = ${newPasswordHash}, updated_at = NOW()
      WHERE id = ${userId}::uuid
    `;

    return ok(c, {
      message: 'Password berhasil diperbarui.',
    });
  } catch (err) {
    console.error('[ConfirmPasswordOtpError]', err);
    return fail(c, 500, 'OTP_CONFIRM_FAILED', 'Gagal memperbarui password.');
  }
});

// GET /api/v1/users/me/sessions (daftar sesi login aktif dari tabel refresh_tokens)
users.get('/me/sessions', async (c) => {
  const userId = c.get('userId');

  try {
    const rows = await sql`
      SELECT id, user_agent, ip, created_at, expires_at
      FROM refresh_tokens
      WHERE user_id = ${userId}::uuid
        AND revoked_at IS NULL
        AND expires_at > NOW()
      ORDER BY created_at DESC
      LIMIT 20
    `;

    const sessions = rows.map((row) => ({
      id: String(row.id),
      userAgent: row.user_agent ? String(row.user_agent) : 'Perangkat tidak dikenal',
      ip: row.ip ? String(row.ip) : '—',
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
    }));

    return ok(c, { sessions });
  } catch (err) {
    console.error('[GetSessionsError]', err);
    return fail(c, 500, 'GET_SESSIONS_FAILED', 'Gagal mengambil daftar sesi login.');
  }
});

// DELETE /api/v1/users/me/sessions/:id (keluarkan 1 sesi login tertentu)
users.delete('/me/sessions/:id', async (c) => {
  const userId = c.get('userId');
  const sessionId = c.req.param('id');

  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) {
    return fail(c, 422, 'VALIDATION_ERROR', 'ID sesi tidak valid.');
  }

  try {
    await sql`
      UPDATE refresh_tokens
      SET revoked_at = NOW()
      WHERE id = ${sessionId}::uuid
        AND user_id = ${userId}::uuid
        AND revoked_at IS NULL
    `;
    return ok(c, { message: 'Sesi berhasil dikeluarkan.' });
  } catch (err) {
    console.error('[RevokeSessionError]', err);
    return fail(c, 500, 'REVOKE_SESSION_FAILED', 'Gagal mengeluarkan sesi.');
  }
});

// GET /api/v1/users/me/personalization
users.get('/me/personalization', async (c) => {
  const userId = c.get('userId');

  try {
    const rows = await sql`
      SELECT ai_preferences
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    return ok(c, normalizeAiPersonalization(rows[0].ai_preferences));
  } catch (err) {
    console.error('[GetPersonalizationError]', err);
    return fail(
      c,
      500,
      'GET_PERSONALIZATION_FAILED',
      'Gagal mengambil pengaturan personalisasi AI.',
    );
  }
});

// PATCH /api/v1/users/me/personalization
users.patch(
  '/me/personalization',
  validateJson(personalizationSchema),
  async (c) => {
    const userId = c.get('userId');
    const body = c.req.valid('json');

    try {
      const rows = await sql`
        SELECT ai_preferences
        FROM users
        WHERE id = ${userId}::uuid
        LIMIT 1
      `;

      if (rows.length === 0) {
        return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
      }

      const current = normalizeAiPersonalization(rows[0].ai_preferences);
      const next = normalizeAiPersonalization({
        aiName: body.aiName ?? current.aiName ?? DEFAULT_AI_PERSONALIZATION.aiName,
        languageStyle: body.languageStyle ?? current.languageStyle,
        emojiLevel: body.emojiLevel ?? current.emojiLevel,
        customPrompt: body.customPrompt ?? current.customPrompt,
        importedMemory: body.importedMemory ?? current.importedMemory,
      });

      await sql`
        UPDATE users
        SET ai_preferences = ${JSON.stringify(next)}::jsonb, updated_at = NOW()
        WHERE id = ${userId}::uuid
      `;

      return ok(c, next);
    } catch (err) {
      console.error('[UpdatePersonalizationError]', err);
      return fail(
        c,
        500,
        'UPDATE_PERSONALIZATION_FAILED',
        'Gagal menyimpan pengaturan personalisasi AI.',
      );
    }
  },
);

// DELETE /api/v1/users/me
users.delete('/me', validateJson(deleteAccountSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');

  try {
    const rows = await sql`
      SELECT id, password_hash
      FROM users
      WHERE id = ${userId}::uuid
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.');
    }

    const user = rows[0] as { id: string; password_hash: string | null };

    if (user.password_hash) {
      if (!body.password) {
        return fail(
          c,
          422,
          'PASSWORD_REQUIRED',
          'Masukkan password untuk mengonfirmasi penghapusan akun.',
        );
      }
      const valid = await verifyPassword(body.password, user.password_hash);
      if (!valid) {
        return fail(c, 401, 'INVALID_PASSWORD', 'Password tidak sesuai.');
      }
    } else if (body.confirm !== 'HAPUS') {
      return fail(
        c,
        422,
        'CONFIRMATION_REQUIRED',
        'Kirim { "confirm": "HAPUS" } untuk menghapus akun Google.',
      );
    }

    await sql`
      DELETE FROM users
      WHERE id = ${userId}::uuid
    `;

    return ok(c, { message: 'Akun dan seluruh datanya berhasil dihapus.' });
  } catch (err) {
    console.error('[DeleteAccountError]', err);
    return fail(c, 500, 'DELETE_ACCOUNT_FAILED', 'Gagal menghapus akun.');
  }
});

export default users;
