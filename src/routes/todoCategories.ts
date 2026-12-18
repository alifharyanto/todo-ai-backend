import { Hono } from 'hono';
import { z } from 'zod';
import { sql } from '../db.js';
import { fail, ok, toIsoString, validateJson, validateParam } from '../lib/response.js';
import { requireAuth } from '../middleware/auth.js';
import { ensureAndListUserCategories } from '../services/todoContext.js';
import type { AppEnv } from '../types/hono.js';

const createCategorySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Nama kategori wajib diisi.')
    .max(20, 'Nama kategori maksimal 20 karakter.'),
});

const uuidParamSchema = z.object({
  id: z.string().uuid('ID kategori harus UUID valid.'),
});

const todoCategories = new Hono<AppEnv>();

todoCategories.use('*', requireAuth);

// GET /api/v1/todo-categories (lazy-seed Kuliah, Kerja, Pribadi bila masih kosong)
todoCategories.get('/', async (c) => {
  const userId = c.get('userId');
  try {
    const categories = await ensureAndListUserCategories(userId);
    return ok(c, categories);
  } catch (err) {
    console.error('[ListTodoCategoriesError]', err);
    return fail(
      c,
      500,
      'LIST_CATEGORIES_FAILED',
      'Gagal mengambil daftar kategori.',
    );
  }
});

// POST /api/v1/todo-categories (duplikat tidak peka huruf besar-kecil -> 409)
todoCategories.post('/', validateJson(createCategorySchema), async (c) => {
  const userId = c.get('userId');
  const { name } = c.req.valid('json');

  try {
    await ensureAndListUserCategories(userId);

    const existing = await sql`
      SELECT id, name, created_at
      FROM todo_categories
      WHERE user_id = ${userId}::uuid
        AND LOWER(name) = LOWER(${name})
      LIMIT 1
    `;

    if (existing.length > 0) {
      const cat = {
        id: String(existing[0].id),
        name: String(existing[0].name),
        createdAt: toIsoString(existing[0].created_at) ?? new Date().toISOString(),
      };
      return c.json(
        {
          success: false,
          error: {
            code: 'CATEGORY_EXISTS',
            message: `Kategori "${cat.name}" sudah ada.`,
            details: { existingCategory: [cat.name] },
          },
          data: cat,
        },
        409,
      );
    }

    const created = await sql`
      INSERT INTO todo_categories (user_id, name)
      VALUES (${userId}::uuid, ${name})
      RETURNING id, name, created_at
    `;

    return ok(
      c,
      {
        id: String(created[0].id),
        name: String(created[0].name),
        createdAt: toIsoString(created[0].created_at) ?? new Date().toISOString(),
      },
      201,
    );
  } catch (err) {
    console.error('[CreateTodoCategoryError]', err);
    return fail(c, 500, 'CREATE_CATEGORY_FAILED', 'Gagal menambah kategori.');
  }
});

// DELETE /api/v1/todo-categories/:id (tidak mengubah kolom category di tabel todos)
todoCategories.delete('/:id', validateParam(uuidParamSchema), async (c) => {
  const userId = c.get('userId');
  const { id } = c.req.valid('param');

  try {
    const deleted = await sql`
      DELETE FROM todo_categories
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
      RETURNING id
    `;

    if (deleted.length === 0) {
      return fail(c, 404, 'CATEGORY_NOT_FOUND', 'Kategori tidak ditemukan.');
    }

    return ok(c, { id, deleted: true });
  } catch (err) {
    console.error('[DeleteTodoCategoryError]', err);
    return fail(c, 500, 'DELETE_CATEGORY_FAILED', 'Gagal menghapus kategori.');
  }
});

export default todoCategories;
