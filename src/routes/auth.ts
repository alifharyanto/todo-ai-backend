import crypto from 'node:crypto';
import { Hono } from 'hono';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { getEnv, getGoogleClientIds } from '../config/env.js';
import { sql } from '../db.js';
import {
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  signAccessToken,
  verifyPassword,
} from '../lib/crypto.js';
import { sendPasswordResetEmail } from '../lib/mailer.js';
import {
  createAndSendOtpChallenge,
  verifyAndConsumeOtpChallenge,
} from '../lib/otp.js';
import { enforceRateLimit, getClientIp } from '../lib/rateLimit.js';
import { AppError, fail, ok, validateJson } from '../lib/response.js';
import { requireAuth } from '../middleware/auth.js';
import type { AppEnv } from '../types/hono.js';

const GOOGLE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/oauth2/v3/certs'),
);

const passwordSchema = z
  .string()
  .min(8, 'Password minimal 8 karakter.')
  .max(72, 'Password maksimal 72 karakter.');

const registerSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(2, 'Nama lengkap minimal 2 karakter.')
    .max(100, 'Nama lengkap maksimal 100 karakter.'),
  email: z.string().trim().email('Format email tidak valid.').max(255),
  password: passwordSchema,
});

const loginSchema = z.object({
  email: z.string().trim().email('Format email tidak valid.').max(255),
  password: z.string().min(1, 'Password wajib diisi.').max(72),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(10, 'Refresh token tidak valid.').max(512),
});

const googleAuthSchema = z.object({
  idToken: z.string().min(20, 'Google ID token tidak valid.').max(4096),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().email('Format email tidak valid.').max(255),
});

const resetPasswordSchema = z.object({
  token: z.string().min(10, 'Token reset password tidak valid.').max(512),
  newPassword: passwordSchema,
});

interface DbUserRow {
  id: string;
  email: string;
  password_hash: string | null;
  full_name: string;
  avatar_url: string | null;
  google_id: string | null;
  email_verified: boolean;
  timezone: string;
  is_banned?: boolean;
  banned_reason?: string | null;
  banned_at?: string | null;
  created_at: string;
  updated_at: string;
}

export function serializeUser(row: DbUserRow) {
  return {
    id: row.id,
    email: String(row.email),
    fullName: row.full_name,
    avatarUrl: row.avatar_url,
    hasPassword: Boolean(row.password_hash),
    hasGoogleLinked: Boolean(row.google_id),
    emailVerified: row.email_verified,
    timezone: row.timezone,
    isBanned: Boolean(row.is_banned),
    bannedReason: row.banned_reason ?? null,
    bannedAt: row.banned_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildBanError(reasonRaw: string | null | undefined) {
  const reason = (reasonRaw ?? '').trim();
  return {
    message: reason
      ? `Akun Anda telah dibanned. Alasan: ${reason}`
      : 'Akun Anda telah dibanned oleh administrator.',
    details: reason ? { reason: [reason] } : undefined,
  };
}

async function issueSessionTokens(
  userId: string,
  userAgent: string | null,
  ip: string,
  existingFamilyId?: string,
) {
  const env = getEnv();
  const rawRefresh = generateOpaqueToken(32);
  const tokenHash = sha256Hex(rawRefresh);
  const familyId = existingFamilyId ?? crypto.randomUUID();
  const expiresAt = new Date(
    Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  const inserted = await sql`
    INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at, user_agent, ip)
    VALUES (
      ${userId}::uuid,
      ${familyId}::uuid,
      ${tokenHash},
      ${expiresAt}::timestamptz,
      ${userAgent},
      ${ip}
    )
    RETURNING id
  `;

  const access = await signAccessToken(userId);
  return {
    refreshTokenId: String(inserted[0].id),
    accessToken: access.token,
    refreshToken: rawRefresh,
    expiresIn: access.expiresIn,
  };
}

const auth = new Hono<AppEnv>();

// POST /api/v1/auth/register
auth.post('/register', validateJson(registerSchema), async (c) => {
  const body = c.req.valid('json');
  const normalizedEmail = body.email.toLowerCase();
  const ip = getClientIp(c);

  try {
    await enforceRateLimit({
      keyPrefix: 'auth:register',
      identifier: `${ip}:${normalizedEmail}`,
    });

    const existing = await sql`
      SELECT id FROM users WHERE email = ${normalizedEmail} LIMIT 1
    `;
    if (existing.length > 0) {
      return fail(c, 409, 'EMAIL_EXISTS', 'Email sudah terdaftar.');
    }

    const passwordHash = await hashPassword(body.password);
    const createdRows = await sql`
      INSERT INTO users (email, password_hash, full_name, email_verified)
      VALUES (${normalizedEmail}, ${passwordHash}, ${body.fullName}, FALSE)
      RETURNING id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, created_at, updated_at
    `;

    const userRow = createdRows[0] as DbUserRow;
    // Tandai akun baru untuk masuk ke onboarding personalisasi AI FX Movie
    await sql`
      INSERT INTO user_movie_personalization (user_id, status)
      VALUES (${userRow.id}::uuid, 'pending')
      ON CONFLICT (user_id) DO NOTHING
    `.catch(() => {});

    const tokens = await issueSessionTokens(
      userRow.id,
      c.req.header('user-agent') ?? null,
      ip,
    );

    return ok(
      c,
      {
        user: serializeUser(userRow),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresIn: tokens.expiresIn,
      },
      201,
    );
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthRegisterError]', err);
    return fail(c, 500, 'REGISTER_FAILED', 'Gagal mendaftarkan akun.');
  }
});

// POST /api/v1/auth/login
auth.post('/login', validateJson(loginSchema), async (c) => {
  const body = c.req.valid('json');
  const normalizedEmail = body.email.toLowerCase();
  const ip = getClientIp(c);

  try {
    await enforceRateLimit({
      keyPrefix: 'auth:login',
      identifier: `${ip}:${normalizedEmail}`,
    });

    const rows = await sql`
      SELECT id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, is_banned, banned_reason, banned_at, created_at, updated_at
      FROM users
      WHERE email = ${normalizedEmail}
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 401, 'INVALID_CREDENTIALS', 'Email atau password salah.');
    }

    const userRow = rows[0] as DbUserRow;
    if (!userRow.password_hash) {
      return fail(c, 401, 'INVALID_CREDENTIALS', 'Email atau password salah.');
    }

    const validPassword = await verifyPassword(body.password, userRow.password_hash);
    if (!validPassword) {
      return fail(c, 401, 'INVALID_CREDENTIALS', 'Email atau password salah.');
    }

    if (userRow.is_banned) {
      const ban = buildBanError(userRow.banned_reason);
      return fail(c, 403, 'ACCOUNT_BANNED', ban.message, ban.details);
    }

    const tokens = await issueSessionTokens(
      userRow.id,
      c.req.header('user-agent') ?? null,
      ip,
    );

    return ok(c, {
      user: serializeUser(userRow),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthLoginError]', err);
    return fail(c, 500, 'LOGIN_FAILED', 'Gagal memproses login.');
  }
});

const otpVerifySchema = z.object({
  challengeId: z.string().uuid('ID tantangan OTP tidak valid.'),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Kode OTP harus 6 digit angka.'),
});

// POST /api/v1/auth/otp/register/request (validasi pendaftaran & kirim kode OTP ke email)
auth.post('/otp/register/request', validateJson(registerSchema), async (c) => {
  const body = c.req.valid('json');
  const normalizedEmail = body.email.toLowerCase();
  const ip = getClientIp(c);

  try {
    await enforceRateLimit({
      keyPrefix: 'auth:otp-register',
      identifier: `${ip}:${normalizedEmail}`,
    });

    const existingRows = await sql`
      SELECT id, email_verified, google_id
      FROM users
      WHERE email = ${normalizedEmail}
      LIMIT 1
    `;

    const passwordHash = await hashPassword(body.password);
    let userId: string;

    if (existingRows.length > 0) {
      const existing = existingRows[0] as {
        id: string;
        email_verified: boolean;
        google_id: string | null;
      };
      if (existing.email_verified || existing.google_id) {
        return fail(c, 409, 'EMAIL_EXISTS', 'Email sudah terdaftar. Silakan masuk.');
      }
      // Akun sebelumnya belum terverifikasi -> perbarui nama/password lalu kirim OTP baru
      await sql`
        UPDATE users
        SET full_name = ${body.fullName}, password_hash = ${passwordHash}, updated_at = NOW()
        WHERE id = ${existing.id}::uuid
      `;
      userId = existing.id;
    } else {
      const createdRows = await sql`
        INSERT INTO users (email, password_hash, full_name, email_verified)
        VALUES (${normalizedEmail}, ${passwordHash}, ${body.fullName}, FALSE)
        RETURNING id
      `;
      userId = String(createdRows[0].id);
    }

    await sql`
      INSERT INTO user_movie_personalization (user_id, status)
      VALUES (${userId}::uuid, 'pending')
      ON CONFLICT (user_id) DO NOTHING
    `.catch(() => {});

    const challenge = await createAndSendOtpChallenge({
      userId,
      targetEmail: normalizedEmail,
      fullName: body.fullName,
      purpose: 'register',
    });

    if (!challenge.delivered) {
      return fail(
        c,
        502,
        'OTP_DELIVERY_FAILED',
        'Gagal mengirim kode OTP ke email. Pastikan alamat email benar dan coba lagi.',
      );
    }

    return ok(c, {
      requiresOtp: true,
      challengeId: challenge.challengeId,
      emailMasked: challenge.emailMasked,
      expiresIn: challenge.expiresIn,
      deliveryChannel: challenge.deliveryChannel,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthOtpRegisterRequestError]', err);
    return fail(c, 500, 'OTP_REQUEST_FAILED', 'Gagal mengirim kode OTP pendaftaran.');
  }
});

// POST /api/v1/auth/otp/register/verify (verifikasi kode OTP pendaftaran & aktifkan akun + sesi login)
auth.post('/otp/register/verify', validateJson(otpVerifySchema), async (c) => {
  const { challengeId, code } = c.req.valid('json');
  const ip = getClientIp(c);

  try {
    await enforceRateLimit({
      keyPrefix: 'auth:otp-register-verify',
      identifier: `${ip}:${challengeId}`,
    });

    const verified = await verifyAndConsumeOtpChallenge({
      challengeId,
      code,
      purpose: 'register',
    });

    if (!verified.ok) {
      return fail(c, verified.status, verified.code, verified.message);
    }

    const updatedRows = await sql`
      UPDATE users
      SET email_verified = TRUE, updated_at = NOW()
      WHERE id = ${verified.record.user_id}::uuid
      RETURNING id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, is_banned, banned_reason, banned_at, created_at, updated_at
    `;

    if (updatedRows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Akun tidak ditemukan.');
    }

    const userRow = updatedRows[0] as DbUserRow;
    await sql`
      INSERT INTO user_movie_personalization (user_id, status)
      VALUES (${userRow.id}::uuid, 'pending')
      ON CONFLICT (user_id) DO NOTHING
    `.catch(() => {});

    const tokens = await issueSessionTokens(
      userRow.id,
      c.req.header('user-agent') ?? null,
      ip,
    );

    return ok(
      c,
      {
        user: serializeUser(userRow),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresIn: tokens.expiresIn,
      },
      201,
    );
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthOtpRegisterVerifyError]', err);
    return fail(c, 500, 'OTP_VERIFY_FAILED', 'Gagal memverifikasi kode OTP pendaftaran.');
  }
});

// POST /api/v1/auth/otp/login/request (verifikasi email+password lalu kirim kode OTP)
auth.post('/otp/login/request', validateJson(loginSchema), async (c) => {
  const body = c.req.valid('json');
  const normalizedEmail = body.email.toLowerCase();
  const ip = getClientIp(c);

  try {
    await enforceRateLimit({
      keyPrefix: 'auth:otp-login',
      identifier: `${ip}:${normalizedEmail}`,
    });

    const rows = await sql`
      SELECT id, email, password_hash, full_name, is_banned, banned_reason
      FROM users
      WHERE email = ${normalizedEmail}
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 401, 'INVALID_CREDENTIALS', 'Email atau password salah.');
    }

    const userRow = rows[0] as {
      id: string;
      email: string;
      password_hash: string | null;
      full_name: string;
      is_banned: boolean;
      banned_reason: string | null;
    };

    if (!userRow.password_hash) {
      return fail(c, 401, 'INVALID_CREDENTIALS', 'Email atau password salah.');
    }

    const validPassword = await verifyPassword(body.password, userRow.password_hash);
    if (!validPassword) {
      return fail(c, 401, 'INVALID_CREDENTIALS', 'Email atau password salah.');
    }

    if (userRow.is_banned) {
      const ban = buildBanError(userRow.banned_reason);
      return fail(c, 403, 'ACCOUNT_BANNED', ban.message, ban.details);
    }

    const challenge = await createAndSendOtpChallenge({
      userId: userRow.id,
      targetEmail: String(userRow.email),
      fullName: userRow.full_name,
      purpose: 'login',
    });

    if (!challenge.delivered) {
      return fail(
        c,
        502,
        'OTP_DELIVERY_FAILED',
        'Gagal mengirim kode OTP ke email. Coba beberapa saat lagi.',
      );
    }

    return ok(c, {
      requiresOtp: true,
      challengeId: challenge.challengeId,
      emailMasked: challenge.emailMasked,
      expiresIn: challenge.expiresIn,
      deliveryChannel: challenge.deliveryChannel,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthOtpLoginRequestError]', err);
    return fail(c, 500, 'OTP_REQUEST_FAILED', 'Gagal mengirim kode OTP login.');
  }
});

// POST /api/v1/auth/otp/login/verify (tukar challengeId + OTP 6 digit menjadi JWT session)
auth.post('/otp/login/verify', validateJson(otpVerifySchema), async (c) => {
  const { challengeId, code } = c.req.valid('json');
  const ip = getClientIp(c);

  try {
    await enforceRateLimit({
      keyPrefix: 'auth:otp-verify',
      identifier: `${ip}:${challengeId}`,
    });

    const verified = await verifyAndConsumeOtpChallenge({
      challengeId,
      code,
      purpose: 'login',
    });

    if (!verified.ok) {
      return fail(c, verified.status, verified.code, verified.message);
    }

    const rows = await sql`
      SELECT id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, is_banned, banned_reason, banned_at, created_at, updated_at
      FROM users
      WHERE id = ${verified.record.user_id}::uuid
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 404, 'USER_NOT_FOUND', 'Akun tidak ditemukan.');
    }

    const userRow = rows[0] as DbUserRow;
    if (userRow.is_banned) {
      const ban = buildBanError(userRow.banned_reason);
      return fail(c, 403, 'ACCOUNT_BANNED', ban.message, ban.details);
    }
    const tokens = await issueSessionTokens(
      userRow.id,
      c.req.header('user-agent') ?? null,
      ip,
    );

    return ok(c, {
      user: serializeUser(userRow),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthOtpLoginVerifyError]', err);
    return fail(c, 500, 'OTP_VERIFY_FAILED', 'Gagal memverifikasi kode OTP.');
  }
});

// POST /api/v1/auth/refresh (rotasi refresh token + deteksi pencurian family_id)
auth.post('/refresh', validateJson(refreshSchema), async (c) => {
  const { refreshToken } = c.req.valid('json');
  const tokenHash = sha256Hex(refreshToken);
  const ip = getClientIp(c);

  try {
    const rows = await sql`
      SELECT id, user_id, family_id, expires_at, revoked_at, replaced_by
      FROM refresh_tokens
      WHERE token_hash = ${tokenHash}
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 401, 'INVALID_REFRESH_TOKEN', 'Refresh token tidak valid.');
    }

    const tokenRow = rows[0] as {
      id: string;
      user_id: string;
      family_id: string;
      expires_at: string;
      revoked_at: string | null;
      replaced_by: string | null;
    };

    // Jika token sudah pernah dicabut atau diganti, curigai reuse/pencurian dan cabut seluruh family_id
    if (tokenRow.revoked_at !== null || tokenRow.replaced_by !== null) {
      await sql`
        UPDATE refresh_tokens
        SET revoked_at = NOW()
        WHERE family_id = ${tokenRow.family_id}::uuid
          AND revoked_at IS NULL
      `;
      return fail(
        c,
        401,
        'REFRESH_TOKEN_REUSED',
        'Sesi tidak valid. Silakan masuk kembali.',
      );
    }

    if (new Date(tokenRow.expires_at).getTime() <= Date.now()) {
      await sql`
        UPDATE refresh_tokens
        SET revoked_at = NOW()
        WHERE id = ${tokenRow.id}::uuid
      `;
      return fail(
        c,
        401,
        'REFRESH_TOKEN_EXPIRED',
        'Refresh token telah kedaluwarsa. Silakan masuk kembali.',
      );
    }

    const banRows = await sql`
      SELECT is_banned, banned_reason
      FROM users
      WHERE id = ${tokenRow.user_id}::uuid
      LIMIT 1
    `;
    if (banRows.length > 0 && (banRows[0] as { is_banned: boolean }).is_banned) {
      const ban = buildBanError((banRows[0] as { banned_reason: string | null }).banned_reason);
      return fail(c, 403, 'ACCOUNT_BANNED', ban.message, ban.details);
    }

    const nextTokens = await issueSessionTokens(
      tokenRow.user_id,
      c.req.header('user-agent') ?? null,
      ip,
      tokenRow.family_id,
    );

    await sql`
      UPDATE refresh_tokens
      SET revoked_at = NOW(), replaced_by = ${nextTokens.refreshTokenId}::uuid
      WHERE id = ${tokenRow.id}::uuid
    `;

    return ok(c, {
      accessToken: nextTokens.accessToken,
      refreshToken: nextTokens.refreshToken,
      expiresIn: nextTokens.expiresIn,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthRefreshError]', err);
    return fail(c, 500, 'REFRESH_FAILED', 'Gagal memperbarui token.');
  }
});

// POST /api/v1/auth/logout
auth.post('/logout', validateJson(refreshSchema), async (c) => {
  const { refreshToken } = c.req.valid('json');
  const tokenHash = sha256Hex(refreshToken);

  try {
    await sql`
      UPDATE refresh_tokens
      SET revoked_at = NOW()
      WHERE token_hash = ${tokenHash}
        AND revoked_at IS NULL
    `;
    return ok(c, { message: 'Berhasil keluar dari sesi ini.' });
  } catch (err) {
    console.error('[AuthLogoutError]', err);
    return fail(c, 500, 'LOGOUT_FAILED', 'Gagal keluar dari sesi.');
  }
});

// POST /api/v1/auth/logout-all
auth.post('/logout-all', requireAuth, async (c) => {
  const userId = c.get('userId');

  try {
    await sql`
      UPDATE refresh_tokens
      SET revoked_at = NOW()
      WHERE user_id = ${userId}::uuid
        AND revoked_at IS NULL
    `;
    return ok(c, { message: 'Semua sesi berhasil dikeluarkan.' });
  } catch (err) {
    console.error('[AuthLogoutAllError]', err);
    return fail(c, 500, 'LOGOUT_ALL_FAILED', 'Gagal mengeluarkan semua sesi.');
  }
});

// POST /api/v1/auth/google
auth.post('/google', validateJson(googleAuthSchema), async (c) => {
  const { idToken } = c.req.valid('json');
  const clientIds = getGoogleClientIds();
  const ip = getClientIp(c);

  if (clientIds.length === 0) {
    return fail(
      c,
      503,
      'GOOGLE_AUTH_NOT_CONFIGURED',
      'Autentikasi Google belum dikonfigurasi di server.',
    );
  }

  try {
    const { payload } = await jwtVerify(idToken, GOOGLE_JWKS, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: clientIds,
    });

    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
    const googleId = typeof payload.sub === 'string' ? payload.sub : '';
    const emailVerified = payload.email_verified === true;
    const nameFromGoogle =
      typeof payload.name === 'string' && payload.name.trim()
        ? payload.name.trim()
        : email.split('@')[0] || 'Pengguna';
    const picture = typeof payload.picture === 'string' ? payload.picture : null;

    if (!googleId || !email || !emailVerified) {
      return fail(
        c,
        401,
        'GOOGLE_EMAIL_UNVERIFIED',
        'Akun Google tidak memiliki email terverifikasi.',
      );
    }

    const existingRows = await sql`
      SELECT id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, created_at, updated_at
      FROM users
      WHERE google_id = ${googleId} OR email = ${email}
      LIMIT 1
    `;

    let userRow: DbUserRow;

    if (existingRows.length > 0) {
      const found = existingRows[0] as DbUserRow;
      const updated = await sql`
        UPDATE users
        SET
          google_id = COALESCE(google_id, ${googleId}),
          email_verified = TRUE,
          avatar_url = COALESCE(avatar_url, ${picture}),
          updated_at = NOW()
        WHERE id = ${found.id}::uuid
        RETURNING id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, created_at, updated_at
      `;
      userRow = updated[0] as DbUserRow;
    } else {
      const inserted = await sql`
        INSERT INTO users (email, password_hash, full_name, avatar_url, google_id, email_verified)
        VALUES (${email}, NULL, ${nameFromGoogle}, ${picture}, ${googleId}, TRUE)
        RETURNING id, email, password_hash, full_name, avatar_url, google_id, email_verified, timezone, created_at, updated_at
      `;
      userRow = inserted[0] as DbUserRow;
    }

    const tokens = await issueSessionTokens(
      userRow.id,
      c.req.header('user-agent') ?? null,
      ip,
    );

    return ok(c, {
      user: serializeUser(userRow),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthGoogleError]', err);
    return fail(c, 401, 'GOOGLE_TOKEN_INVALID', 'Token Google tidak valid.');
  }
});

// POST /api/v1/auth/forgot-password (selalu balas 200 agar tidak membocorkan apakah email terdaftar)
auth.post('/forgot-password', validateJson(forgotPasswordSchema), async (c) => {
  const { email } = c.req.valid('json');
  const normalizedEmail = email.toLowerCase();
  const ip = getClientIp(c);
  const env = getEnv();

  try {
    await enforceRateLimit({
      keyPrefix: 'auth:forgot',
      identifier: `${ip}:${normalizedEmail}`,
    });

    const userRows = await sql`
      SELECT id, email, full_name
      FROM users
      WHERE email = ${normalizedEmail}
      LIMIT 1
    `;

    if (userRows.length > 0) {
      const user = userRows[0] as { id: string; email: string; full_name: string };
      const rawResetToken = generateOpaqueToken(32);
      const tokenHash = sha256Hex(rawResetToken);
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

      await sql`
        INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
        VALUES (${user.id}::uuid, ${tokenHash}, ${expiresAt}::timestamptz)
      `;

      const separator = env.RESET_PASSWORD_URL.includes('?') ? '&' : '?';
      const resetLink = `${env.RESET_PASSWORD_URL}${separator}token=${encodeURIComponent(rawResetToken)}`;

      await sendPasswordResetEmail({
        to: String(user.email),
        fullName: user.full_name,
        resetLink,
      });
    }

    return ok(c, {
      message: 'Jika email terdaftar, tautan atur ulang password telah dikirim.',
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthForgotPasswordError]', err);
    return fail(
      c,
      500,
      'FORGOT_PASSWORD_FAILED',
      'Gagal memproses permintaan atur ulang password.',
    );
  }
});

// POST /api/v1/auth/reset-password
auth.post('/reset-password', validateJson(resetPasswordSchema), async (c) => {
  const { token, newPassword } = c.req.valid('json');
  const tokenHash = sha256Hex(token);
  const ip = getClientIp(c);

  try {
    await enforceRateLimit({
      keyPrefix: 'auth:reset',
      identifier: `${ip}:${tokenHash.slice(0, 12)}`,
    });

    const rows = await sql`
      SELECT id, user_id
      FROM password_reset_tokens
      WHERE token_hash = ${tokenHash}
        AND used_at IS NULL
        AND expires_at > NOW()
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(
        c,
        400,
        'INVALID_RESET_TOKEN',
        'Tautan atur ulang password tidak valid atau sudah kedaluwarsa.',
      );
    }

    const resetRow = rows[0] as { id: string; user_id: string };
    const passwordHash = await hashPassword(newPassword);

    await sql`
      UPDATE users
      SET password_hash = ${passwordHash}, updated_at = NOW()
      WHERE id = ${resetRow.user_id}::uuid
    `;

    await sql`
      UPDATE password_reset_tokens
      SET used_at = NOW()
      WHERE id = ${resetRow.id}::uuid
    `;

    // Cabut seluruh refresh token milik user setelah ganti password
    await sql`
      UPDATE refresh_tokens
      SET revoked_at = NOW()
      WHERE user_id = ${resetRow.user_id}::uuid
        AND revoked_at IS NULL
    `;

    return ok(c, {
      message: 'Password berhasil diperbarui. Silakan masuk kembali.',
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[AuthResetPasswordError]', err);
    return fail(c, 500, 'RESET_PASSWORD_FAILED', 'Gagal memperbarui password.');
  }
});

export default auth;
