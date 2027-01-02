import crypto from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import { getEnv, getExtraAllowedOrigins } from './config/env.js';

// Isi URL frontend yang diizinkan mengakses API dari browser di sini
export const URL_PERMISSIONS: string[] = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:8081',
  'http://localhost:19006',
  'https://fx-developer.vercel.app',
];

let devOriginsLogged = false;

/**
 * Normalisasi origin menjadi scheme + host + port huruf kecil tanpa trailing slash.
 * Mengembalikan null bila format origin tidak valid.
 */
function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '').toLowerCase();
  if (!trimmed) return null;

  // Izinkan pola wildcard subdomain seperti https://*.contoh.com
  const wildcardMatch = trimmed.match(/^(https?):\/\/\*\.([a-z0-9.-]+)(?::(\d+))?$/);
  if (wildcardMatch) {
    const [, scheme, baseHost, port] = wildcardMatch;
    if (!baseHost || baseHost.startsWith('.') || baseHost.endsWith('.') || baseHost.includes('..')) {
      return null;
    }
    return port ? `${scheme}://*.${baseHost}:${port}` : `${scheme}://*.${baseHost}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Pencocokan ketat Origin terhadap daftar izin (mendukung wildcard subdomain https://*.contoh.com).
 * Tidak meloloskan domain mirip seperti evil-contoh.com.
 */
function isOriginAllowed(originHeader: string, allowedList: string[]): boolean {
  const normalizedIncoming = normalizeOrigin(originHeader);
  if (!normalizedIncoming || normalizedIncoming.includes('*')) {
    return false;
  }

  let incomingUrl: URL;
  try {
    incomingUrl = new URL(normalizedIncoming);
  } catch {
    return false;
  }

  const incomingPort =
    incomingUrl.port || (incomingUrl.protocol === 'https:' ? '443' : '80');

  for (const pattern of allowedList) {
    const normalizedPattern = normalizeOrigin(pattern);
    if (!normalizedPattern) continue;

    if (!normalizedPattern.includes('*.')) {
      if (normalizedIncoming === normalizedPattern) {
        return true;
      }
      continue;
    }

    const wildcardMatch = normalizedPattern.match(
      /^(https?):\/\/\*\.([a-z0-9.-]+)(?::(\d+))?$/,
    );
    if (!wildcardMatch) continue;

    const [, scheme, baseHost, explicitPort] = wildcardMatch;
    const expectedPort = explicitPort || (scheme === 'https' ? '443' : '80');

    if (incomingUrl.protocol !== `${scheme}:` || incomingPort !== expectedPort) {
      continue;
    }

    const incomingHost = incomingUrl.hostname.toLowerCase();
    // Wajib subdomain asli (berakhiran .baseHost dan punya label sebelum titik)
    if (
      incomingHost.endsWith(`.${baseHost}`) &&
      incomingHost.length > baseHost.length + 1
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Perbandingan string secret secara constant-time untuk mencegah timing attack.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function getCombinedAllowedOrigins(): string[] {
  const merged = [...URL_PERMISSIONS, ...getExtraAllowedOrigins()];
  const unique = new Set<string>();
  for (const item of merged) {
    const normalized = normalizeOrigin(item);
    if (normalized) {
      unique.add(normalized);
    }
  }
  return Array.from(unique);
}

/**
 * Penjaga Origin / CORS (harus dipasang PALING AWAL di src/index.ts).
 *
 * CATATAN KEAMANAN:
 * Pemeriksaan Origin hanya melindungi dari akses lintas situs di browser,
 * BUKAN pengganti autentikasi, karena header Origin dapat dipalsukan di luar browser.
 * Keamanan utama tetap berasal dari verifikasi JWT di setiap endpoint privat.
 */
export const requestGuard: MiddlewareHandler = async (c, next) => {
  const env = getEnv();
  const allowedOrigins = getCombinedAllowedOrigins();

  if (!devOriginsLogged && env.NODE_ENV === 'development') {
    devOriginsLogged = true;
    console.log('[requestGuard] Origin yang diizinkan:', allowedOrigins);
  }

  const origin = c.req.header('origin');

  if (origin !== undefined) {
    if (!isOriginAllowed(origin, allowedOrigins)) {
      // Balas 404 tanpa header CORS apa pun agar browser memblokir
      return c.json(
        {
          success: false,
          error: { code: 'NOT_FOUND', message: 'Not Found' },
        },
        404,
      );
    }

    const normalizedOrigin = normalizeOrigin(origin) ?? origin;
    c.header('Access-Control-Allow-Origin', normalizedOrigin);
    c.header('Vary', 'Origin');
    c.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Client-Key, X-Device-Id, X-Device-Secret');
    c.header('Access-Control-Expose-Headers', 'Retry-After');
    c.header('Access-Control-Max-Age', '86400');

    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }

    await next();
    return;
  }

  // Request tanpa header Origin (aplikasi React Native, curl, atau server-to-server)
  if (!env.ALLOW_NO_ORIGIN) {
    return c.json(
      {
        success: false,
        error: { code: 'NOT_FOUND', message: 'Not Found' },
      },
      404,
    );
  }

  if (env.CLIENT_KEY) {
    const incomingKey = c.req.header('x-client-key') ?? '';
    if (!incomingKey || !timingSafeEqualStr(incomingKey, env.CLIENT_KEY)) {
      return c.json(
        {
          success: false,
          error: { code: 'NOT_FOUND', message: 'Not Found' },
        },
        404,
      );
    }
  }

  await next();
};
