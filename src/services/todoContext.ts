import type { TodoPromptContextItem } from '../config/prompts.js';
import { sql } from '../db.js';
import { toIsoString } from '../lib/response.js';
import {
  daysUntil,
  formatDeadlineLocal,
  hoursUntil,
  isOverdue,
  relativeLabel,
} from '../lib/relativeDate.js';

export const DEFAULT_TODO_CATEGORIES = ['Kuliah', 'Kerja', 'Pribadi'] as const;

export type AiLanguageStyle = 'seimbang' | 'formal' | 'santai' | 'ringkas' | 'suportif';
export type AiEmojiLevel = 'tidak_ada' | 'sedikit' | 'banyak';

export interface AiPersonalization {
  aiName: string;
  languageStyle: AiLanguageStyle;
  emojiLevel: AiEmojiLevel;
  customPrompt: string;
  importedMemory: string;
}

export const DEFAULT_AI_PERSONALIZATION: AiPersonalization = {
  aiName: 'FX Intelligence',
  languageStyle: 'seimbang',
  emojiLevel: 'tidak_ada',
  customPrompt: '',
  importedMemory: '',
};

export function normalizeAiPersonalization(raw: unknown): AiPersonalization {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_AI_PERSONALIZATION };
  }
  const obj = raw as Record<string, unknown>;
  const aiName =
    typeof obj.aiName === 'string' && obj.aiName.trim().length > 0
      ? obj.aiName.trim().slice(0, 40)
      : DEFAULT_AI_PERSONALIZATION.aiName;
  const languageStyle: AiLanguageStyle =
    obj.languageStyle === 'formal' ||
    obj.languageStyle === 'santai' ||
    obj.languageStyle === 'ringkas' ||
    obj.languageStyle === 'suportif' ||
    obj.languageStyle === 'seimbang'
      ? obj.languageStyle
      : DEFAULT_AI_PERSONALIZATION.languageStyle;
  const emojiLevel: AiEmojiLevel =
    obj.emojiLevel === 'tidak_ada' ||
    obj.emojiLevel === 'sedikit' ||
    obj.emojiLevel === 'banyak'
      ? obj.emojiLevel
      : DEFAULT_AI_PERSONALIZATION.emojiLevel;
  const customPrompt =
    typeof obj.customPrompt === 'string' ? obj.customPrompt.trim().slice(0, 1500) : '';
  const importedMemory =
    typeof obj.importedMemory === 'string' ? obj.importedMemory.trim().slice(0, 4000) : '';

  return {
    aiName,
    languageStyle,
    emojiLevel,
    customPrompt,
    importedMemory,
  };
}

export interface UserContextInfo {
  timezone: string;
  firstName: string;
  aiPersonalization: AiPersonalization;
}

export async function getUserContextInfo(userId: string): Promise<UserContextInfo> {
  const rows = await sql`
    SELECT full_name, timezone, ai_preferences
    FROM users
    WHERE id = ${userId}::uuid
    LIMIT 1
  `;

  const fullName = String(rows[0]?.full_name ?? 'Teman').trim();
  const firstName = fullName.split(/\s+/)[0] || 'Teman';
  const timezone = String(rows[0]?.timezone ?? 'Asia/Jakarta');
  const aiPersonalization = normalizeAiPersonalization(rows[0]?.ai_preferences);
  return { timezone, firstName, aiPersonalization };
}

/**
 * Mengambil kategori todo milik user (lazy-seed Kuliah, Kerja, Pribadi bila masih kosong).
 */
export async function ensureAndListUserCategories(userId: string): Promise<
  Array<{ id: string; name: string; createdAt: string }>
> {
  let rows = await sql`
    SELECT id, name, created_at
    FROM todo_categories
    WHERE user_id = ${userId}::uuid
    ORDER BY created_at ASC, name ASC
  `;

  if (rows.length === 0) {
    for (const defaultName of DEFAULT_TODO_CATEGORIES) {
      await sql`
        INSERT INTO todo_categories (user_id, name)
        VALUES (${userId}::uuid, ${defaultName})
        ON CONFLICT (user_id, LOWER(name)) DO NOTHING
      `;
    }
    rows = await sql`
      SELECT id, name, created_at
      FROM todo_categories
      WHERE user_id = ${userId}::uuid
      ORDER BY created_at ASC, name ASC
    `;
  }

  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    createdAt: toIsoString(r.created_at) ?? new Date().toISOString(),
  }));
}

/**
 * Membangun konteks todosJson untuk AI:
 * - Maksimal 50 todo aktif
 * - Ditambah maksimal 10 todo selesai dalam 7 hari terakhir
 * - Dilengkapi field relative, daysUntil, hoursUntil, overdue, dan deadlineLocal.
 */
export async function buildTodosContext(
  userId: string,
  timezone?: string,
  now: Date = new Date(),
): Promise<TodoPromptContextItem[]> {
  const tz = timezone ?? (await getUserContextInfo(userId)).timezone;

  const activeRows = await sql`
    SELECT id, title, description, deadline, deadline_has_time, category, status
    FROM todos
    WHERE user_id = ${userId}::uuid
      AND status <> 'selesai'
    ORDER BY priority_score DESC NULLS LAST, deadline ASC NULLS LAST, created_at DESC
    LIMIT 50
  `;

  const doneRows = await sql`
    SELECT id, title, description, deadline, deadline_has_time, category, status
    FROM todos
    WHERE user_id = ${userId}::uuid
      AND status = 'selesai'
      AND COALESCE(completed_at, updated_at) >= NOW() - INTERVAL '7 days'
    ORDER BY COALESCE(completed_at, updated_at) DESC
    LIMIT 10
  `;

  const combined = [...activeRows, ...doneRows];

  return combined.map((row) => {
    const deadline = toIsoString(row.deadline);
    const hasTime = row.deadline_has_time !== false;
    return {
      id: String(row.id),
      title: String(row.title),
      description: row.description ? String(row.description) : null,
      category: String(row.category),
      status: String(row.status),
      deadlineLocal: formatDeadlineLocal(deadline, hasTime, tz),
      deadlineHasTime: hasTime,
      relative: relativeLabel(deadline, hasTime, now, tz),
      daysUntil: daysUntil(deadline, now, tz),
      hoursUntil: hoursUntil(deadline, now),
      overdue: row.status === 'selesai' ? false : isOverdue(deadline, hasTime, now, tz),
    };
  });
}
