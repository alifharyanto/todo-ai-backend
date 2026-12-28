import { z } from 'zod';

export type AiApiFormat = 'openai' | 'gemini' | 'anthropic' | 'mock';

const booleanStringSchema = z
  .string()
  .optional()
  .transform((val) => {
    if (val === undefined || val.trim() === '') return true;
    const normalized = val.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
    return true;
  });

const optionalInt = (defaultValue: number, min: number, max: number) =>
  z.preprocess(
    (val) => (val === undefined || val === '' ? defaultValue : Number(val)),
    z.number().int().min(min).max(max),
  );

const optionalFloat = (defaultValue: number, min: number, max: number) =>
  z.preprocess(
    (val) => (val === undefined || val === '' ? defaultValue : Number(val)),
    z.number().min(min).max(max),
  );

const aiFormatSchema = z
  .enum(['openai', 'gemini', 'anthropic', 'mock'])
  .optional()
  .or(z.literal(''));

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL wajib diisi'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_URL: z.string().optional().default('http://localhost:3000'),
  RESET_PASSWORD_URL: z.string().optional().default('fxintelligence://reset-password'),

  JWT_ACCESS_SECRET: z
    .string()
    .min(32, 'JWT_ACCESS_SECRET wajib diisi minimal 32 karakter acak'),
  ACCESS_TOKEN_TTL_MINUTES: optionalInt(15, 1, 1440),
  REFRESH_TOKEN_TTL_DAYS: optionalInt(30, 1, 365),
  GOOGLE_CLIENT_IDS: z.string().optional().default(''),

  ALLOW_NO_ORIGIN: booleanStringSchema,
  CLIENT_KEY: z.string().optional().default(''),
  EXTRA_ALLOWED_ORIGINS: z.string().optional().default(''),

  SMTP_HOST: z.string().optional().default('smtp.gmail.com'),
  SMTP_PORT: optionalInt(465, 1, 65535),
  SMTP_SECURE: booleanStringSchema,
  SMTP_USER: z.string().optional().default(''),
  SMTP_PASS: z.string().optional().default(''),
  RESEND_API_KEY: z.string().optional().default(''),
  MAIL_FROM: z.string().optional().default(''),

  AI_API: aiFormatSchema.default(''),
  AI_ENDPOINT: z.string().optional().default(''),
  AI_MODEL: z.string().optional().default(''),
  AI_API_KEY: z.string().optional().default(''),
  AI_API_VERSION: z.string().optional().default('2023-06-01'),
  AI_EXTRA_HEADERS: z.string().optional().default(''),
  AI_TIMEOUT_MS: optionalInt(60000, 1000, 300000),
  AI_MAX_OUTPUT_TOKENS: optionalInt(2048, 64, 32768),
  AI_TEMPERATURE: optionalFloat(0.7, 0, 2),
  AI_CONTEXT_MESSAGES: optionalInt(20, 1, 100),
  AI_DAILY_LIMIT_PER_USER: optionalInt(100, 1, 10000),
  AI_MAX_BODY_MB: optionalFloat(4, 0.5, 25),

  AI_FALLBACK_API: aiFormatSchema.default(''),
  AI_FALLBACK_ENDPOINT: z.string().optional().default(''),
  AI_FALLBACK_MODEL: z.string().optional().default(''),
  AI_FALLBACK_API_KEY: z.string().optional().default(''),

  WEB_SEARCH_ENABLED: booleanStringSchema,
  TAVILY_API_KEY: z.string().optional().default(''),
  SERPER_API_KEY: z.string().optional().default(''),

  TMDB_API_KEY: z.string().optional().default(''),
  TMDB_READ_TOKEN: z.string().optional().default(''),

  ADMIN_EMAIL: z.string().optional().default(''),
  ADMIN_PASSWORD: z.string().optional().default(''),
  BLOB_READ_WRITE_TOKEN: z.string().optional().default(''),
});

export type EnvConfig = z.infer<typeof envSchema>;

let cachedEnv: EnvConfig | null = null;

/**
 * Validasi environment secara lazy agar error konfigurasi langsung jelas saat pertama dipakai.
 */
export function getEnv(): EnvConfig {
  if (cachedEnv) return cachedEnv;

  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `- ${issue.path.join('.') || 'ENV'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Konfigurasi environment tidak valid:\n${details}`);
  }

  cachedEnv = parsed.data;
  return cachedEnv;
}

/**
 * Reset cache env (berguna saat pengujian).
 */
export function resetEnvCache(): void {
  cachedEnv = null;
}

export function getGoogleClientIds(): string[] {
  const raw = getEnv().GOOGLE_CLIENT_IDS;
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

export function getExtraAllowedOrigins(): string[] {
  const raw = getEnv().EXTRA_ALLOWED_ORIGINS;
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}
