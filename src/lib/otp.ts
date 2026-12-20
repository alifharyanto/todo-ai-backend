import crypto from 'node:crypto';
import { sql } from '../db.js';
import { sha256Hex } from './crypto.js';
import { sendOtpEmail, type OtpPurpose } from './mailer.js';

export const OTP_TTL_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;

export function generateNumericOtp(): string {
  return String(crypto.randomInt(100000, 1000000));
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) return email;
  if (local.length <= 2) return `${local[0] ?? '*'}*@${domain}`;
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(5, local.length - 2))}@${domain}`;
}

export async function createAndSendOtpChallenge(params: {
  userId: string;
  targetEmail: string;
  fullName: string;
  purpose: OtpPurpose;
  payload?: Record<string, unknown>;
}) {
  const normalizedEmail = params.targetEmail.trim().toLowerCase();
  const code = generateNumericOtp();
  const codeHash = sha256Hex(code);
  const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000).toISOString();

  // Batalkan OTP lama yang belum dipakai untuk user & purpose yang sama
  await sql`
    UPDATE otp_codes
    SET consumed_at = NOW()
    WHERE user_id = ${params.userId}::uuid
      AND purpose = ${params.purpose}
      AND consumed_at IS NULL
  `;

  const inserted = await sql`
    INSERT INTO otp_codes (user_id, email, purpose, code_hash, payload_json, expires_at)
    VALUES (
      ${params.userId}::uuid,
      ${normalizedEmail},
      ${params.purpose},
      ${codeHash},
      ${JSON.stringify(params.payload ?? {})}::jsonb,
      ${expiresAt}::timestamptz
    )
    RETURNING id
  `;

  const sendResult = await sendOtpEmail({
    to: normalizedEmail,
    fullName: params.fullName,
    code,
    purpose: params.purpose,
  });

  return {
    challengeId: String(inserted[0].id),
    emailMasked: maskEmail(normalizedEmail),
    expiresIn: OTP_TTL_MINUTES * 60,
    deliveryChannel: sendResult.channel,
    delivered: sendResult.delivered,
  };
}

export interface VerifiedOtpRecord {
  id: string;
  user_id: string;
  email: string;
  payload_json: Record<string, unknown>;
}

export type VerifyOtpResult =
  | { ok: true; record: VerifiedOtpRecord }
  | { ok: false; status: 400 | 429; code: string; message: string };

export async function verifyAndConsumeOtpChallenge(params: {
  challengeId: string;
  code: string;
  purpose: OtpPurpose;
  expectedUserId?: string;
}): Promise<VerifyOtpResult> {
  const rows = await sql`
    SELECT id, user_id, email, code_hash, payload_json, attempts, expires_at, consumed_at
    FROM otp_codes
    WHERE id = ${params.challengeId}::uuid
      AND purpose = ${params.purpose}
    LIMIT 1
  `;

  if (rows.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'OTP_NOT_FOUND',
      message: 'Sesi verifikasi OTP tidak ditemukan. Minta kode baru.',
    };
  }

  const row = rows[0] as {
    id: string;
    user_id: string;
    email: string;
    code_hash: string;
    payload_json: Record<string, unknown>;
    attempts: number;
    expires_at: string;
    consumed_at: string | null;
  };

  if (params.expectedUserId && row.user_id !== params.expectedUserId) {
    return {
      ok: false,
      status: 400,
      code: 'OTP_INVALID',
      message: 'Kode OTP tidak sesuai dengan akun ini.',
    };
  }

  if (row.consumed_at !== null) {
    return {
      ok: false,
      status: 400,
      code: 'OTP_ALREADY_USED',
      message: 'Kode OTP sudah digunakan. Silakan minta kode baru.',
    };
  }

  if (new Date(row.expires_at).getTime() <= Date.now()) {
    return {
      ok: false,
      status: 400,
      code: 'OTP_EXPIRED',
      message: 'Kode OTP sudah kedaluwarsa. Silakan minta kode baru.',
    };
  }

  if (row.attempts >= OTP_MAX_ATTEMPTS) {
    return {
      ok: false,
      status: 429,
      code: 'OTP_TOO_MANY_ATTEMPTS',
      message: 'Terlalu banyak percobaan salah. Silakan minta kode OTP baru.',
    };
  }

  const incomingHash = sha256Hex(params.code.trim());
  const bufA = Buffer.from(incomingHash, 'utf8');
  const bufB = Buffer.from(row.code_hash, 'utf8');
  const matched = bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);

  if (!matched) {
    await sql`
      UPDATE otp_codes
      SET attempts = attempts + 1
      WHERE id = ${row.id}::uuid
    `;
    const remaining = Math.max(0, OTP_MAX_ATTEMPTS - (row.attempts + 1));
    return {
      ok: false,
      status: 400,
      code: 'OTP_INVALID',
      message:
        remaining > 0
          ? `Kode OTP salah. Sisa percobaan: ${remaining}.`
          : 'Kode OTP salah. Silakan minta kode baru.',
    };
  }

  await sql`
    UPDATE otp_codes
    SET consumed_at = NOW()
    WHERE id = ${row.id}::uuid
  `;

  return {
    ok: true,
    record: {
      id: row.id,
      user_id: row.user_id,
      email: String(row.email),
      payload_json: row.payload_json ?? {},
    },
  };
}
