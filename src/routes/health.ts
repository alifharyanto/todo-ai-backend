import { Hono } from 'hono';
import { sql } from '../db.js';
import { fail, ok } from '../lib/response.js';
import type { AppEnv } from '../types/hono.js';

const health = new Hono<AppEnv>();

health.get('/hello', (c) => {
  return ok(c, { message: 'TaskMate AI Backend Running!' });
});

health.get('/health', async (c) => {
  try {
    const result = await sql`SELECT NOW() AS current_time`;
    return ok(c, {
      status: 'ok',
      database: 'connected',
      time: result[0].current_time,
    });
  } catch (err) {
    console.error('[HealthCheckError]', err);
    return fail(c, 500, 'DATABASE_UNAVAILABLE', 'Koneksi database gagal.');
  }
});

health.get('/test-db', async (c) => {
  try {
    const result = await sql`SELECT NOW() AS current_time`;
    return ok(c, {
      status: 'connected',
      time: result[0].current_time,
    });
  } catch (err) {
    console.error('[TestDbError]', err);
    return fail(c, 500, 'DATABASE_UNAVAILABLE', 'Koneksi database gagal.');
  }
});

export default health;
