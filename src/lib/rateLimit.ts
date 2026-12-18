import type { Context } from 'hono';
import { sql } from '../db.js';
import { AppError } from './response.js';

/**
 * Ambil IP klien dari header x-forwarded-for (elemen pertama).
 */
export function getClientIp(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = c.req.header('x-real-ip')?.trim();
  return realIp || 'unknown';
}

export interface RateLimitOptions {
  keyPrefix: string;
  identifier: string;
  maxAttempts?: number;
  windowMinutes?: number;
}

/**
 * Rate limiter berbasis PostgreSQL (tabel rate_limits) agar aman di lingkungan serverless Vercel.
 */
export async function enforceRateLimit({
  keyPrefix,
  identifier,
  maxAttempts = 10,
  windowMinutes = 15,
}: RateLimitOptions): Promise<void> {
  const windowMs = windowMinutes * 60 * 1000;
  const nowMs = Date.now();
  const bucketStartMs = Math.floor(nowMs / windowMs) * windowMs;
  const windowStartIso = new Date(bucketStartMs).toISOString();
  const key = `${keyPrefix}:${identifier.toLowerCase()}`;

  const rows = await sql`
    INSERT INTO rate_limits (key, window_start, count)
    VALUES (${key}, ${windowStartIso}::timestamptz, 1)
    ON CONFLICT (key, window_start)
    DO UPDATE SET count = rate_limits.count + 1
    RETURNING count
  `;

  const count = Number(rows[0]?.count ?? 1);

  // Bersihkan entri kedaluwarsa secara ringan (probabilistik) agar tabel tetap kecil
  if (Math.random() < 0.02) {
    void sql`
      DELETE FROM rate_limits
      WHERE window_start < NOW() - INTERVAL '1 day'
    `.catch(() => {});
  }

  if (count > maxAttempts) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((bucketStartMs + windowMs - nowMs) / 1000),
    );
    throw new AppError(
      429,
      'RATE_LIMITED',
      'Terlalu banyak percobaan. Silakan coba beberapa saat lagi.',
      { headers: { 'Retry-After': String(retryAfterSec) } },
    );
  }
}
