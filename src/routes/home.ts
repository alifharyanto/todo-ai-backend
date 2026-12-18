import { Hono } from 'hono';
import { z } from 'zod';
import { FALLBACK_GREETINGS, type GreetingItem } from '../config/greetingsFallback.js';
import { buildHomeGreetingsPrompt } from '../config/prompts.js';
import { sql } from '../db.js';
import { enforceRateLimit } from '../lib/rateLimit.js';
import { dayPart, formatLocalYmd, nowReadable } from '../lib/relativeDate.js';
import { AppError, ok } from '../lib/response.js';
import { requireAuth } from '../middleware/auth.js';
import { generate } from '../services/ai/index.js';
import {
  buildTodosContext,
  getUserContextInfo,
} from '../services/todoContext.js';
import type { AppEnv } from '../types/hono.js';

const greetingsSchema = z.object({
  greetings: z
    .array(
      z.object({
        style: z.string().trim().min(1).max(40),
        text: z.string().trim().min(1).max(90),
      }),
    )
    .length(20),
});

const shortcutIconSchema = z.enum([
  'bolt',
  'wand-magic-sparkles',
  'clock',
  'list-check',
  'calendar-days',
  'lightbulb',
  'square-plus',
]);

const shortcutsResponseSchema = z.object({
  shortcuts: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(60),
        prompt: z.string().trim().min(1).max(160),
        icon: shortcutIconSchema.optional().default('lightbulb'),
      }),
    )
    .max(6),
});

function hasMarkdownSyntax(text: string): boolean {
  return /(\*\*|__|`|^\s*[-*#]\s)/m.test(text);
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (match && match[1]) return match[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

const home = new Hono<AppEnv>();

home.use('*', requireAuth);

// GET /api/v1/home/greetings (cache per user per tanggal lokal; tidak dihitung ke AI_DAILY_LIMIT_PER_USER)
home.get('/greetings', async (c) => {
  const userId = c.get('userId');

  try {
    await enforceRateLimit({
      keyPrefix: 'home:greetings',
      identifier: userId,
      maxAttempts: 10,
      windowMinutes: 60,
    });

    const now = new Date();
    const { timezone, firstName } = await getUserContextInfo(userId);
    const localDate = formatLocalYmd(now, timezone);

    const cached = await sql`
      SELECT items
      FROM daily_greetings
      WHERE user_id = ${userId}::uuid
        AND local_date = ${localDate}::date
      LIMIT 1
    `;

    if (cached.length > 0 && Array.isArray(cached[0].items)) {
      return ok(c, {
        date: localDate,
        greetings: cached[0].items as GreetingItem[],
        source: 'ai' as const,
      });
    }

    try {
      const prompt = buildHomeGreetingsPrompt({
        nowReadable: nowReadable(now, timezone),
        timezone,
        dayPart: dayPart(now, timezone),
        firstName,
      });

      const aiRes = await generate({
        system: prompt,
        messages: [{ role: 'user', content: 'Buat 20 variasi sapaan hari ini.' }],
        temperature: 0.95,
        responseFormat: 'json',
        taskKind: 'greetings',
      });

      const parsedJson = JSON.parse(stripJsonFence(aiRes.text)) as unknown;
      const validated = greetingsSchema.safeParse(parsedJson);

      if (!validated.success) {
        return ok(c, {
          date: localDate,
          greetings: FALLBACK_GREETINGS,
          source: 'fallback' as const,
        });
      }

      const cleanGreetings = validated.data.greetings.map((item) => ({
        style: item.style,
        text: item.text.replace(/\s+/g, ' ').trim().slice(0, 90),
      }));

      if (cleanGreetings.some((item) => hasMarkdownSyntax(item.text))) {
        return ok(c, {
          date: localDate,
          greetings: FALLBACK_GREETINGS,
          source: 'fallback' as const,
        });
      }

      await sql`
        INSERT INTO daily_greetings (user_id, local_date, items, model)
        VALUES (
          ${userId}::uuid,
          ${localDate}::date,
          ${JSON.stringify(cleanGreetings)}::jsonb,
          ${aiRes.model}
        )
        ON CONFLICT (user_id, local_date) DO NOTHING
      `;

      return ok(c, {
        date: localDate,
        greetings: cleanGreetings,
        source: 'ai' as const,
      });
    } catch {
      // Gagal AI -> kembalikan fallback statis tanpa menyimpannya ke cache
      return ok(c, {
        date: localDate,
        greetings: FALLBACK_GREETINGS,
        source: 'fallback' as const,
      });
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[HomeGreetingsError]', err);
    return ok(c, {
      date: formatLocalYmd(new Date(), 'Asia/Jakarta'),
      greetings: FALLBACK_GREETINGS,
      source: 'fallback' as const,
    });
  }
});

// GET /api/v1/home/shortcuts (rekomendasi dinamis dari AI: jumlah bebas 0-6, boleh kosong)
home.get('/shortcuts', async (c) => {
  const userId = c.get('userId');

  try {
    await enforceRateLimit({
      keyPrefix: 'home:shortcuts',
      identifier: userId,
      maxAttempts: 30,
      windowMinutes: 60,
    });

    const now = new Date();
    const { timezone, firstName } = await getUserContextInfo(userId);
    const todos = await buildTodosContext(userId, timezone, now);

    const systemPrompt = [
      'Kamu membuat rekomendasi shortcut tombol cepat untuk layar beranda aplikasi asisten AI pribadi (FX Intelligence).',
      `Waktu saat ini: ${nowReadable(now, timezone)} (${timezone}), bagian hari: ${dayPart(now, timezone)}.`,
      `Nama pengguna: ${firstName}.`,
      `Daftar tugas pengguna saat ini (JSON):\n${JSON.stringify(todos.slice(0, 15))}`,
      '',
      'ATURAN:',
      '- Tentukan SENDIRI berapa banyak shortcut yang paling relevan saat ini (boleh 0 item alias kosong [], atau 1 sampai 6 item — tidak perlu dipaksakan penuh).',
      '- Jika daftar tugas kosong, boleh berikan 0 item atau 1-3 shortcut ringan yang relevan dengan waktu hari ini.',
      '- Jika ada tugas mendesak/terlewat/hari ini, buat shortcut yang kontekstual dengan tugas tersebut.',
      '- Setiap shortcut harus berupa kalimat siap kirim langsung ke AI saat diklik (jangan kalimat menggantung berakhiran titik dua).',
      '- Tanpa emoji, tanpa Markdown.',
      '- Nilai icon hanya boleh salah satu dari: bolt | wand-magic-sparkles | clock | list-check | calendar-days | lightbulb | square-plus.',
      '- Balas HANYA JSON valid: {"shortcuts":[{"label":"teks singkat maks 55 karakter","prompt":"perintah atau pertanyaan lengkap maks 140 karakter","icon":"..."}]}',
    ].join('\n');

    try {
      const aiRes = await generate({
        system: systemPrompt,
        messages: [{ role: 'user', content: 'Buat rekomendasi shortcut saat ini.' }],
        temperature: 0.85,
        maxOutputTokens: 500,
        responseFormat: 'json',
        taskKind: 'shortcuts',
      });

      const parsedJson = JSON.parse(stripJsonFence(aiRes.text)) as unknown;
      const validated = shortcutsResponseSchema.safeParse(parsedJson);
      if (!validated.success) {
        return ok(c, { shortcuts: [], source: 'fallback' as const });
      }

      const cleanShortcuts = validated.data.shortcuts
        .filter((s) => !hasMarkdownSyntax(s.label))
        .map((s) => ({
          label: s.label.replace(/\s+/g, ' ').trim().slice(0, 55),
          prompt: s.prompt.replace(/\s+/g, ' ').trim().slice(0, 140),
          icon: s.icon,
        }));

      return ok(c, {
        shortcuts: cleanShortcuts,
        source: 'ai' as const,
      });
    } catch {
      return ok(c, { shortcuts: [], source: 'fallback' as const });
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[HomeShortcutsError]', err);
    return ok(c, { shortcuts: [], source: 'fallback' as const });
  }
});

export default home;
