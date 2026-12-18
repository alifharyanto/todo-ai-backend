import { Hono } from 'hono';
import { z } from 'zod';
import {
  buildTodoAnalyzePrompt,
  buildTodoExtractPrompt,
} from '../config/prompts.js';
import { sql } from '../db.js';
import { nowReadable } from '../lib/relativeDate.js';
import {
  AppError,
  fail,
  ok,
  toIsoString,
  validateJson,
  validateParam,
  validateQuery,
} from '../lib/response.js';
import { requireAuth } from '../middleware/auth.js';
import { enforceDailyAiLimit, generate } from '../services/ai/index.js';
import {
  buildTodosContext,
  ensureAndListUserCategories,
  getUserContextInfo,
} from '../services/todoContext.js';
import type { AppEnv } from '../types/hono.js';

const todoStatusSchema = z.enum(['belum', 'proses', 'selesai']);
const todoTabSchema = z.enum(['semua', 'hari_ini', 'selesai']);

const uuidParamSchema = z.object({
  id: z.string().uuid('ID todo harus berupa UUID yang valid.'),
});

const listTodosQuerySchema = z.object({
  status: todoStatusSchema.optional(),
  category: z.string().trim().min(1).max(30).optional(),
  q: z.string().trim().max(120).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  tab: todoTabSchema.optional().default('semua'),
  limit: z.preprocess(
    (v) => (v === undefined || v === '' ? 50 : Number(v)),
    z.number().int().min(1).max(100),
  ),
  offset: z.preprocess(
    (v) => (v === undefined || v === '' ? 0 : Number(v)),
    z.number().int().min(0).max(10000),
  ),
  cursor: z.string().datetime({ offset: true }).optional(),
});

const createTodoItemSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, 'Judul tugas wajib diisi.')
    .max(200, 'Judul tugas maksimal 200 karakter.'),
  description: z.string().trim().max(2000).nullable().optional(),
  deadline: z
    .string()
    .datetime({ offset: true, message: 'Format deadline harus ISO 8601.' })
    .nullable()
    .optional(),
  deadlineHasTime: z.boolean().optional().default(true),
  category: z.string().trim().min(1).max(30).optional().default('Pribadi'),
  estimatedMinutes: z
    .number()
    .int()
    .positive('Estimasi menit harus lebih dari 0.')
    .max(1440)
    .nullable()
    .optional(),
  status: todoStatusSchema.optional().default('belum'),
  priorityScore: z.number().int().min(0).max(10000).nullable().optional(),
});

const updateTodoSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    deadline: z.string().datetime({ offset: true }).nullable().optional(),
    deadlineHasTime: z.boolean().optional(),
    category: z.string().trim().min(1).max(30).optional(),
    estimatedMinutes: z.number().int().positive().max(1440).nullable().optional(),
    status: todoStatusSchema.optional(),
    priorityScore: z.number().int().min(0).max(10000).nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'Minimal satu field harus diisi untuk diperbarui.',
  });

const bulkCreateSchema = z.object({
  todos: z
    .array(createTodoItemSchema)
    .min(1, 'Minimal 1 todo harus dikirim.')
    .max(20, 'Maksimal 20 todo per permintaan bulk.'),
});

const extractSchema = z.object({
  text: z
    .string()
    .trim()
    .min(3, 'Teks minimal 3 karakter.')
    .max(4000, 'Teks maksimal 4000 karakter.'),
});

const analyzeSchema = z.object({
  todoIds: z.array(z.string().uuid('ID todo harus UUID valid.')).max(50).optional(),
  apply: z.boolean().optional().default(false),
});

const extractOutputSchema = z.object({
  todos: z.array(
    z.object({
      title: z.string().trim().min(1).max(120),
      description: z.string().nullable().optional().default(null),
      deadline: z.string().nullable().optional().default(null),
      deadlineHasTime: z.boolean().optional().default(true),
      category: z.string().trim().min(1).max(30).optional().default('Pribadi'),
      estimatedMinutes: z.number().int().positive().nullable().optional().default(null),
    }),
  ),
});

const analyzeOutputSchema = z.object({
  ordered: z.array(
    z.object({
      todoId: z.string().uuid(),
      rank: z.number().int().positive(),
      priority: z.enum(['tinggi', 'sedang', 'rendah']),
      reason: z.string().trim().min(1),
      suggestedSlot: z
        .object({
          start: z.string().trim().min(1),
          end: z.string().trim().min(1),
        })
        .nullable(),
    }),
  ),
  overdue: z.array(z.string().uuid()),
  encouragement: z.string().trim().min(1),
});

interface DbTodoRow {
  id: string;
  user_id: string;
  title: string;
  description: string | null;
  deadline: string | null;
  deadline_has_time: boolean;
  category: string;
  estimated_minutes: number | null;
  status: 'belum' | 'proses' | 'selesai';
  priority_score: number | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

function serializeTodo(row: DbTodoRow) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    deadline: toIsoString(row.deadline),
    deadlineHasTime: row.deadline_has_time !== false,
    category: row.category,
    estimatedMinutes: row.estimated_minutes,
    status: row.status,
    priorityScore: row.priority_score,
    completedAt: toIsoString(row.completed_at),
    createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
  };
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

const todos = new Hono<AppEnv>();

todos.use('*', requireAuth);

// GET /api/v1/todos
todos.get('/', validateQuery(listTodosQuerySchema), async (c) => {
  const userId = c.get('userId');
  const q = c.req.valid('query');

  try {
    const { timezone } = await getUserContextInfo(userId);
    const effectiveStatus = q.tab === 'selesai' ? 'selesai' : (q.status ?? null);
    const onlyTodayOrOverdue = q.tab === 'hari_ini';
    const searchPattern = q.q ? `%${q.q}%` : null;

    const countRows = await sql`
      SELECT COUNT(*)::int AS total
      FROM todos
      WHERE user_id = ${userId}::uuid
        AND (${effectiveStatus}::text IS NULL OR status = ${effectiveStatus})
        AND (${q.category ?? null}::text IS NULL OR LOWER(category) = LOWER(${q.category ?? ''}))
        AND (${searchPattern}::text IS NULL OR title ILIKE ${searchPattern} OR COALESCE(description, '') ILIKE ${searchPattern})
        AND (${q.from ?? null}::timestamptz IS NULL OR deadline >= ${q.from ?? null}::timestamptz)
        AND (${q.to ?? null}::timestamptz IS NULL OR deadline <= ${q.to ?? null}::timestamptz)
        AND (
          ${onlyTodayOrOverdue}::boolean = FALSE
          OR (
            status <> 'selesai'
            AND deadline IS NOT NULL
            AND (deadline AT TIME ZONE ${timezone})::date <= (NOW() AT TIME ZONE ${timezone})::date
          )
        )
    `;

    const rows = await sql`
      SELECT id, user_id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at, created_at, updated_at
      FROM todos
      WHERE user_id = ${userId}::uuid
        AND (${effectiveStatus}::text IS NULL OR status = ${effectiveStatus})
        AND (${q.category ?? null}::text IS NULL OR LOWER(category) = LOWER(${q.category ?? ''}))
        AND (${searchPattern}::text IS NULL OR title ILIKE ${searchPattern} OR COALESCE(description, '') ILIKE ${searchPattern})
        AND (${q.from ?? null}::timestamptz IS NULL OR deadline >= ${q.from ?? null}::timestamptz)
        AND (${q.to ?? null}::timestamptz IS NULL OR deadline <= ${q.to ?? null}::timestamptz)
        AND (${q.cursor ?? null}::timestamptz IS NULL OR created_at < ${q.cursor ?? null}::timestamptz)
        AND (
          ${onlyTodayOrOverdue}::boolean = FALSE
          OR (
            status <> 'selesai'
            AND deadline IS NOT NULL
            AND (deadline AT TIME ZONE ${timezone})::date <= (NOW() AT TIME ZONE ${timezone})::date
          )
        )
      ORDER BY
        CASE WHEN status = 'selesai' THEN 1 ELSE 0 END ASC,
        priority_score DESC NULLS LAST,
        deadline ASC NULLS LAST,
        created_at DESC
      LIMIT ${q.limit}
      OFFSET ${q.cursor ? 0 : q.offset}
    `;

    const items = (rows as DbTodoRow[]).map(serializeTodo);
    const total = Number(countRows[0]?.total ?? items.length);
    const nextCursor = items.length === q.limit ? items[items.length - 1]?.createdAt ?? null : null;

    return ok(c, items, 200, {
      total,
      limit: q.limit,
      offset: q.offset,
      nextCursor,
    });
  } catch (err) {
    console.error('[ListTodosError]', err);
    return fail(c, 500, 'LIST_TODOS_FAILED', 'Gagal mengambil daftar tugas.');
  }
});

// POST /api/v1/todos
todos.post('/', validateJson(createTodoItemSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');
  const completedAt = body.status === 'selesai' ? new Date().toISOString() : null;
  const deadlineHasTime = body.deadline ? body.deadlineHasTime : false;

  try {
    const rows = await sql`
      INSERT INTO todos (
        user_id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at
      )
      VALUES (
        ${userId}::uuid,
        ${body.title},
        ${body.description ?? null},
        ${body.deadline ?? null}::timestamptz,
        ${deadlineHasTime},
        ${body.category},
        ${body.estimatedMinutes ?? null},
        ${body.status},
        ${body.priorityScore ?? null},
        ${completedAt}::timestamptz
      )
      RETURNING id, user_id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at, created_at, updated_at
    `;

    return ok(c, serializeTodo(rows[0] as DbTodoRow), 201);
  } catch (err) {
    console.error('[CreateTodoError]', err);
    return fail(c, 500, 'CREATE_TODO_FAILED', 'Gagal membuat tugas baru.');
  }
});

// POST /api/v1/todos/bulk (maks 20 item)
todos.post('/bulk', validateJson(bulkCreateSchema), async (c) => {
  const userId = c.get('userId');
  const { todos: items } = c.req.valid('json');

  try {
    const created: ReturnType<typeof serializeTodo>[] = [];
    for (const item of items) {
      const completedAt = item.status === 'selesai' ? new Date().toISOString() : null;
      const deadlineHasTime = item.deadline ? item.deadlineHasTime : false;
      const rows = await sql`
        INSERT INTO todos (
          user_id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at
        )
        VALUES (
          ${userId}::uuid,
          ${item.title},
          ${item.description ?? null},
          ${item.deadline ?? null}::timestamptz,
          ${deadlineHasTime},
          ${item.category},
          ${item.estimatedMinutes ?? null},
          ${item.status},
          ${item.priorityScore ?? null},
          ${completedAt}::timestamptz
        )
        RETURNING id, user_id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at, created_at, updated_at
      `;
      created.push(serializeTodo(rows[0] as DbTodoRow));
    }

    return ok(c, created, 201);
  } catch (err) {
    console.error('[BulkCreateTodoError]', err);
    return fail(c, 500, 'BULK_CREATE_TODO_FAILED', 'Gagal menyimpan daftar tugas.');
  }
});

// POST /api/v1/todos/extract
todos.post('/extract', validateJson(extractSchema), async (c) => {
  const userId = c.get('userId');
  const { text } = c.req.valid('json');

  try {
    await enforceDailyAiLimit(userId);
    const now = new Date();
    const [{ timezone }, categories] = await Promise.all([
      getUserContextInfo(userId),
      ensureAndListUserCategories(userId),
    ]);

    const systemPrompt = buildTodoExtractPrompt({
      nowIso: now.toISOString(),
      nowReadable: nowReadable(now, timezone),
      timezone,
      categories: categories.map((cat) => cat.name),
    });

    const firstAttempt = await generate({
      system: systemPrompt,
      messages: [{ role: 'user', content: text }],
      responseFormat: 'json',
      temperature: 0.2,
      taskKind: 'extract',
    });

    const tryParse = (rawText: string) => {
      try {
        const parsedJson = JSON.parse(stripJsonCodeFence(rawText)) as unknown;
        return extractOutputSchema.safeParse(parsedJson);
      } catch {
        return null;
      }
    };

    let result = tryParse(firstAttempt.text);
    let finalOutput = firstAttempt;

    if (!result || !result.success) {
      const retryAttempt = await generate({
        system: systemPrompt,
        messages: [
          { role: 'user', content: text },
          { role: 'assistant', content: firstAttempt.text },
          {
            role: 'user',
            content:
              'Output sebelumnya bukan JSON valid sesuai skema. Perbaiki dan balas HANYA JSON valid dengan root key "todos".',
          },
        ],
        responseFormat: 'json',
        temperature: 0.1,
        taskKind: 'extract',
      });
      finalOutput = retryAttempt;
      result = tryParse(retryAttempt.text);
    }

    if (!result || !result.success) {
      return fail(
        c,
        502,
        'AI_BAD_OUTPUT',
        'AI mengembalikan format data yang tidak valid saat mengekstrak tugas.',
      );
    }

    return ok(c, {
      drafts: result.data.todos.map((d) => ({
        ...d,
        deadlineHasTime: d.deadline ? d.deadlineHasTime : false,
      })),
      model: finalOutput.model,
      usage: finalOutput.usage,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[TodoExtractError]', err);
    return fail(c, 500, 'TODO_EXTRACT_FAILED', 'Gagal mengekstrak daftar tugas.');
  }
});

// POST /api/v1/todos/analyze (memakai buildTodosContext dengan label relatif & overdue)
todos.post('/analyze', validateJson(analyzeSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');

  try {
    await enforceDailyAiLimit(userId);
    const now = new Date();
    const { timezone } = await getUserContextInfo(userId);

    const allContextTodos = await buildTodosContext(userId, timezone, now);
    const unfinishedContext = allContextTodos.filter((t) => t.status !== 'selesai');

    let selectedContext = unfinishedContext;
    if (body.todoIds && body.todoIds.length > 0) {
      const uniqueIds = Array.from(new Set(body.todoIds));
      const mapById = new Map(unfinishedContext.map((t) => [t.id, t]));
      selectedContext = uniqueIds
        .map((id) => mapById.get(id))
        .filter((item): item is NonNullable<typeof item> => Boolean(item));

      if (selectedContext.length !== uniqueIds.length) {
        return fail(
          c,
          404,
          'TODO_NOT_FOUND',
          'Sebagian todo yang dipilih tidak ditemukan atau sudah selesai.',
        );
      }
    }

    if (selectedContext.length === 0) {
      return ok(c, {
        ordered: [],
        overdue: [],
        encouragement:
          'Belum ada tugas aktif untuk dianalisis. Santai sejenak atau tambah tugas baru.',
        applied: false,
      });
    }

    const validIds = new Set(selectedContext.map((t) => t.id));
    const systemPrompt = buildTodoAnalyzePrompt({
      todos: selectedContext,
      nowIso: now.toISOString(),
      nowReadable: nowReadable(now, timezone),
      timezone,
    });
    const userPayload = JSON.stringify({ todos: selectedContext });

    const tryValidateAnalyze = (rawText: string) => {
      try {
        const parsedJson = JSON.parse(stripJsonCodeFence(rawText)) as unknown;
        const parsed = analyzeOutputSchema.safeParse(parsedJson);
        if (!parsed.success) return null;

        const allOrderedValid = parsed.data.ordered.every((item) =>
          validIds.has(item.todoId),
        );
        const allOverdueValid = parsed.data.overdue.every((id) => validIds.has(id));
        if (!allOrderedValid || !allOverdueValid) return null;

        return parsed.data;
      } catch {
        return null;
      }
    };

    const firstAttempt = await generate({
      system: systemPrompt,
      messages: [{ role: 'user', content: userPayload }],
      responseFormat: 'json',
      temperature: 0.2,
      taskKind: 'analyze',
    });

    let validated = tryValidateAnalyze(firstAttempt.text);
    let finalOutput = firstAttempt;

    if (!validated) {
      const retryAttempt = await generate({
        system: systemPrompt,
        messages: [
          { role: 'user', content: userPayload },
          { role: 'assistant', content: firstAttempt.text },
          {
            role: 'user',
            content:
              'Output sebelumnya tidak valid. Balas HANYA dengan JSON valid sesuai skema {ordered, overdue, encouragement} dan gunakan todoId persis dari input.',
          },
        ],
        responseFormat: 'json',
        temperature: 0.1,
        taskKind: 'analyze',
      });
      finalOutput = retryAttempt;
      validated = tryValidateAnalyze(retryAttempt.text);
    }

    if (!validated) {
      return fail(
        c,
        502,
        'AI_BAD_OUTPUT',
        'AI gagal menghasilkan analisis prioritas dalam format JSON yang valid.',
      );
    }

    if (body.apply) {
      for (const item of validated.ordered) {
        const score = Math.max(1, 1000 - item.rank * 10);
        await sql`
          UPDATE todos
          SET priority_score = ${score}, updated_at = NOW()
          WHERE id = ${item.todoId}::uuid
            AND user_id = ${userId}::uuid
        `;
      }
    }

    return ok(c, {
      ...validated,
      applied: body.apply,
      model: finalOutput.model,
      usage: finalOutput.usage,
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[TodoAnalyzeError]', err);
    return fail(c, 500, 'TODO_ANALYZE_FAILED', 'Gagal menganalisis prioritas tugas.');
  }
});

// GET /api/v1/todos/:id
todos.get('/:id', validateParam(uuidParamSchema), async (c) => {
  const userId = c.get('userId');
  const { id } = c.req.valid('param');

  try {
    const rows = await sql`
      SELECT id, user_id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at, created_at, updated_at
      FROM todos
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
      LIMIT 1
    `;

    if (rows.length === 0) {
      return fail(c, 404, 'TODO_NOT_FOUND', 'Tugas tidak ditemukan.');
    }

    return ok(c, serializeTodo(rows[0] as DbTodoRow));
  } catch (err) {
    console.error('[GetTodoError]', err);
    return fail(c, 500, 'GET_TODO_FAILED', 'Gagal mengambil detail tugas.');
  }
});

// PATCH /api/v1/todos/:id
todos.patch(
  '/:id',
  validateParam(uuidParamSchema),
  validateJson(updateTodoSchema),
  async (c) => {
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    try {
      const existing = await sql`
        SELECT id, user_id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at, created_at, updated_at
        FROM todos
        WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
        LIMIT 1
      `;

      if (existing.length === 0) {
        return fail(c, 404, 'TODO_NOT_FOUND', 'Tugas tidak ditemukan.');
      }

      const current = existing[0] as DbTodoRow;
      const nextStatus = body.status ?? current.status;
      const nextCompletedAt =
        body.status === undefined
          ? current.completed_at
          : nextStatus === 'selesai'
            ? (current.completed_at ?? new Date().toISOString())
            : null;
      const nextDeadline =
        body.deadline !== undefined ? body.deadline : current.deadline;
      const nextDeadlineHasTime =
        nextDeadline === null
          ? false
          : body.deadlineHasTime !== undefined
            ? body.deadlineHasTime
            : current.deadline_has_time;

      const updated = await sql`
        UPDATE todos
        SET
          title = ${body.title ?? current.title},
          description = ${body.description !== undefined ? body.description : current.description},
          deadline = ${nextDeadline}::timestamptz,
          deadline_has_time = ${nextDeadlineHasTime},
          category = ${body.category ?? current.category},
          estimated_minutes = ${body.estimatedMinutes !== undefined ? body.estimatedMinutes : current.estimated_minutes},
          status = ${nextStatus},
          priority_score = ${body.priorityScore !== undefined ? body.priorityScore : current.priority_score},
          completed_at = ${nextCompletedAt}::timestamptz,
          updated_at = NOW()
        WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
        RETURNING id, user_id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at, created_at, updated_at
      `;

      return ok(c, serializeTodo(updated[0] as DbTodoRow));
    } catch (err) {
      console.error('[UpdateTodoError]', err);
      return fail(c, 500, 'UPDATE_TODO_FAILED', 'Gagal memperbarui tugas.');
    }
  },
);

// PATCH /api/v1/todos/:id/toggle
todos.patch('/:id/toggle', validateParam(uuidParamSchema), async (c) => {
  const userId = c.get('userId');
  const { id } = c.req.valid('param');

  try {
    const updated = await sql`
      UPDATE todos
      SET
        status = CASE WHEN status = 'selesai' THEN 'belum' ELSE 'selesai' END,
        completed_at = CASE WHEN status = 'selesai' THEN NULL ELSE NOW() END,
        updated_at = NOW()
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
      RETURNING id, user_id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at, created_at, updated_at
    `;

    if (updated.length === 0) {
      return fail(c, 404, 'TODO_NOT_FOUND', 'Tugas tidak ditemukan.');
    }

    return ok(c, serializeTodo(updated[0] as DbTodoRow));
  } catch (err) {
    console.error('[ToggleTodoError]', err);
    return fail(c, 500, 'TOGGLE_TODO_FAILED', 'Gagal mengubah status tugas.');
  }
});

// DELETE /api/v1/todos/:id
todos.delete('/:id', validateParam(uuidParamSchema), async (c) => {
  const userId = c.get('userId');
  const { id } = c.req.valid('param');

  try {
    const deleted = await sql`
      DELETE FROM todos
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
      RETURNING id
    `;

    if (deleted.length === 0) {
      return fail(c, 404, 'TODO_NOT_FOUND', 'Tugas tidak ditemukan.');
    }

    return ok(c, { id, deleted: true });
  } catch (err) {
    console.error('[DeleteTodoError]', err);
    return fail(c, 500, 'DELETE_TODO_FAILED', 'Gagal menghapus tugas.');
  }
});

export default todos;
