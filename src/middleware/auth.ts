import type { MiddlewareHandler } from 'hono';
import { verifyAccessToken } from '../lib/crypto.js';
import { fail } from '../lib/response.js';
import type { AppEnv } from '../types/hono.js';

/**
 * Middleware autentikasi Bearer JWT. Mengisi c.set('userId', sub) untuk dipakai di route privat.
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

  try {
    const userId = await verifyAccessToken(token);
    c.set('userId', userId);
    await next();
    return undefined;
  } catch {
    return fail(
      c,
      401,
      'UNAUTHORIZED',
      'Sesi telah berakhir atau token tidak valid.',
    );
  }
};
