import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { sql } from '../db.js';
import { fail, ok, toIsoString } from '../lib/response.js';
import type { AppEnv } from '../types/hono.js';

const router = new Hono<AppEnv>();

const PAIR_CODE_TTL_MS = 15 * 60 * 1000;
const ONLINE_WINDOW_MS = 45 * 1000;

let schemaReadyPromise: Promise<void> | null = null;

function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function generatePairCode(): string {
  return String(crypto.randomInt(100000, 1000000));
}

function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function buildQrPayload(deviceId: string, pairCode: string, deviceName: string, platform: string): string {
  return JSON.stringify({
    type: 'fx-device-link',
    v: 1,
    deviceId,
    pairCode,
    deviceName,
    platform,
  });
}

async function ensureSchema(): Promise<void> {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS fx_link_devices (
          id TEXT PRIMARY KEY,
          secret_hash TEXT NOT NULL,
          device_name TEXT NOT NULL,
          platform TEXT NOT NULL,
          os_info TEXT NOT NULL DEFAULT '',
          app_version TEXT NOT NULL DEFAULT '1.0.0',
          pair_code TEXT,
          pair_code_expires_at TIMESTAMPTZ,
          status_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          location_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS fx_link_pairs (
          id TEXT PRIMARY KEY,
          device_a_id TEXT NOT NULL REFERENCES fx_link_devices(id) ON DELETE CASCADE,
          device_b_id TEXT NOT NULL REFERENCES fx_link_devices(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (device_a_id, device_b_id)
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS fx_link_commands (
          id TEXT PRIMARY KEY,
          from_device_id TEXT NOT NULL REFERENCES fx_link_devices(id) ON DELETE CASCADE,
          to_device_id TEXT NOT NULL REFERENCES fx_link_devices(id) ON DELETE CASCADE,
          command TEXT NOT NULL,
          payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          status TEXT NOT NULL DEFAULT 'pending',
          result_text TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          executed_at TIMESTAMPTZ
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS fx_link_pair_requests (
          id TEXT PRIMARY KEY,
          requester_device_id TEXT NOT NULL REFERENCES fx_link_devices(id) ON DELETE CASCADE,
          target_device_id TEXT NOT NULL REFERENCES fx_link_devices(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          responded_at TIMESTAMPTZ
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_fx_link_devices_pair_code
        ON fx_link_devices (pair_code)
        WHERE pair_code IS NOT NULL
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_fx_link_commands_pending
        ON fx_link_commands (to_device_id, status, created_at)
      `;
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  await schemaReadyPromise;
}

interface AuthDeviceRow {
  id: string;
  device_name: string;
  platform: string;
  os_info: string;
  pair_code: string | null;
  pair_code_expires_at: string | Date | null;
}

async function authenticateDevice(c: {
  req: { header: (name: string) => string | undefined };
}): Promise<AuthDeviceRow | null> {
  const deviceId = (c.req.header('x-device-id') || '').trim();
  const deviceSecret = (c.req.header('x-device-secret') || '').trim();
  if (!deviceId || !deviceSecret) return null;

  await ensureSchema();
  const secretHash = hashSecret(deviceSecret);
  const rows = await sql`
    SELECT id, device_name, platform, os_info, pair_code, pair_code_expires_at
    FROM fx_link_devices
    WHERE id = ${deviceId} AND secret_hash = ${secretHash}
    LIMIT 1
  `;
  if (!rows.length) return null;
  return rows[0] as AuthDeviceRow;
}

const registerSchema = z.object({
  deviceName: z.string().trim().min(1).max(80),
  platform: z.enum(['windows', 'macos', 'linux', 'android', 'ios']),
  osInfo: z.string().trim().max(160).optional(),
  appVersion: z.string().trim().max(32).optional(),
});

router.post('/register', async (c) => {
  await ensureSchema();
  const body = await c.req.json().catch(() => null);
  const parsed = registerSchema.safeParse(body);
  if (!parsed.success) {
    return fail(c, 400, 'INVALID_BODY', 'Data registrasi perangkat tidak valid.');
  }

  const deviceId = crypto.randomUUID();
  const deviceSecret = crypto.randomBytes(24).toString('hex');
  const secretHash = hashSecret(deviceSecret);
  const pairCode = generatePairCode();
  const expiresAt = new Date(Date.now() + PAIR_CODE_TTL_MS);

  await sql`
    INSERT INTO fx_link_devices (
      id, secret_hash, device_name, platform, os_info, app_version, pair_code, pair_code_expires_at
    ) VALUES (
      ${deviceId},
      ${secretHash},
      ${parsed.data.deviceName},
      ${parsed.data.platform},
      ${parsed.data.osInfo ?? ''},
      ${parsed.data.appVersion ?? '1.0.0'},
      ${pairCode},
      ${expiresAt.toISOString()}
    )
  `;

  return ok(
    c,
    {
      deviceId,
      deviceSecret,
      pairCode,
      pairCodeExpiresAt: expiresAt.toISOString(),
      qrPayload: buildQrPayload(deviceId, pairCode, parsed.data.deviceName, parsed.data.platform),
    },
    201,
  );
});

router.post('/pair-code', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const pairCode = generatePairCode();
  const expiresAt = new Date(Date.now() + PAIR_CODE_TTL_MS);

  await sql`
    UPDATE fx_link_devices
    SET pair_code = ${pairCode}, pair_code_expires_at = ${expiresAt.toISOString()}, last_seen_at = NOW()
    WHERE id = ${me.id}
  `;

  return ok(c, {
    pairCode,
    pairCodeExpiresAt: expiresAt.toISOString(),
    qrPayload: buildQrPayload(me.id, pairCode, me.device_name, me.platform),
  });
});

const pairSchema = z.object({
  pairCode: z.string().trim().regex(/^\d{6}$/, 'Kode verifikasi harus 6 digit angka.'),
  targetDeviceId: z.string().trim().optional(),
});

router.post('/pair', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const body = await c.req.json().catch(() => null);
  const parsed = pairSchema.safeParse(body);
  if (!parsed.success) {
    return fail(c, 400, 'INVALID_PAIR_CODE', 'Masukkan kode verifikasi 6 digit yang valid.');
  }

  const rows = parsed.data.targetDeviceId
    ? await sql`
        SELECT id, device_name, platform, os_info, status_json, location_json, last_seen_at
        FROM fx_link_devices
        WHERE id = ${parsed.data.targetDeviceId}
          AND pair_code = ${parsed.data.pairCode}
          AND pair_code_expires_at > NOW()
        LIMIT 1
      `
    : await sql`
        SELECT id, device_name, platform, os_info, status_json, location_json, last_seen_at
        FROM fx_link_devices
        WHERE pair_code = ${parsed.data.pairCode}
          AND pair_code_expires_at > NOW()
        LIMIT 1
      `;

  if (!rows.length) {
    return fail(c, 404, 'PAIR_CODE_NOT_FOUND', 'Kode verifikasi tidak ditemukan atau sudah kedaluwarsa.');
  }

  const target = rows[0] as {
    id: string;
    device_name: string;
    platform: string;
    os_info: string;
    status_json: Record<string, unknown>;
    location_json: Record<string, unknown>;
    last_seen_at: string | Date;
  };

  if (target.id === me.id) {
    return fail(c, 400, 'CANNOT_PAIR_SELF', 'Tidak bisa menghubungkan perangkat ke dirinya sendiri.');
  }

  const [a, b] = canonicalPair(me.id, target.id);
  const existingPair = await sql`
    SELECT id FROM fx_link_pairs
    WHERE device_a_id = ${a} AND device_b_id = ${b}
    LIMIT 1
  `;

  if (existingPair.length > 0) {
    const lastSeenIso = toIsoString(target.last_seen_at);
    const isOnline = lastSeenIso ? Date.now() - new Date(lastSeenIso).getTime() <= ONLINE_WINDOW_MS : false;
    return ok(c, {
      status: 'already_paired',
      pairedDevice: {
        id: target.id,
        deviceName: target.device_name,
        platform: target.platform,
        osInfo: target.os_info,
        isOnline,
        status: target.status_json ?? {},
        location: target.location_json ?? {},
        lastSeenAt: lastSeenIso,
      },
    });
  }

  // Buat permintaan persetujuan pairing — target wajib konfirmasi + verifikasi PIN perangkat
  const requestId = crypto.randomUUID();
  await sql`
    INSERT INTO fx_link_pair_requests (id, requester_device_id, target_device_id, status)
    VALUES (${requestId}, ${me.id}, ${target.id}, 'pending')
  `;

  const lastSeenIso = toIsoString(target.last_seen_at);
  const isOnline = lastSeenIso ? Date.now() - new Date(lastSeenIso).getTime() <= ONLINE_WINDOW_MS : false;

  return ok(c, {
    status: 'pending_approval',
    requestId,
    targetDevice: {
      id: target.id,
      deviceName: target.device_name,
      platform: target.platform,
      osInfo: target.os_info,
      isOnline,
      status: target.status_json ?? {},
      location: target.location_json ?? {},
      lastSeenAt: lastSeenIso,
    },
  });
});

router.post('/pair-requests/:requestId/respond', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const requestId = c.req.param('requestId');
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ decision: z.enum(['approve', 'reject']) }).safeParse(body);
  if (!parsed.success) {
    return fail(c, 400, 'INVALID_DECISION', 'Pilihan harus approve atau reject.');
  }

  const rows = await sql`
    SELECT id, requester_device_id, target_device_id, status
    FROM fx_link_pair_requests
    WHERE id = ${requestId} AND target_device_id = ${me.id} AND status = 'pending'
    LIMIT 1
  `;
  if (!rows.length) {
    return fail(c, 404, 'REQUEST_NOT_FOUND', 'Permintaan pairing tidak ditemukan atau sudah diproses.');
  }

  const reqRow = rows[0] as { id: string; requester_device_id: string; target_device_id: string };
  const nextStatus = parsed.data.decision === 'approve' ? 'approved' : 'rejected';

  await sql`
    UPDATE fx_link_pair_requests
    SET status = ${nextStatus}, responded_at = NOW()
    WHERE id = ${reqRow.id}
  `;

  if (nextStatus === 'approved') {
    const [a, b] = canonicalPair(reqRow.requester_device_id, reqRow.target_device_id);
    await sql`
      INSERT INTO fx_link_pairs (id, device_a_id, device_b_id)
      VALUES (${`${a}:${b}`}, ${a}, ${b})
      ON CONFLICT (device_a_id, device_b_id) DO NOTHING
    `;
    await sql`
      UPDATE fx_link_devices
      SET pair_code = NULL, pair_code_expires_at = NULL
      WHERE id = ${me.id}
    `;
  }

  return ok(c, { requestId: reqRow.id, status: nextStatus });
});

router.get('/pair-requests/outgoing', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const rows = await sql`
    SELECT r.id, r.target_device_id, d.device_name AS target_device_name, d.platform AS target_platform, d.os_info AS target_os_info, r.status, r.created_at, r.responded_at
    FROM fx_link_pair_requests r
    JOIN fx_link_devices d ON d.id = r.target_device_id
    WHERE r.requester_device_id = ${me.id}
    ORDER BY r.created_at DESC
    LIMIT 10
  `;

  return ok(c, {
    requests: rows.map((r) => {
      const row = r as {
        id: string;
        target_device_id: string;
        target_device_name: string;
        target_platform: string;
        target_os_info: string;
        status: string;
        created_at: string | Date;
        responded_at: string | Date | null;
      };
      return {
        id: row.id,
        targetDeviceId: row.target_device_id,
        targetDeviceName: row.target_device_name,
        targetPlatform: row.target_platform,
        targetOsInfo: row.target_os_info,
        status: row.status,
        createdAt: toIsoString(row.created_at),
        respondedAt: toIsoString(row.responded_at),
      };
    }),
  });
});

router.get('/devices', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const rows = await sql`
    SELECT d.id, d.device_name, d.platform, d.os_info, d.app_version, d.status_json, d.location_json, d.last_seen_at
    FROM fx_link_pairs p
    JOIN fx_link_devices d
      ON d.id = CASE WHEN p.device_a_id = ${me.id} THEN p.device_b_id ELSE p.device_a_id END
    WHERE p.device_a_id = ${me.id} OR p.device_b_id = ${me.id}
    ORDER BY d.last_seen_at DESC
  `;

  const devices = rows.map((r) => {
    const row = r as {
      id: string;
      device_name: string;
      platform: string;
      os_info: string;
      app_version: string;
      status_json: Record<string, unknown>;
      location_json: Record<string, unknown>;
      last_seen_at: string | Date;
    };
    const lastSeenIso = toIsoString(row.last_seen_at);
    const isOnline = lastSeenIso ? Date.now() - new Date(lastSeenIso).getTime() <= ONLINE_WINDOW_MS : false;
    return {
      id: row.id,
      deviceName: row.device_name,
      platform: row.platform,
      osInfo: row.os_info,
      appVersion: row.app_version,
      isOnline,
      status: row.status_json ?? {},
      location: row.location_json ?? {},
      lastSeenAt: lastSeenIso,
    };
  });

  return ok(c, { devices });
});

router.delete('/devices/:targetId', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const targetId = c.req.param('targetId');
  const [a, b] = canonicalPair(me.id, targetId);
  await sql`
    DELETE FROM fx_link_pairs
    WHERE device_a_id = ${a} AND device_b_id = ${b}
  `;

  return ok(c, { unpaired: true, targetId });
});

const heartbeatSchema = z.object({
  status: z.record(z.string(), z.unknown()).optional(),
  location: z
    .object({
      lat: z.number(),
      lng: z.number(),
      accuracy: z.number().optional(),
      city: z.string().max(120).optional(),
      source: z.string().max(40).optional(),
      updatedAt: z.string().optional(),
    })
    .optional(),
});

router.post('/heartbeat', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const body = await c.req.json().catch(() => ({}));
  const parsed = heartbeatSchema.safeParse(body);
  const statusObj = parsed.success && parsed.data.status ? parsed.data.status : null;
  const locationObj =
    parsed.success && parsed.data.location
      ? { ...parsed.data.location, updatedAt: parsed.data.location.updatedAt || new Date().toISOString() }
      : null;

  if (statusObj && locationObj) {
    await sql`
      UPDATE fx_link_devices
      SET status_json = ${JSON.stringify(statusObj)}::jsonb,
          location_json = ${JSON.stringify(locationObj)}::jsonb,
          last_seen_at = NOW()
      WHERE id = ${me.id}
    `;
  } else if (statusObj) {
    await sql`
      UPDATE fx_link_devices
      SET status_json = ${JSON.stringify(statusObj)}::jsonb,
          last_seen_at = NOW()
      WHERE id = ${me.id}
    `;
  } else if (locationObj) {
    await sql`
      UPDATE fx_link_devices
      SET location_json = ${JSON.stringify(locationObj)}::jsonb,
          last_seen_at = NOW()
      WHERE id = ${me.id}
    `;
  } else {
    await sql`
      UPDATE fx_link_devices
      SET last_seen_at = NOW()
      WHERE id = ${me.id}
    `;
  }

  const pendingRows = await sql`
    SELECT c.id, c.from_device_id, d.device_name AS from_device_name, c.command, c.payload_json, c.created_at
    FROM fx_link_commands c
    JOIN fx_link_devices d ON d.id = c.from_device_id
    WHERE c.to_device_id = ${me.id} AND c.status = 'pending'
    ORDER BY c.created_at ASC
    LIMIT 15
  `;

  const commands = pendingRows.map((r) => {
    const row = r as {
      id: string;
      from_device_id: string;
      from_device_name: string;
      command: string;
      payload_json: Record<string, unknown>;
      created_at: string | Date;
    };
    return {
      id: row.id,
      fromDeviceId: row.from_device_id,
      fromDeviceName: row.from_device_name,
      command: row.command,
      payload: row.payload_json ?? {},
      createdAt: toIsoString(row.created_at),
    };
  });

  const pairReqRows = await sql`
    SELECT r.id, r.requester_device_id, d.device_name AS requester_device_name, d.platform AS requester_platform, d.os_info AS requester_os_info, r.created_at
    FROM fx_link_pair_requests r
    JOIN fx_link_devices d ON d.id = r.requester_device_id
    WHERE r.target_device_id = ${me.id} AND r.status = 'pending'
    ORDER BY r.created_at ASC
    LIMIT 10
  `;

  const pairRequests = pairReqRows.map((r) => {
    const row = r as {
      id: string;
      requester_device_id: string;
      requester_device_name: string;
      requester_platform: string;
      requester_os_info: string;
      created_at: string | Date;
    };
    return {
      id: row.id,
      requesterDeviceId: row.requester_device_id,
      requesterDeviceName: row.requester_device_name,
      requesterPlatform: row.requester_platform,
      requesterOsInfo: row.requester_os_info,
      createdAt: toIsoString(row.created_at),
    };
  });

  return ok(c, { serverTime: new Date().toISOString(), commands, pairRequests });
});

const sendCommandSchema = z.object({
  toDeviceId: z.string().trim().min(1),
  command: z.string().trim().min(1).max(40),
  payload: z.record(z.string(), z.unknown()).optional(),
});

router.post('/commands', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const body = await c.req.json().catch(() => null);
  const parsed = sendCommandSchema.safeParse(body);
  if (!parsed.success) {
    return fail(c, 400, 'INVALID_COMMAND', 'Format perintah tidak valid.');
  }

  const [a, b] = canonicalPair(me.id, parsed.data.toDeviceId);
  const pairRows = await sql`
    SELECT id FROM fx_link_pairs
    WHERE device_a_id = ${a} AND device_b_id = ${b}
    LIMIT 1
  `;
  if (!pairRows.length) {
    return fail(c, 403, 'NOT_PAIRED', 'Perangkat target belum terhubung dengan perangkat ini.');
  }

  const cmdId = crypto.randomUUID();
  await sql`
    INSERT INTO fx_link_commands (id, from_device_id, to_device_id, command, payload_json)
    VALUES (
      ${cmdId},
      ${me.id},
      ${parsed.data.toDeviceId},
      ${parsed.data.command},
      ${JSON.stringify(parsed.data.payload ?? {})}::jsonb
    )
  `;

  return ok(
    c,
    {
      id: cmdId,
      toDeviceId: parsed.data.toDeviceId,
      command: parsed.data.command,
      status: 'pending',
    },
    201,
  );
});

const ackSchema = z.object({
  status: z.enum(['executed', 'failed']),
  resultText: z.string().max(400).optional(),
  location: z
    .object({
      lat: z.number(),
      lng: z.number(),
      accuracy: z.number().optional(),
      city: z.string().max(120).optional(),
      source: z.string().max(40).optional(),
    })
    .optional(),
  statusSnapshot: z.record(z.string(), z.unknown()).optional(),
});

router.post('/commands/:commandId/ack', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const commandId = c.req.param('commandId');
  const body = await c.req.json().catch(() => ({}));
  const parsed = ackSchema.safeParse(body);
  if (!parsed.success) {
    return fail(c, 400, 'INVALID_ACK', 'Format konfirmasi perintah tidak valid.');
  }

  await sql`
    UPDATE fx_link_commands
    SET status = ${parsed.data.status},
        result_text = ${parsed.data.resultText ?? ''},
        executed_at = NOW()
    WHERE id = ${commandId} AND to_device_id = ${me.id}
  `;

  if (parsed.data.location) {
    const loc = { ...parsed.data.location, updatedAt: new Date().toISOString() };
    await sql`
      UPDATE fx_link_devices
      SET location_json = ${JSON.stringify(loc)}::jsonb, last_seen_at = NOW()
      WHERE id = ${me.id}
    `;
  }
  if (parsed.data.statusSnapshot) {
    await sql`
      UPDATE fx_link_devices
      SET status_json = ${JSON.stringify(parsed.data.statusSnapshot)}::jsonb, last_seen_at = NOW()
      WHERE id = ${me.id}
    `;
  }

  return ok(c, { id: commandId, status: parsed.data.status });
});

router.get('/commands/sent', async (c) => {
  const me = await authenticateDevice(c);
  if (!me) return fail(c, 401, 'UNAUTHORIZED', 'Kredensial perangkat tidak valid.');

  const rows = await sql`
    SELECT id, to_device_id, command, status, result_text, created_at, executed_at
    FROM fx_link_commands
    WHERE from_device_id = ${me.id}
    ORDER BY created_at DESC
    LIMIT 20
  `;

  return ok(c, {
    commands: rows.map((r) => {
      const row = r as {
        id: string;
        to_device_id: string;
        command: string;
        status: string;
        result_text: string;
        created_at: string | Date;
        executed_at: string | Date | null;
      };
      return {
        id: row.id,
        toDeviceId: row.to_device_id,
        command: row.command,
        status: row.status,
        resultText: row.result_text,
        createdAt: toIsoString(row.created_at),
        executedAt: toIsoString(row.executed_at),
      };
    }),
  });
});

export default router;
