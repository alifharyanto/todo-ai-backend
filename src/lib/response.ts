import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ZodType } from 'zod';
import { zValidator } from '@hono/zod-validator';

export interface ApiSuccessResponse<T, M = Record<string, unknown>> {
  success: true;
  data: T;
  meta?: M;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: Record<string, string[]>;
}

export interface ApiErrorResponse {
  success: false;
  error: ApiErrorBody;
}

export class AppError extends Error {
  public readonly status: ContentfulStatusCode;
  public readonly code: string;
  public readonly details?: Record<string, string[]>;
  public readonly headers?: Record<string, string>;

  constructor(
    status: ContentfulStatusCode,
    code: string,
    message: string,
    options?: {
      details?: Record<string, string[]>;
      headers?: Record<string, string>;
    },
  ) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = options?.details;
    this.headers = options?.headers;
  }
}

export function toIsoString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? trimmed : parsed.toISOString();
  }
  return null;
}

export function ok<T, M = Record<string, unknown>>(
  c: Context,
  data: T,
  status: ContentfulStatusCode = 200,
  meta?: M,
): Response {
  const payload: ApiSuccessResponse<T, M> = meta ? { success: true, data, meta } : { success: true, data };
  return c.json(payload, status);
}

export function fail(
  c: Context,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  details?: Record<string, string[]>,
  extraHeaders?: Record<string, string>,
): Response {
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      c.header(k, v);
    }
  }
  const body: ApiErrorResponse = {
    success: false,
    error: details ? { code, message, details } : { code, message },
  };
  return c.json(body, status);
}

export interface ZodLikeError {
  issues: ReadonlyArray<{
    path: ReadonlyArray<PropertyKey>;
    message: string;
  }>;
}

export function formatZodError(error: ZodLikeError): Record<string, string[]> {
  const details: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const field = issue.path.length > 0 ? issue.path.map(String).join('.') : '_root';
    if (!details[field]) {
      details[field] = [];
    }
    details[field].push(issue.message);
  }
  return details;
}

/**
 * Pembungkus zValidator agar setiap error validasi mengembalikan 422 JSON terstandar dalam bahasa Indonesia.
 */
export function validateJson<T extends ZodType>(schema: T) {
  return zValidator('json', schema, (result, c) => {
    if (!result.success) {
      return fail(
        c,
        422,
        'VALIDATION_ERROR',
        'Data yang dikirim tidak valid.',
        formatZodError(result.error),
      );
    }
    return undefined;
  });
}

export function validateQuery<T extends ZodType>(schema: T) {
  return zValidator('query', schema, (result, c) => {
    if (!result.success) {
      return fail(
        c,
        422,
        'VALIDATION_ERROR',
        'Parameter query tidak valid.',
        formatZodError(result.error),
      );
    }
    return undefined;
  });
}

export function validateParam<T extends ZodType>(schema: T) {
  return zValidator('param', schema, (result, c) => {
    if (!result.success) {
      return fail(
        c,
        422,
        'VALIDATION_ERROR',
        'Parameter URL tidak valid.',
        formatZodError(result.error),
      );
    }
    return undefined;
  });
}

export function handleNotFound(c: Context): Response {
  return fail(c, 404, 'NOT_FOUND', 'Endpoint tidak ditemukan.');
}

export function handleGlobalError(err: Error, c: Context): Response {
  if (err instanceof AppError) {
    return fail(c, err.status, err.code, err.message, err.details, err.headers);
  }

  if (err instanceof HTTPException) {
    const status = err.status as ContentfulStatusCode;
    const isBadJson =
      status === 400 && err.message.toLowerCase().includes('malformed json');
    return fail(
      c,
      status,
      isBadJson ? 'INVALID_JSON' : 'HTTP_ERROR',
      isBadJson
        ? 'Format JSON pada body permintaan tidak valid.'
        : err.message || 'Permintaan tidak dapat diproses.',
    );
  }

  // Jangan kirim stack trace atau detail sensitif ke klien
  console.error('[ServerError]', err.name, err.message);
  return fail(
    c,
    500,
    'INTERNAL_SERVER_ERROR',
    'Terjadi kesalahan pada server. Silakan coba lagi nanti.',
  );
}
