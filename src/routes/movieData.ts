import { Hono } from 'hono';
import { z } from 'zod';
import { sql } from '../db.js';
import { fail, ok, validateJson } from '../lib/response.js';
import { requireAuth } from '../middleware/auth.js';
import { generatePersonalizedShelfPlan } from '../services/moviePersonalizationAi.js';
import type { AppEnv } from '../types/hono.js';

const mediaTypeSchema = z.enum(['movie', 'tv', 'anime']);

const watchlistPutSchema = z.object({
  mediaType: mediaTypeSchema,
  id: z.number().int().positive(),
  item: z.record(z.string(), z.unknown()),
});

const ratingPutSchema = z.object({
  mediaType: mediaTypeSchema,
  id: z.number().int().positive(),
  rating: z.enum(['dislike', 'like', 'love']).nullable(),
});

const progressSyncSchema = z.object({
  progressMap: z.record(z.string(), z.record(z.string(), z.unknown())),
});

const settingsPutSchema = z.object({
  language: z.enum(['id', 'en']).optional(),
  theme: z.enum(['dark', 'light']).optional(),
  heroAutoRotate: z.boolean().optional(),
});

const curatePersonalizationSchema = z.object({
  selectedGenres: z
    .array(
      z.object({
        id: z.string().min(1).max(60),
        label: z.string().min(1).max(60),
        mediaType: z.enum(['movie', 'tv', 'mixed']).optional(),
        genreIds: z.array(z.number().int().positive()).max(5).optional(),
        originCountry: z.string().max(20).optional(),
      }),
    )
    .min(1, 'Pilih minimal 1 genre favorit.')
    .max(14, 'Maksimal 14 genre favorit.'),
  regions: z.array(z.string().max(12)).max(6).optional(),
  format: z.enum(['movie', 'tv', 'both']).optional(),
  lang: z.enum(['id', 'en']).optional(),
});

const movieData = new Hono<AppEnv>();

movieData.use('*', requireAuth);

// GET /api/v1/movies/me/sync — Ambil seluruh riwayat tontonan, watchlist, dan suka/rating milik akun
movieData.get('/sync', async (c) => {
  const userId = c.get('userId');

  try {
    const [watchlistRows, ratingRows, progressRows, settingsRows] = await Promise.all([
      sql`
        SELECT item_json
        FROM user_movie_watchlist
        WHERE user_id = ${userId}::uuid
        ORDER BY created_at DESC
        LIMIT 200
      `,
      sql`
        SELECT media_type, media_id, rating
        FROM user_movie_ratings
        WHERE user_id = ${userId}::uuid
      `,
      sql`
        SELECT media_id, entry_json
        FROM user_movie_progress
        WHERE user_id = ${userId}::uuid
        ORDER BY last_updated DESC
        LIMIT 200
      `,
      sql`
        SELECT language, theme, hero_auto_rotate
        FROM user_movie_settings
        WHERE user_id = ${userId}::uuid
        LIMIT 1
      `,
    ]);

    const watchlist = watchlistRows.map((r) => (r as { item_json: unknown }).item_json);
    const ratingsMap: Record<string, 'dislike' | 'like' | 'love'> = {};
    const likedKeys: string[] = [];

    for (const r of ratingRows) {
      const row = r as {
        media_type: string;
        media_id: number;
        rating: 'dislike' | 'like' | 'love';
      };
      const key = `${row.media_type}:${row.media_id}`;
      ratingsMap[key] = row.rating;
      if (row.rating === 'like' || row.rating === 'love') {
        likedKeys.push(key);
      }
    }

    const progressMap: Record<string, unknown> = {};
    for (const r of progressRows) {
      const row = r as { media_id: string; entry_json: unknown };
      progressMap[String(row.media_id)] = row.entry_json;
    }

    const sRow = settingsRows[0] as
      | { language: 'id' | 'en'; theme: 'dark' | 'light'; hero_auto_rotate: boolean }
      | undefined;

    return ok(c, {
      watchlist,
      ratingsMap,
      likedKeys,
      progressMap,
      settings: sRow
        ? {
            language: sRow.language,
            theme: sRow.theme,
            heroAutoRotate: Boolean(sRow.hero_auto_rotate),
          }
        : null,
    });
  } catch (err) {
    console.error('[MovieDataSyncGetError]', err);
    return fail(c, 500, 'SYNC_LOAD_FAILED', 'Gagal memuat data tontonan akun.');
  }
});

// PUT /api/v1/movies/me/watchlist
movieData.put('/watchlist', validateJson(watchlistPutSchema), async (c) => {
  const userId = c.get('userId');
  const { mediaType, id, item } = c.req.valid('json');

  try {
    await sql`
      INSERT INTO user_movie_watchlist (user_id, media_type, media_id, item_json)
      VALUES (${userId}::uuid, ${mediaType}, ${id}, ${JSON.stringify(item)}::jsonb)
      ON CONFLICT (user_id, media_type, media_id)
      DO UPDATE SET item_json = EXCLUDED.item_json, created_at = NOW()
    `;
    return ok(c, { saved: true });
  } catch (err) {
    console.error('[WatchlistPutError]', err);
    return fail(c, 500, 'WATCHLIST_SAVE_FAILED', 'Gagal menyimpan ke Daftar Saya.');
  }
});

// DELETE /api/v1/movies/me/watchlist/:type/:id
movieData.delete('/watchlist/:type/:id', async (c) => {
  const userId = c.get('userId');
  const typeParam = c.req.param('type');
  const idParam = Number(c.req.param('id'));

  if (
    (typeParam !== 'movie' && typeParam !== 'tv' && typeParam !== 'anime') ||
    !Number.isInteger(idParam) ||
    idParam <= 0
  ) {
    return fail(c, 400, 'INVALID_PARAMS', 'Parameter tayangan tidak valid.');
  }

  try {
    await sql`
      DELETE FROM user_movie_watchlist
      WHERE user_id = ${userId}::uuid
        AND media_type = ${typeParam}
        AND media_id = ${idParam}
    `;
    return ok(c, { deleted: true });
  } catch (err) {
    console.error('[WatchlistDeleteError]', err);
    return fail(c, 500, 'WATCHLIST_DELETE_FAILED', 'Gagal menghapus dari Daftar Saya.');
  }
});

// PUT /api/v1/movies/me/ratings
movieData.put('/ratings', validateJson(ratingPutSchema), async (c) => {
  const userId = c.get('userId');
  const { mediaType, id, rating } = c.req.valid('json');

  try {
    if (rating === null) {
      await sql`
        DELETE FROM user_movie_ratings
        WHERE user_id = ${userId}::uuid
          AND media_type = ${mediaType}
          AND media_id = ${id}
      `;
    } else {
      await sql`
        INSERT INTO user_movie_ratings (user_id, media_type, media_id, rating, updated_at)
        VALUES (${userId}::uuid, ${mediaType}, ${id}, ${rating}, NOW())
        ON CONFLICT (user_id, media_type, media_id)
        DO UPDATE SET rating = EXCLUDED.rating, updated_at = NOW()
      `;
    }
    return ok(c, { saved: true });
  } catch (err) {
    console.error('[RatingPutError]', err);
    return fail(c, 500, 'RATING_SAVE_FAILED', 'Gagal menyimpan penilaian.');
  }
});

// PUT /api/v1/movies/me/progress — Upsert batch/single progres tontonan milik akun
movieData.put('/progress', validateJson(progressSyncSchema), async (c) => {
  const userId = c.get('userId');
  const { progressMap } = c.req.valid('json');
  const entries = Object.entries(progressMap).slice(0, 50);

  try {
    for (const [mediaId, rawEntry] of entries) {
      if (!mediaId || !rawEntry || typeof rawEntry !== 'object') continue;
      const lastUpdated =
        typeof rawEntry.last_updated === 'number' && Number.isFinite(rawEntry.last_updated)
          ? Math.floor(rawEntry.last_updated)
          : Date.now();

      await sql`
        INSERT INTO user_movie_progress (user_id, media_id, entry_json, last_updated, updated_at)
        VALUES (
          ${userId}::uuid,
          ${mediaId},
          ${JSON.stringify(rawEntry)}::jsonb,
          ${lastUpdated},
          NOW()
        )
        ON CONFLICT (user_id, media_id)
        DO UPDATE SET
          entry_json = CASE
            WHEN EXCLUDED.last_updated >= user_movie_progress.last_updated THEN EXCLUDED.entry_json
            ELSE user_movie_progress.entry_json
          END,
          last_updated = GREATEST(EXCLUDED.last_updated, user_movie_progress.last_updated),
          updated_at = NOW()
      `;
    }
    return ok(c, { saved: entries.length });
  } catch (err) {
    console.error('[ProgressPutError]', err);
    return fail(c, 500, 'PROGRESS_SAVE_FAILED', 'Gagal menyimpan riwayat tontonan.');
  }
});

// DELETE /api/v1/movies/me/progress/:mediaId
movieData.delete('/progress/:mediaId', async (c) => {
  const userId = c.get('userId');
  const mediaId = c.req.param('mediaId').trim();
  if (!mediaId) {
    return fail(c, 400, 'INVALID_ID', 'ID media tidak valid.');
  }

  try {
    await sql`
      DELETE FROM user_movie_progress
      WHERE user_id = ${userId}::uuid AND media_id = ${mediaId}
    `;
    return ok(c, { deleted: true });
  } catch (err) {
    console.error('[ProgressDeleteError]', err);
    return fail(c, 500, 'PROGRESS_DELETE_FAILED', 'Gagal menghapus riwayat tontonan.');
  }
});

// GET /api/v1/movies/me/settings
movieData.get('/settings', async (c) => {
  const userId = c.get('userId');
  try {
    const rows = await sql`
      SELECT language, theme, hero_auto_rotate
      FROM user_movie_settings
      WHERE user_id = ${userId}::uuid
      LIMIT 1
    `;
    const row = rows[0] as
      | { language: 'id' | 'en'; theme: 'dark' | 'light'; hero_auto_rotate: boolean }
      | undefined;
    return ok(c, {
      settings: {
        language: row?.language ?? 'id',
        theme: row?.theme ?? 'dark',
        heroAutoRotate: row ? Boolean(row.hero_auto_rotate) : true,
      },
    });
  } catch (err) {
    console.error('[MovieSettingsGetError]', err);
    return fail(c, 500, 'SETTINGS_LOAD_FAILED', 'Gagal memuat pengaturan akun.');
  }
});

// PUT /api/v1/movies/me/settings
movieData.put('/settings', validateJson(settingsPutSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');
  try {
    const existingRows = await sql`
      SELECT language, theme, hero_auto_rotate
      FROM user_movie_settings
      WHERE user_id = ${userId}::uuid
      LIMIT 1
    `;
    const prev = existingRows[0] as
      | { language: 'id' | 'en'; theme: 'dark' | 'light'; hero_auto_rotate: boolean }
      | undefined;

    const nextLang = body.language ?? prev?.language ?? 'id';
    const nextTheme = body.theme ?? prev?.theme ?? 'dark';
    const nextHero =
      body.heroAutoRotate !== undefined
        ? body.heroAutoRotate
        : prev
          ? Boolean(prev.hero_auto_rotate)
          : true;

    await sql`
      INSERT INTO user_movie_settings (user_id, language, theme, hero_auto_rotate, updated_at)
      VALUES (${userId}::uuid, ${nextLang}, ${nextTheme}, ${nextHero}, NOW())
      ON CONFLICT (user_id)
      DO UPDATE SET
        language = EXCLUDED.language,
        theme = EXCLUDED.theme,
        hero_auto_rotate = EXCLUDED.hero_auto_rotate,
        updated_at = NOW()
    `;

    return ok(c, {
      settings: {
        language: nextLang,
        theme: nextTheme,
        heroAutoRotate: nextHero,
      },
    });
  } catch (err) {
    console.error('[MovieSettingsPutError]', err);
    return fail(c, 500, 'SETTINGS_SAVE_FAILED', 'Gagal menyimpan pengaturan akun.');
  }
});

const togglePersonalizationSchema = z.object({
  enabled: z.boolean(),
  lang: z.enum(['id', 'en']).optional(),
});

async function getUserWatchHistoryTitles(userId: string): Promise<string[]> {
  try {
    const [progressRows, watchlistRows] = await Promise.all([
      sql`
        SELECT entry_json
        FROM user_movie_progress
        WHERE user_id = ${userId}::uuid
        ORDER BY last_updated DESC
        LIMIT 12
      `,
      sql`
        SELECT item_json
        FROM user_movie_watchlist
        WHERE user_id = ${userId}::uuid
        ORDER BY created_at DESC
        LIMIT 10
      `,
    ]);

    const seen = new Set<string>();
    const titles: string[] = [];

    for (const r of progressRows) {
      const entry = (r as { entry_json?: { title?: string } }).entry_json;
      const title = (entry?.title ?? '').trim();
      const key = title.toLowerCase();
      if (title && !seen.has(key)) {
        seen.add(key);
        titles.push(title);
      }
    }
    for (const r of watchlistRows) {
      const item = (r as { item_json?: { title?: string } }).item_json;
      const title = (item?.title ?? '').trim();
      const key = title.toLowerCase();
      if (title && !seen.has(key)) {
        seen.add(key);
        titles.push(title);
      }
    }
    return titles.slice(0, 12);
  } catch {
    return [];
  }
}

// GET /api/v1/movies/me/personalization — Cek status personalisasi & ringkasan riwayat akun
movieData.get('/personalization', async (c) => {
  const userId = c.get('userId');
  try {
    const [rows, historyTitles] = await Promise.all([
      sql`
        SELECT status, enabled, selected_genres, status_messages, ai_shelves, ai_provider, ai_model, ai_summary, updated_at
        FROM user_movie_personalization
        WHERE user_id = ${userId}::uuid
        LIMIT 1
      `,
      getUserWatchHistoryTitles(userId),
    ]);

    const row = rows[0] as
      | {
          status: 'pending' | 'completed' | 'skipped';
          enabled?: boolean;
          selected_genres: unknown;
          status_messages: unknown;
          ai_shelves: unknown;
          ai_provider: string | null;
          ai_model: string | null;
          ai_summary: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return ok(c, {
        status: 'none',
        enabled: false,
        needsOnboarding: false,
        selectedGenres: [],
        historyTitles,
        aiShelves: [],
        aiSummary: null,
      });
    }

    return ok(c, {
      status: row.status,
      enabled: row.enabled !== false,
      needsOnboarding: row.status === 'pending',
      selectedGenres: Array.isArray(row.selected_genres) ? row.selected_genres : [],
      historyTitles,
      statusMessages: Array.isArray(row.status_messages) ? row.status_messages : [],
      aiShelves: Array.isArray(row.ai_shelves) ? row.ai_shelves : [],
      aiSummary: row.ai_summary,
      updatedAt: row.updated_at,
    });
  } catch (err) {
    console.error('[PersonalizationGetError]', err);
    return fail(c, 500, 'PERSONALIZATION_LOAD_FAILED', 'Gagal memuat status personalisasi.');
  }
});

// POST /api/v1/movies/me/personalization/curate — Riset tren internet + riwayat tontonan & susun rak TMDB
movieData.post(
  '/personalization/curate',
  validateJson(curatePersonalizationSchema),
  async (c) => {
    const userId = c.get('userId');
    const body = c.req.valid('json');
    const lang: 'id' | 'en' = body.lang === 'en' ? 'en' : 'id';

    const watchHistoryTitles = await getUserWatchHistoryTitles(userId);
    const plan = await generatePersonalizedShelfPlan({
      selectedGenres: body.selectedGenres,
      watchHistoryTitles,
      regions: body.regions,
      format: body.format,
      lang,
    });

    try {
      if (plan.skipped || !plan.available) {
        // Layanan sedang sibuk / limit habis -> skip otomatis ke rekomendasi default kita
        await sql`
          INSERT INTO user_movie_personalization (
            user_id, status, enabled, selected_genres, status_messages, ai_shelves, ai_provider, ai_model, ai_summary, updated_at
          )
          VALUES (
            ${userId}::uuid,
            'skipped',
            FALSE,
            ${JSON.stringify(body.selectedGenres)}::jsonb,
            '[]'::jsonb,
            '[]'::jsonb,
            NULL,
            NULL,
            NULL,
            NOW()
          )
          ON CONFLICT (user_id)
          DO UPDATE SET
            status = 'skipped',
            enabled = FALSE,
            selected_genres = EXCLUDED.selected_genres,
            updated_at = NOW()
        `;

        return ok(c, {
          status: 'skipped',
          enabled: false,
          available: false,
          skipped: true,
          statusMessages: [],
          summary: '',
          shelves: [],
        });
      }

      await sql`
        INSERT INTO user_movie_personalization (
          user_id, status, enabled, selected_genres, status_messages, ai_shelves, ai_provider, ai_model, ai_summary, updated_at
        )
        VALUES (
          ${userId}::uuid,
          'completed',
          TRUE,
          ${JSON.stringify(body.selectedGenres)}::jsonb,
          ${JSON.stringify(plan.statusMessages)}::jsonb,
          ${JSON.stringify(plan.shelves)}::jsonb,
          ${plan.provider ?? null},
          ${plan.model ?? null},
          ${plan.summary},
          NOW()
        )
        ON CONFLICT (user_id)
        DO UPDATE SET
          status = 'completed',
          enabled = TRUE,
          selected_genres = EXCLUDED.selected_genres,
          status_messages = EXCLUDED.status_messages,
          ai_shelves = EXCLUDED.ai_shelves,
          ai_provider = EXCLUDED.ai_provider,
          ai_model = EXCLUDED.ai_model,
          ai_summary = EXCLUDED.ai_summary,
          updated_at = NOW()
      `;

      return ok(c, {
        status: 'completed',
        enabled: true,
        available: true,
        skipped: false,
        statusMessages: plan.statusMessages,
        summary: plan.summary,
        recommendedCount: plan.recommendedTitles.length,
        shelves: plan.shelves.map((s) => ({ key: s.key, title: s.title })),
      });
    } catch (err) {
      console.error('[PersonalizationCurateSaveError]', err);
      return fail(c, 500, 'PERSONALIZATION_SAVE_FAILED', 'Gagal menyimpan preferensi tontonan.');
    }
  },
);

// PATCH /api/v1/movies/me/personalization/toggle — Aktifkan / nonaktifkan personalisasi & segarkan dari riwayat tontonan
movieData.patch(
  '/personalization/toggle',
  validateJson(togglePersonalizationSchema),
  async (c) => {
    const userId = c.get('userId');
    const body = c.req.valid('json');
    const lang: 'id' | 'en' = body.lang === 'en' ? 'en' : 'id';

    try {
      if (!body.enabled) {
        await sql`
          INSERT INTO user_movie_personalization (user_id, status, enabled, updated_at)
          VALUES (${userId}::uuid, 'skipped', FALSE, NOW())
          ON CONFLICT (user_id)
          DO UPDATE SET enabled = FALSE, updated_at = NOW()
        `;
        return ok(c, {
          enabled: false,
          status: 'disabled',
          message:
            lang === 'en'
              ? 'Switching back to the default catalog...'
              : 'Mengembalikan beranda ke katalog standar...',
        });
      }

      // Saat diaktifkan -> ambil genre tersimpan + riwayat tontonan terkini agar langsung sesuai kebiasaan nonton
      const [rows, watchHistoryTitles] = await Promise.all([
        sql`
          SELECT selected_genres, ai_shelves
          FROM user_movie_personalization
          WHERE user_id = ${userId}::uuid
          LIMIT 1
        `,
        getUserWatchHistoryTitles(userId),
      ]);

      const row = rows[0] as
        | {
            selected_genres?: Array<{
              id: string;
              label: string;
              mediaType?: 'movie' | 'tv' | 'mixed';
              genreIds?: number[];
              originCountry?: string;
            }>;
            ai_shelves?: unknown[];
          }
        | undefined;

      const savedGenres = Array.isArray(row?.selected_genres) ? row.selected_genres : [];
      const hasSavedShelves = Array.isArray(row?.ai_shelves) && row.ai_shelves.length > 0;

      if (savedGenres.length > 0 || watchHistoryTitles.length > 0) {
        const plan = await generatePersonalizedShelfPlan({
          selectedGenres: savedGenres,
          watchHistoryTitles,
          lang,
        });

        if (plan.available && !plan.skipped && plan.shelves.length > 0) {
          await sql`
            INSERT INTO user_movie_personalization (
              user_id, status, enabled, selected_genres, status_messages, ai_shelves, ai_provider, ai_model, ai_summary, updated_at
            )
            VALUES (
              ${userId}::uuid,
              'completed',
              TRUE,
              ${JSON.stringify(savedGenres)}::jsonb,
              ${JSON.stringify(plan.statusMessages)}::jsonb,
              ${JSON.stringify(plan.shelves)}::jsonb,
              ${plan.provider ?? null},
              ${plan.model ?? null},
              ${plan.summary},
              NOW()
            )
            ON CONFLICT (user_id)
            DO UPDATE SET
              status = 'completed',
              enabled = TRUE,
              status_messages = EXCLUDED.status_messages,
              ai_shelves = EXCLUDED.ai_shelves,
              ai_provider = EXCLUDED.ai_provider,
              ai_model = EXCLUDED.ai_model,
              ai_summary = EXCLUDED.ai_summary,
              updated_at = NOW()
          `;

          return ok(c, {
            enabled: true,
            status: 'completed',
            summary: plan.summary,
            statusMessages: plan.statusMessages,
          });
        }
      }

      // Bila belum ada riwayat / layanan sibuk, tetap aktifkan flag agar rak tersimpan dipakai
      await sql`
        INSERT INTO user_movie_personalization (user_id, status, enabled, updated_at)
        VALUES (${userId}::uuid, ${hasSavedShelves ? 'completed' : 'skipped'}, TRUE, NOW())
        ON CONFLICT (user_id)
        DO UPDATE SET enabled = TRUE, updated_at = NOW()
      `;

      return ok(c, {
        enabled: true,
        status: hasSavedShelves ? 'completed' : 'skipped',
        message:
          lang === 'en'
            ? 'Personalization is now active.'
            : 'Personalisasi berhasil diaktifkan.',
      });
    } catch (err) {
      console.error('[PersonalizationToggleError]', err);
      return fail(c, 500, 'PERSONALIZATION_TOGGLE_FAILED', 'Gagal mengubah status personalisasi.');
    }
  },
);

// DELETE /api/v1/movies/me/personalization — Hapus personalisasi saya & kembali ke default
movieData.delete('/personalization', async (c) => {
  const userId = c.get('userId');
  try {
    await sql`
      INSERT INTO user_movie_personalization (
        user_id, status, enabled, selected_genres, status_messages, ai_shelves, ai_provider, ai_model, ai_summary, updated_at
      )
      VALUES (
        ${userId}::uuid,
        'skipped',
        FALSE,
        '[]'::jsonb,
        '[]'::jsonb,
        '[]'::jsonb,
        NULL,
        NULL,
        NULL,
        NOW()
      )
      ON CONFLICT (user_id)
      DO UPDATE SET
        status = 'skipped',
        enabled = FALSE,
        selected_genres = '[]'::jsonb,
        status_messages = '[]'::jsonb,
        ai_shelves = '[]'::jsonb,
        ai_provider = NULL,
        ai_model = NULL,
        ai_summary = NULL,
        updated_at = NOW()
    `;
    return ok(c, { deleted: true, enabled: false, status: 'skipped' });
  } catch (err) {
    console.error('[PersonalizationDeleteError]', err);
    return fail(c, 500, 'PERSONALIZATION_DELETE_FAILED', 'Gagal menghapus personalisasi.');
  }
});

// POST /api/v1/movies/me/personalization/skip — Tandai user melewati personalisasi
movieData.post('/personalization/skip', async (c) => {
  const userId = c.get('userId');
  try {
    await sql`
      INSERT INTO user_movie_personalization (user_id, status, enabled, updated_at)
      VALUES (${userId}::uuid, 'skipped', FALSE, NOW())
      ON CONFLICT (user_id)
      DO UPDATE SET status = 'skipped', enabled = FALSE, updated_at = NOW()
    `;
    return ok(c, { status: 'skipped', enabled: false });
  } catch (err) {
    console.error('[PersonalizationSkipError]', err);
    return fail(c, 500, 'PERSONALIZATION_SKIP_FAILED', 'Gagal melewati personalisasi.');
  }
});

export default movieData;
