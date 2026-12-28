import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { sign, verify } from 'hono/jwt';
import { getEnv } from '../config/env.js';

const BCRYPT_ROUNDS = 10;

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export interface AccessTokenResult {
  token: string;
  expiresIn: number;
}

export async function signAccessToken(userId: string): Promise<AccessTokenResult> {
  const env = getEnv();
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = env.ACCESS_TOKEN_TTL_MINUTES * 60;
  const payload = {
    sub: userId,
    type: 'access',
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const token = await sign(payload, env.JWT_ACCESS_SECRET, 'HS256');
  return { token, expiresIn: ttlSec };
}

export async function verifyAccessToken(token: string): Promise<string> {
  const env = getEnv();
  const payload = await verify(token, env.JWT_ACCESS_SECRET, 'HS256');
  if (
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    payload.type !== 'access'
  ) {
    throw new Error('Payload token akses tidak valid');
  }
  return payload.sub;
}

export async function signAdminToken(email: string): Promise<AccessTokenResult> {
  const env = getEnv();
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = 12 * 60 * 60;
  const payload = {
    sub: email.trim().toLowerCase(),
    type: 'admin',
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const token = await sign(payload, env.JWT_ACCESS_SECRET, 'HS256');
  return { token, expiresIn: ttlSec };
}

export async function verifyAdminToken(token: string): Promise<string> {
  const env = getEnv();
  const payload = await verify(token, env.JWT_ACCESS_SECRET, 'HS256');
  if (
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    payload.type !== 'admin'
  ) {
    throw new Error('Payload token admin tidak valid');
  }
  return payload.sub;
}
