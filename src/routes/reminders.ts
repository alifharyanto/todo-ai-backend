import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  buildReminderTextsPrompt,
  type ReminderSlotPromptItem,
} from '../config/prompts.js';
import { sql } from '../db.js';
import { enforceRateLimit } from '../lib/rateLimit.js';
import {
  getZonedParts,
  nowReadable,
  relativeLabel,
} from '../lib/relativeDate.js';
import { AppError, fail, ok, toIsoString, validateQuery } from '../lib/response.js';
import { requireAuth } from '../middleware/auth.js';
import { generate } from '../services/ai/index.js';
import { getUserContextInfo } from '../services/todoContext.js';
import type { AppEnv } from '../types/hono.js';

const planQuerySchema = z.object({
  days: z.preprocess(
    (v) => (v === undefined || v === '' ? 7 : Number(v)),
    z.number().int().min(1).max(14),
  ),
});

const reminderTextsOutputSchema = z.object({
  items: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string().trim().min(1).max(40),
      body: z.string().trim().min(1).max(110),
    }),
  ),
});

type ReminderKind =
  | 'before_24h'
  | 'before_3h'
  | 'overdue'
  | 'digest_morning'
  | 'digest_evening';

interface PlannedSlot {
  id: string;
  cacheKey: string;
  kind: ReminderKind;
  todoId: string | null;
  todoTitle: string | null;
  relativeLabel: string;
  fireAt: Date;
  summaryTitles?: string[];
  extraCount?: number;
}

/**
 * Mengonversi tanggal + jam lokal di timezone tertentu ke objek Date UTC secara akurat.
 */
function zonedLocalToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  tz: string,
): Date {
  // Mulai dari tebakan UTC lalu koreksi offset timezone di titik tersebut
  const approxUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const p = getZonedParts(new Date(approxUtc), tz);
  const zonedAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
  const offsetMs = zonedAsUtc - approxUtc;
  return new Date(approxUtc - offsetMs);
}

/**
 * Menyesuaikan waktu ke luar jam tenang (22.00 - 06.30 lokal) dengan menggeser ke 06.30.
 */
function adjustForQuietHours(fireAt: Date, tz: string): Date {
  const p = getZonedParts(fireAt, tz);
  const mins = p.hour * 60 + p.minute;

  // 22:00 - 23:59 -> geser ke 06:30 hari berikutnya
  if (mins >= 22 * 60) {
    const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
    return zonedLocalToUtc(
      nextDay.getUTCFullYear(),
      nextDay.getUTCMonth() + 1,
      nextDay.getUTCDate(),
      6,
      30,
      tz,
    );
  }

  // 00:00 - 06:29 -> geser ke 06:30 hari yang sama
  if (mins < 6 * 60 + 30) {
    return zonedLocalToUtc(p.year, p.month, p.day, 6, 30, tz);
  }

  return fireAt;
}

function addLocalDays(year: number, month: number, day: number, delta: number) {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function ymdKey(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function buildDeterministicFallbackText(slot: PlannedSlot): {
  title: string;
  body: string;
} {
  const clip = (s: string, max: number) =>
    s.length > max ? `${s.slice(0, max - 3)}...` : s;

  if (slot.kind === 'overdue') {
    return {
      title: 'Tugas melewati tenggat',
      body: clip(`${slot.todoTitle ?? 'Tugas'} (${slot.relativeLabel}).`, 110),
    };
  }
  if (slot.kind === 'before_3h' || slot.kind === 'before_24h') {
    return {
      title: 'Pengingat tugas',
      body: clip(`${slot.todoTitle ?? 'Tugas'} jatuh tempo ${slot.relativeLabel}.`, 110),
    };
  }

  const titles = slot.summaryTitles ?? [];
  const listed = titles.slice(0, 3).join(', ');
  const extra =
    slot.extraCount && slot.extraCount > 0 ? ` dan ${slot.extraCount} lainnya` : '';
  return {
    title:
      slot.kind === 'digest_morning'
        ? 'Ringkasan tugas hari ini'
        : 'Persiapan tugas besok',
    body: clip(`${listed}${extra}.`, 110),
  };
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

const reminders = new Hono<AppEnv>();

reminders.use('*', requireAuth);

// GET /api/v1/reminders/plan?days=7
reminders.get('/plan', validateQuery(planQuerySchema), async (c) => {
  const userId = c.get('userId');
  const { days } = c.req.valid('query');

  try {
    await enforceRateLimit({
      keyPrefix: 'reminders:plan',
      identifier: userId,
      maxAttempts: 30,
      windowMinutes: 60,
    });

    const now = new Date();
    const horizonEnd = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
    const { timezone } = await getUserContextInfo(userId);

    const todoRows = await sql`
      SELECT id, title, deadline, deadline_has_time, updated_at
      FROM todos
      WHERE user_id = ${userId}::uuid
        AND status <> 'selesai'
        AND deadline IS NOT NULL
      ORDER BY deadline ASC
      LIMIT 100
    `;

    const slots: PlannedSlot[] = [];
    const tasksByLocalDate = new Map<string, string[]>();
    const overdueTitles: string[] = [];

    for (const row of todoRows) {
      const todoId = String(row.id);
      const todoTitle = String(row.title);
      const deadlineIso = toIsoString(row.deadline);
      if (!deadlineIso) continue;
      const deadline = new Date(deadlineIso);
      if (Number.isNaN(deadline.getTime())) continue;
      const hasTime = row.deadline_has_time !== false;
      const updatedAt = toIsoString(row.updated_at) ?? '';

      const dLocal = getZonedParts(deadline, timezone);
      const dYmd = ymdKey(dLocal.year, dLocal.month, dLocal.day);
      const existingList = tasksByLocalDate.get(dYmd) ?? [];
      existingList.push(todoTitle);
      tasksByLocalDate.set(dYmd, existingList);

      if (deadline.getTime() <= now.getTime()) {
        overdueTitles.push(todoTitle);
        const overdueFire = adjustForQuietHours(
          new Date(deadline.getTime() + 60 * 60 * 1000),
          timezone,
        );
        if (overdueFire.getTime() > now.getTime() && overdueFire.getTime() <= horizonEnd.getTime()) {
          slots.push({
            id: `overdue:${todoId}`,
            cacheKey: `overdue:${todoId}:${updatedAt}`,
            kind: 'overdue',
            todoId,
            todoTitle,
            relativeLabel: relativeLabel(deadline, hasTime, overdueFire, timezone),
            fireAt: overdueFire,
          });
        }
        continue;
      }

      // before_24h
      let raw24h: Date;
      if (hasTime) {
        raw24h = new Date(deadline.getTime() - 24 * 60 * 60 * 1000);
      } else {
        const prevDay = addLocalDays(dLocal.year, dLocal.month, dLocal.day, -1);
        raw24h = zonedLocalToUtc(prevDay.year, prevDay.month, prevDay.day, 18, 0, timezone);
      }
      const fire24h = adjustForQuietHours(raw24h, timezone);
      if (
        fire24h.getTime() > now.getTime() &&
        fire24h.getTime() < deadline.getTime() &&
        fire24h.getTime() <= horizonEnd.getTime()
      ) {
        slots.push({
          id: `before_24h:${todoId}`,
          cacheKey: `before_24h:${todoId}:${updatedAt}`,
          kind: 'before_24h',
          todoId,
          todoTitle,
          relativeLabel: relativeLabel(deadline, hasTime, fire24h, timezone),
          fireAt: fire24h,
        });
      }

      // before_3h (hanya untuk tugas yang punya jam)
      if (hasTime) {
        const raw3h = new Date(deadline.getTime() - 3 * 60 * 60 * 1000);
        const fire3h = adjustForQuietHours(raw3h, timezone);
        if (
          fire3h.getTime() > now.getTime() &&
          fire3h.getTime() < deadline.getTime() &&
          fire3h.getTime() <= horizonEnd.getTime()
        ) {
          slots.push({
            id: `before_3h:${todoId}`,
            cacheKey: `before_3h:${todoId}:${updatedAt}`,
            kind: 'before_3h',
            todoId,
            todoTitle,
            relativeLabel: relativeLabel(deadline, hasTime, fire3h, timezone),
            fireAt: fire3h,
          });
        }
      }
    }

    // Digest pagi (07:30) dan malam (20:00) per hari selama rentang days
    const nowLocal = getZonedParts(now, timezone);
    for (let d = 0; d < days; d += 1) {
      const targetDay = addLocalDays(nowLocal.year, nowLocal.month, nowLocal.day, d);
      const targetYmd = ymdKey(targetDay.year, targetDay.month, targetDay.day);

      // Digest pagi: tugas yang jatuh tempo hari itu (+ overdue di hari ke-0)
      const morningTitles = [
        ...(d === 0 ? overdueTitles : []),
        ...(tasksByLocalDate.get(targetYmd) ?? []),
      ];
      if (morningTitles.length > 0) {
        const fireMorning = zonedLocalToUtc(
          targetDay.year,
          targetDay.month,
          targetDay.day,
          7,
          30,
          timezone,
        );
        if (fireMorning.getTime() > now.getTime()) {
          const digestHash = crypto
            .createHash('sha1')
            .update(morningTitles.join('|'))
            .digest('hex')
            .slice(0, 12);
          slots.push({
            id: `digest_morning:${targetYmd}`,
            cacheKey: `digest_morning:${targetYmd}:${digestHash}`,
            kind: 'digest_morning',
            todoId: null,
            todoTitle: null,
            relativeLabel: d === 0 ? 'HARI INI' : 'BESOK',
            fireAt: fireMorning,
            summaryTitles: morningTitles.slice(0, 3),
            extraCount: Math.max(0, morningTitles.length - 3),
          });
        }
      }

      // Digest malam: tugas yang jatuh tempo besok (persiapan malam hari jam 20:00)
      const nextDay = addLocalDays(nowLocal.year, nowLocal.month, nowLocal.day, d + 1);
      const nextYmd = ymdKey(nextDay.year, nextDay.month, nextDay.day);
      const eveningTitles = tasksByLocalDate.get(nextYmd) ?? [];
      if (eveningTitles.length > 0) {
        const fireEvening = zonedLocalToUtc(
          targetDay.year,
          targetDay.month,
          targetDay.day,
          20,
          0,
          timezone,
        );
        if (fireEvening.getTime() > now.getTime()) {
          const digestHash = crypto
            .createHash('sha1')
            .update(eveningTitles.join('|'))
            .digest('hex')
            .slice(0, 12);
          slots.push({
            id: `digest_evening:${targetYmd}`,
            cacheKey: `digest_evening:${targetYmd}:${digestHash}`,
            kind: 'digest_evening',
            todoId: null,
            todoTitle: null,
            relativeLabel: 'BESOK',
            fireAt: fireEvening,
            summaryTitles: eveningTitles.slice(0, 3),
            extraCount: Math.max(0, eveningTitles.length - 3),
          });
        }
      }
    }

    // Urutkan berdasarkan waktu terdekat & batasi maks 60 item
    const sortedSlots = slots
      .sort((a, b) => a.fireAt.getTime() - b.fireAt.getTime())
      .slice(0, 60);

    if (sortedSlots.length === 0) {
      return ok(c, { items: [] });
    }

    // Cek cache reminder_texts
    const cacheKeys = sortedSlots.map((s) => s.cacheKey);
    const cachedRows = await sql`
      SELECT cache_key, title, body
      FROM reminder_texts
      WHERE user_id = ${userId}::uuid
        AND cache_key = ANY(${cacheKeys}::text[])
    `;
    const cachedMap = new Map<string, { title: string; body: string }>(
      cachedRows.map((r) => [
        String(r.cache_key),
        { title: String(r.title), body: String(r.body) },
      ]),
    );

    const missingSlots = sortedSlots.filter((s) => !cachedMap.has(s.cacheKey));

    if (missingSlots.length > 0) {
      try {
        const promptSlots: ReminderSlotPromptItem[] = missingSlots.map((s) => ({
          id: s.id,
          kind: s.kind,
          todoTitle: s.todoTitle,
          relativeLabel: s.relativeLabel,
          ...(s.summaryTitles ? { summaryTitles: s.summaryTitles } : {}),
          ...(s.extraCount !== undefined ? { extraCount: s.extraCount } : {}),
        }));

        const aiRes = await generate({
          system: buildReminderTextsPrompt({
            nowReadable: nowReadable(now, timezone),
            timezone,
            slots: promptSlots,
          }),
          messages: [
            {
              role: 'user',
              content: 'Tuliskan title dan body notifikasi untuk daftar slot tersebut.',
            },
          ],
          temperature: 0.7,
          responseFormat: 'json',
          taskKind: 'reminders',
        });

        const parsedJson = JSON.parse(stripJsonFence(aiRes.text)) as unknown;
        const validated = reminderTextsOutputSchema.safeParse(parsedJson);

        if (validated.success) {
          const byId = new Map(
            validated.data.items.map((item) => [item.id, item]),
          );
          for (const slot of missingSlots) {
            const generatedText = byId.get(slot.id);
            if (!generatedText) continue;

            cachedMap.set(slot.cacheKey, {
              title: generatedText.title,
              body: generatedText.body,
            });

            await sql`
              INSERT INTO reminder_texts (user_id, cache_key, title, body)
              VALUES (
                ${userId}::uuid,
                ${slot.cacheKey},
                ${generatedText.title},
                ${generatedText.body}
              )
              ON CONFLICT (user_id, cache_key) DO NOTHING
            `;
          }
        }
      } catch {
        // Jika AI gagal, tetap lanjutkan dengan template teks tetap di bawah
      }
    }

    // Hapus cache lebih tua dari 14 hari secara oportunistik
    if (Math.random() < 0.1) {
      void sql`
        DELETE FROM reminder_texts
        WHERE created_at < NOW() - INTERVAL '14 days'
      `.catch(() => {});
    }

    const items = sortedSlots.map((slot) => {
      const text = cachedMap.get(slot.cacheKey) ?? buildDeterministicFallbackText(slot);
      return {
        id: slot.id,
        kind: slot.kind,
        todoId: slot.todoId,
        fireAt: slot.fireAt.toISOString(),
        title: text.title,
        body: text.body,
      };
    });

    return ok(c, { items });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[RemindersPlanError]', err);
    return fail(c, 500, 'REMINDERS_PLAN_FAILED', 'Gagal menyusun rencana pengingat.');
  }
});

export default reminders;
