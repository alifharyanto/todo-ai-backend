import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import {
  buildUnifiedChatPrompt,
  getTitleGeneratorPrompt,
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
import { enforceDailyAiLimit, generate, generateStream } from '../services/ai/index.js';
import type { AiMessage, AiPart } from '../services/ai/types.js';
import {
  extractActionFromText,
  TaskmateActionStreamFilter,
  type ChatMessageActionMeta,
} from '../services/chatActions.js';
import {
  buildTodosContext,
  ensureAndListUserCategories,
  getUserContextInfo,
} from '../services/todoContext.js';
import {
  augmentPromptWithWebSearchIfNeeded,
  isSimpleCasualPrompt,
  type WebSearchSourceMeta,
} from '../services/webSearch.js';
import type { AppEnv } from '../types/hono.js';

const uuidParamSchema = z.object({
  id: z.string().uuid('ID harus berupa UUID yang valid.'),
});

const listConversationsQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .refine((val) => val.length === 0 || val.length >= 2, {
      message: 'Kata kunci pencarian minimal 2 karakter.',
    })
    .optional(),
  limit: z.preprocess(
    (v) => (v === undefined || v === '' ? 30 : Number(v)),
    z.number().int().min(1).max(100),
  ),
  cursor: z.string().datetime({ offset: true }).optional(),
});

const listMessagesQuerySchema = z.object({
  limit: z.preprocess(
    (v) => (v === undefined || v === '' ? 50 : Number(v)),
    z.number().int().min(1).max(100),
  ),
  offset: z.preprocess(
    (v) => (v === undefined || v === '' ? 0 : Number(v)),
    z.number().int().min(0).max(10000),
  ),
});

const createConversationSchema = z
  .object({
    mode: z.enum(['general', 'todo_planner', 'curhat']).optional(),
    title: z.string().trim().min(1).max(80).nullable().optional(),
  })
  .optional()
  .default({});

const updateConversationSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, 'Judul minimal 1 karakter.')
      .max(80, 'Judul maksimal 80 karakter.')
      .optional(),
    pinned: z.boolean().optional(),
  })
  .refine((data) => data.title !== undefined || data.pinned !== undefined, {
    message: 'Minimal title atau pinned harus diisi.',
  });

const attachmentInputSchema = z.object({
  type: z.enum(['image', 'file']),
  mimeType: z.string().trim().min(1).max(100),
  name: z.string().trim().max(255).optional(),
  size: z.number().int().nonnegative().optional(),
  data: z.string().optional(),
  url: z.string().url().optional(),
});

const sendMessageSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, 'Isi pesan tidak boleh kosong.')
    .max(8000, 'Pesan maksimal 8000 karakter.'),
  attachments: z.array(attachmentInputSchema).max(5).optional(),
  stream: z.boolean().optional().default(false),
});

const regenerateSchema = z
  .object({
    stream: z.boolean().optional().default(false),
  })
  .optional()
  .default({ stream: false });

const confirmActionSchema = z
  .object({
    selected: z.array(z.number().int().nonnegative().max(19)).max(20).optional(),
  })
  .optional()
  .default({});

interface DbConversationRow {
  id: string;
  user_id: string;
  title: string | null;
  title_locked: boolean;
  pinned_at: string | null;
  mode: string;
  created_at: string;
  updated_at: string;
  last_message_at: string;
  snippet?: string | null;
}

interface AttachmentMetadata {
  type: 'image' | 'file';
  mimeType: string;
  name?: string;
  size?: number;
}

interface DbMessageRow {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  attachments: AttachmentMetadata[] | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  meta: Record<string, unknown> | null;
  created_at: string;
}

function serializeConversation(row: DbConversationRow) {
  return {
    id: row.id,
    title: row.title,
    titleLocked: Boolean(row.title_locked),
    pinnedAt: row.pinned_at,
    pinned: row.pinned_at !== null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastMessageAt: row.last_message_at,
    ...(row.snippet !== undefined ? { snippet: row.snippet } : {}),
  };
}

function serializeMessage(row: DbMessageRow) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    attachments: row.attachments,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    meta: row.meta,
    createdAt: row.created_at,
  };
}

function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function makeSnippet(text: string, query: string): string | null {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return null;

  const start = Math.max(0, idx - 32);
  const end = Math.min(clean.length, idx + query.length + 56);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < clean.length ? '...' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function buildAssistantMetaJson(
  actionMeta: ChatMessageActionMeta | null,
  sources: WebSearchSourceMeta[],
): string | null {
  const payload: Record<string, unknown> = {};
  if (actionMeta) payload.action = actionMeta;
  if (sources.length > 0) payload.sources = sources;
  return Object.keys(payload).length > 0 ? JSON.stringify(payload) : null;
}

async function resolveUnifiedSystemPrompt(userId: string): Promise<{
  systemPrompt: string;
  nowReadableText: string;
}> {
  const now = new Date();
  const [userCtx, categories, todos] = await Promise.all([
    getUserContextInfo(userId),
    ensureAndListUserCategories(userId),
    buildTodosContext(userId, undefined, now),
  ]);

  const nowReadableText = nowReadable(now, userCtx.timezone);
  const systemPrompt = buildUnifiedChatPrompt({
    todos,
    categories: categories.map((c) => c.name),
    nowIso: now.toISOString(),
    nowReadable: nowReadableText,
    timezone: userCtx.timezone,
    firstName: userCtx.firstName,
    personalization: userCtx.aiPersonalization,
  });

  return { systemPrompt, nowReadableText };
}

function buildCurrentAiMessage(
  content: string,
  attachments?: z.infer<typeof attachmentInputSchema>[],
): AiMessage {
  if (!attachments || attachments.length === 0) {
    return { role: 'user', content };
  }

  const parts: AiPart[] = [{ type: 'text', text: content }];
  for (const att of attachments) {
    if (att.type === 'image') {
      parts.push({
        type: 'image',
        mimeType: att.mimeType,
        data: att.data,
        url: att.url,
      });
    } else if (att.data) {
      parts.push({
        type: 'file',
        mimeType: att.mimeType,
        name: att.name,
        data: att.data,
      });
    }
  }
  return { role: 'user', content: parts };
}

function cleanGeneratedTitle(raw: string): string | null {
  const cleaned = raw
    .replace(/["'`.]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

async function tryGenerateConversationTitle(firstMessage: string): Promise<string | null> {
  try {
    const res = await generate({
      system: getTitleGeneratorPrompt(),
      messages: [{ role: 'user', content: firstMessage.slice(0, 500) }],
      temperature: 0.2,
      maxOutputTokens: 300,
      fastMode: true,
      taskKind: 'title',
    });
    return cleanGeneratedTitle(res.text);
  } catch (err) {
    console.warn('[AutoTitle] Gagal membuat judul AI:', err instanceof Error ? err.message : 'unknown');
    return null;
  }
}

const chat = new Hono<AppEnv>();

chat.use('*', requireAuth);

// GET /api/v1/chat/conversations?q=&limit=&cursor=
chat.get('/conversations', validateQuery(listConversationsQuerySchema), async (c) => {
  const userId = c.get('userId');
  const { q, limit, cursor } = c.req.valid('query');

  try {
    if (q && q.length >= 2) {
      const escaped = `%${escapeIlikePattern(q)}%`;
      const rows = await sql`
        SELECT
          c.id, c.user_id, c.title, c.title_locked, c.pinned_at, c.mode,
          c.created_at, c.updated_at, c.last_message_at,
          (
            SELECT m.content
            FROM messages m
            WHERE m.conversation_id = c.id
              AND m.content ILIKE ${escaped} ESCAPE '\'
            ORDER BY m.created_at DESC
            LIMIT 1
          ) AS matched_content
        FROM conversations c
        WHERE c.user_id = ${userId}::uuid
          AND (
            COALESCE(c.title, '') ILIKE ${escaped} ESCAPE '\'
            OR EXISTS (
              SELECT 1 FROM messages m
              WHERE m.conversation_id = c.id
                AND m.content ILIKE ${escaped} ESCAPE '\'
            )
          )
        ORDER BY c.pinned_at DESC NULLS LAST, c.last_message_at DESC, c.created_at DESC
        LIMIT 30
      `;

      const items = rows.map((row) => {
        const convRow = row as DbConversationRow & { matched_content: string | null };
        const snippet = convRow.matched_content
          ? makeSnippet(convRow.matched_content, q)
          : null;
        return serializeConversation({ ...convRow, snippet });
      });

      return ok(c, items, 200, { total: items.length, limit: 30, nextCursor: null });
    }

    const rows = await sql`
      SELECT id, user_id, title, title_locked, pinned_at, mode, created_at, updated_at, last_message_at
      FROM conversations
      WHERE user_id = ${userId}::uuid
        AND (${cursor ?? null}::timestamptz IS NULL OR last_message_at < ${cursor ?? null}::timestamptz)
      ORDER BY pinned_at DESC NULLS LAST, last_message_at DESC, created_at DESC
      LIMIT ${limit}
    `;

    const items = (rows as DbConversationRow[]).map(serializeConversation);
    const nextCursor =
      items.length === limit ? (items[items.length - 1]?.lastMessageAt ?? null) : null;

    return ok(c, items, 200, { limit, nextCursor });
  } catch (err) {
    console.error('[ListConversationsError]', err);
    return fail(
      c,
      500,
      'LIST_CONVERSATIONS_FAILED',
      'Gagal mengambil daftar percakapan.',
    );
  }
});

// POST /api/v1/chat/conversations (judul awal null)
chat.post('/conversations', validateJson(createConversationSchema), async (c) => {
  const userId = c.get('userId');
  const body = c.req.valid('json');
  const initialTitle = body.title ?? null;

  try {
    const rows = await sql`
      INSERT INTO conversations (user_id, title, title_locked, mode)
      VALUES (
        ${userId}::uuid,
        ${initialTitle},
        ${initialTitle !== null},
        'general'
      )
      RETURNING id, user_id, title, title_locked, pinned_at, mode, created_at, updated_at, last_message_at
    `;

    return ok(c, serializeConversation(rows[0] as DbConversationRow), 201);
  } catch (err) {
    console.error('[CreateConversationError]', err);
    return fail(
      c,
      500,
      'CREATE_CONVERSATION_FAILED',
      'Gagal membuat percakapan baru.',
    );
  }
});

// PATCH /api/v1/chat/conversations/:id (rename manual -> title_locked=true, atau pin/unpin)
chat.patch(
  '/conversations/:id',
  validateParam(uuidParamSchema),
  validateJson(updateConversationSchema),
  async (c) => {
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    try {
      const existing = await sql`
        SELECT id, user_id, title, title_locked, pinned_at, mode, created_at, updated_at, last_message_at
        FROM conversations
        WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
        LIMIT 1
      `;

      if (existing.length === 0) {
        return fail(c, 404, 'CONVERSATION_NOT_FOUND', 'Percakapan tidak ditemukan.');
      }

      const current = existing[0] as DbConversationRow;
      const nextTitle = body.title !== undefined ? body.title : current.title;
      const nextTitleLocked = body.title !== undefined ? true : current.title_locked;
      const nextPinnedAt =
        body.pinned === undefined
          ? current.pinned_at
          : body.pinned
            ? (current.pinned_at ?? new Date().toISOString())
            : null;

      const updated = await sql`
        UPDATE conversations
        SET
          title = ${nextTitle},
          title_locked = ${nextTitleLocked},
          pinned_at = ${nextPinnedAt}::timestamptz,
          updated_at = NOW()
        WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
        RETURNING id, user_id, title, title_locked, pinned_at, mode, created_at, updated_at, last_message_at
      `;

      return ok(c, serializeConversation(updated[0] as DbConversationRow));
    } catch (err) {
      console.error('[UpdateConversationError]', err);
      return fail(
        c,
        500,
        'UPDATE_CONVERSATION_FAILED',
        'Gagal memperbarui percakapan.',
      );
    }
  },
);

// DELETE /api/v1/chat/conversations/:id
chat.delete('/conversations/:id', validateParam(uuidParamSchema), async (c) => {
  const userId = c.get('userId');
  const { id } = c.req.valid('param');

  try {
    const deleted = await sql`
      DELETE FROM conversations
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
      RETURNING id
    `;

    if (deleted.length === 0) {
      return fail(c, 404, 'CONVERSATION_NOT_FOUND', 'Percakapan tidak ditemukan.');
    }

    return ok(c, { id, deleted: true });
  } catch (err) {
    console.error('[DeleteConversationError]', err);
    return fail(
      c,
      500,
      'DELETE_CONVERSATION_FAILED',
      'Gagal menghapus percakapan.',
    );
  }
});

// GET /api/v1/chat/conversations/:id/messages
chat.get(
  '/conversations/:id/messages',
  validateParam(uuidParamSchema),
  validateQuery(listMessagesQuerySchema),
  async (c) => {
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const { limit, offset } = c.req.valid('query');

    try {
      const convRows = await sql`
        SELECT id FROM conversations
        WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
        LIMIT 1
      `;

      if (convRows.length === 0) {
        return fail(c, 404, 'CONVERSATION_NOT_FOUND', 'Percakapan tidak ditemukan.');
      }

      const countRows = await sql`
        SELECT COUNT(*)::int AS total
        FROM messages
        WHERE conversation_id = ${id}::uuid
      `;

      const rows = await sql`
        SELECT id, conversation_id, role, content, attachments, model, input_tokens, output_tokens, meta, created_at
        FROM messages
        WHERE conversation_id = ${id}::uuid
        ORDER BY created_at ASC
        LIMIT ${limit}
        OFFSET ${offset}
      `;

      const items = (rows as DbMessageRow[]).map(serializeMessage);
      return ok(c, items, 200, {
        total: Number(countRows[0]?.total ?? items.length),
        limit,
        offset,
      });
    } catch (err) {
      console.error('[ListMessagesError]', err);
      return fail(c, 500, 'LIST_MESSAGES_FAILED', 'Gagal mengambil pesan.');
    }
  },
);

// POST /api/v1/chat/conversations/:id/messages (SSE stream + judul paralel + propose_todos)
chat.post(
  '/conversations/:id/messages',
  validateParam(uuidParamSchema),
  validateJson(sendMessageSchema),
  async (c) => {
    const userId = c.get('userId');
    const { id: conversationId } = c.req.valid('param');
    const body = c.req.valid('json');
    const env = getEnv();

    try {
      const convRows = await sql`
        SELECT id, user_id, title, title_locked, pinned_at, mode, created_at, updated_at, last_message_at
        FROM conversations
        WHERE id = ${conversationId}::uuid AND user_id = ${userId}::uuid
        LIMIT 1
      `;

      if (convRows.length === 0) {
        return fail(c, 404, 'CONVERSATION_NOT_FOUND', 'Percakapan tidak ditemukan.');
      }

      const conversation = convRows[0] as DbConversationRow;
      await enforceDailyAiLimit(userId);

      const attachmentMeta: AttachmentMetadata[] | null =
        body.attachments && body.attachments.length > 0
          ? body.attachments.map((att) => ({
              type: att.type,
              mimeType: att.mimeType,
              name: att.name,
              size: att.size,
            }))
          : null;

      const attachmentJson = attachmentMeta ? JSON.stringify(attachmentMeta) : null;

      const userMsgRows = await sql`
        INSERT INTO messages (conversation_id, role, content, attachments)
        VALUES (
          ${conversationId}::uuid,
          'user',
          ${body.content},
          ${attachmentJson}::jsonb
        )
        RETURNING id, conversation_id, role, content, attachments, model, input_tokens, output_tokens, meta, created_at
      `;
      const userMessage = userMsgRows[0] as DbMessageRow;

      // Mulai pembuatan judul paralel bila title masih null dan belum dikunci pengguna
      const shouldGenerateTitle = conversation.title === null && !conversation.title_locked;
      const titlePromise = shouldGenerateTitle
        ? tryGenerateConversationTitle(body.content)
        : Promise.resolve<string | null>(null);

      const historyRows = await sql`
        SELECT role, content
        FROM messages
        WHERE conversation_id = ${conversationId}::uuid
          AND id <> ${userMessage.id}::uuid
          AND role IN ('user', 'assistant')
        ORDER BY created_at DESC
        LIMIT ${Math.max(1, env.AI_CONTEXT_MESSAGES - 1)}
      `;

      const aiMessages: AiMessage[] = [
        ...historyRows.reverse().map((row) => ({
          role: (row.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
          content: String(row.content),
        })),
        buildCurrentAiMessage(body.content, body.attachments),
      ];

      const { systemPrompt, nowReadableText } = await resolveUnifiedSystemPrompt(userId);
      const isSimplePrompt = isSimpleCasualPrompt(body.content);

      if (!body.stream) {
        const { systemPrompt: finalSystemPrompt, sources } =
          await augmentPromptWithWebSearchIfNeeded({
            systemPrompt,
            userText: body.content,
            nowReadable: nowReadableText,
          });

        const [aiResult, generatedTitle] = await Promise.all([
          generate({
            system: finalSystemPrompt,
            messages: aiMessages,
            fastMode: isSimplePrompt,
            taskKind: 'chat',
          }),
          titlePromise,
        ]);

        const { cleanText, action: actionMeta } = extractActionFromText(aiResult.text);
        const metaJson = buildAssistantMetaJson(actionMeta, sources);

        const assistantMsgRows = await sql`
          INSERT INTO messages (conversation_id, role, content, model, input_tokens, output_tokens, meta)
          VALUES (
            ${conversationId}::uuid,
            'assistant',
            ${cleanText},
            ${aiResult.model},
            ${aiResult.usage.inputTokens},
            ${aiResult.usage.outputTokens},
            ${metaJson}::jsonb
          )
          RETURNING id, conversation_id, role, content, attachments, model, input_tokens, output_tokens, meta, created_at
        `;

        let finalTitle = conversation.title;
        if (generatedTitle) {
          const updatedTitleRows = await sql`
            UPDATE conversations
            SET title = ${generatedTitle}, last_message_at = NOW(), updated_at = NOW()
            WHERE id = ${conversationId}::uuid AND title_locked = FALSE AND title IS NULL
            RETURNING title
          `;
          finalTitle =
            updatedTitleRows[0]?.title !== undefined
              ? (updatedTitleRows[0].title as string | null)
              : generatedTitle;
        } else {
          await sql`
            UPDATE conversations
            SET last_message_at = NOW(), updated_at = NOW()
            WHERE id = ${conversationId}::uuid
          `;
        }

        return ok(
          c,
          {
            conversationId,
            title: finalTitle,
            userMessage: serializeMessage(userMessage),
            assistantMessage: serializeMessage(assistantMsgRows[0] as DbMessageRow),
          },
          201,
        );
      }

      // Mode streaming SSE
      return streamSSE(c, async (sse) => {
        const abortController = new AbortController();
        const rawSignal = c.req.raw.signal;
        const onRawAbort = () => abortController.abort();

        if (rawSignal.aborted) {
          abortController.abort();
        } else {
          rawSignal.addEventListener('abort', onRawAbort, { once: true });
        }
        sse.onAbort(() => {
          abortController.abort();
        });

        await sse.writeSSE({
          event: 'meta',
          data: JSON.stringify({
            conversationId,
            userMessageId: userMessage.id,
          }),
        });

        await sse.writeSSE({
          event: 'status',
          data: JSON.stringify({
            phase: 'thinking',
            detail: 'Memahami pertanyaan & konteks tugasmu...',
          }),
        });

        const streamFilter = new TaskmateActionStreamFilter(async () => {
          if (!abortController.signal.aborted) {
            await sse.writeSSE({
              event: 'status',
              data: JSON.stringify({
                phase: 'preparing_todos',
                detail: 'Menyiapkan daftar tugas...',
              }),
            });
          }
        });

        let completedNormally = false;
        let finalModel = '';

        try {
          const { systemPrompt: finalSystemPrompt, sources } =
            await augmentPromptWithWebSearchIfNeeded({
              systemPrompt,
              userText: body.content,
              nowReadable: nowReadableText,
              signal: abortController.signal,
              onSearching: async (query) => {
                if (!abortController.signal.aborted) {
                  await sse.writeSSE({
                    event: 'status',
                    data: JSON.stringify({
                      phase: 'searching_web',
                      detail: `Mencari di internet: "${query}"...`,
                      query,
                    }),
                  });
                }
              },
              onAnalyzing: async (didSearch) => {
                if (didSearch && !abortController.signal.aborted) {
                  await sse.writeSSE({
                    event: 'status',
                    data: JSON.stringify({
                      phase: 'analyzing',
                      detail: 'Menganalisa hasil pencarian & menyusun jawaban...',
                    }),
                  });
                }
              },
            });

          for await (const event of generateStream(
            {
              system: finalSystemPrompt,
              messages: aiMessages,
              fastMode: isSimplePrompt,
              taskKind: 'chat',
            },
            { signal: abortController.signal },
          )) {
            if (abortController.signal.aborted) break;

            if (event.type === 'delta') {
              const visibleDelta = await streamFilter.push(event.text);
              if (visibleDelta.length > 0) {
                await sse.writeSSE({
                  event: 'delta',
                  data: JSON.stringify({ text: visibleDelta }),
                });
              }
            } else if (event.type === 'done') {
              completedNormally = true;
              finalModel = event.model;

              const { remainingText, cleanText, action: actionMeta } =
                streamFilter.finalize();
              if (remainingText.length > 0) {
                await sse.writeSSE({
                  event: 'delta',
                  data: JSON.stringify({ text: remainingText }),
                });
              }

              const metaJson = buildAssistantMetaJson(actionMeta, sources);

              const savedRows = await sql`
                INSERT INTO messages (conversation_id, role, content, model, input_tokens, output_tokens, meta)
                VALUES (
                  ${conversationId}::uuid,
                  'assistant',
                  ${cleanText},
                  ${finalModel},
                  ${event.usage.inputTokens},
                  ${event.usage.outputTokens},
                  ${metaJson}::jsonb
                )
                RETURNING id
              `;
              const assistantMessageId = String(savedRows[0].id);

              await sql`
                UPDATE conversations
                SET last_message_at = NOW(), updated_at = NOW()
                WHERE id = ${conversationId}::uuid
              `;

              if (sources.length > 0) {
                await sse.writeSSE({
                  event: 'sources',
                  data: JSON.stringify({
                    messageId: assistantMessageId,
                    sources,
                  }),
                });
              }

              if (actionMeta) {
                await sse.writeSSE({
                  event: 'action',
                  data: JSON.stringify(
                    actionMeta.type === 'propose_todos'
                      ? {
                          messageId: assistantMessageId,
                          type: actionMeta.type,
                          status: actionMeta.status,
                          todos: actionMeta.todos,
                        }
                      : {
                          messageId: assistantMessageId,
                          type: actionMeta.type,
                          status: actionMeta.status,
                          operations: actionMeta.operations,
                        },
                  ),
                });
              }

              await sse.writeSSE({
                event: 'done',
                data: JSON.stringify({
                  assistantMessageId,
                  model: finalModel,
                  finishReason: event.finishReason,
                  usage: event.usage,
                }),
              });

              // Tunggu hasil judul AI sebelum stream ditutup (penting untuk serverless)
              const generatedTitle = await titlePromise;
              if (generatedTitle && !abortController.signal.aborted) {
                const updatedTitleRows = await sql`
                  UPDATE conversations
                  SET title = ${generatedTitle}, updated_at = NOW()
                  WHERE id = ${conversationId}::uuid AND title_locked = FALSE AND title IS NULL
                  RETURNING title
                `;
                if (updatedTitleRows.length > 0) {
                  await sse.writeSSE({
                    event: 'title',
                    data: JSON.stringify({
                      conversationId,
                      title: String(updatedTitleRows[0].title),
                    }),
                  });
                }
              }
            }
          }

          if (!completedNormally) {
            const partial = streamFilter.finalize().cleanText;
            if (partial.length > 0) {
              const stoppedMeta = JSON.stringify({ stopped: true });
              await sql`
                INSERT INTO messages (conversation_id, role, content, model, meta)
                VALUES (
                  ${conversationId}::uuid,
                  'assistant',
                  ${partial},
                  ${finalModel || null},
                  ${stoppedMeta}::jsonb
                )
              `;
              await sql`
                UPDATE conversations
                SET last_message_at = NOW(), updated_at = NOW()
                WHERE id = ${conversationId}::uuid
              `;
            }
          }
        } catch (err) {
          const code = err instanceof AppError ? err.code : 'AI_STREAM_ERROR';
          const message =
            err instanceof AppError
              ? err.message
              : 'Terjadi gangguan saat streaming respons AI.';

          const partial = streamFilter.finalize().cleanText;
          if (partial.length > 0) {
            const stoppedMeta = JSON.stringify({ stopped: true, errorCode: code });
            await sql`
              INSERT INTO messages (conversation_id, role, content, meta)
              VALUES (
                ${conversationId}::uuid,
                'assistant',
                ${partial},
                ${stoppedMeta}::jsonb
              )
            `.catch(() => {});
          }

          if (!abortController.signal.aborted) {
            await sse.writeSSE({
              event: 'error',
              data: JSON.stringify({ code, message }),
            });
          }
        } finally {
          rawSignal.removeEventListener('abort', onRawAbort);
        }
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.error('[SendMessageError]', err);
      return fail(c, 500, 'SEND_MESSAGE_FAILED', 'Gagal mengirim pesan.');
    }
  },
);

// POST /api/v1/chat/messages/:id/action/confirm (idempoten, atomik lewat CTE)
chat.post(
  '/messages/:id/action/confirm',
  validateParam(uuidParamSchema),
  validateJson(confirmActionSchema),
  async (c) => {
    const userId = c.get('userId');
    const { id: messageId } = c.req.valid('param');
    const body = c.req.valid('json');

    try {
      const msgRows = await sql`
        SELECT m.id, m.meta
        FROM messages m
        INNER JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = ${messageId}::uuid
          AND c.user_id = ${userId}::uuid
        LIMIT 1
      `;

      if (msgRows.length === 0) {
        return fail(c, 404, 'MESSAGE_NOT_FOUND', 'Pesan tidak ditemukan.');
      }

      const meta = msgRows[0].meta as { action?: ChatMessageActionMeta } | null;
      const action = meta?.action;

      if (
        !action ||
        (action.type !== 'propose_todos' && action.type !== 'manage_todos')
      ) {
        return fail(
          c,
          400,
          'NO_PENDING_ACTION',
          'Pesan ini tidak memiliki usulan aksi tugas.',
        );
      }

      if (action.status === 'saved') {
        return ok(c, {
          alreadySaved: true,
          status: 'saved',
          savedTodoIds: action.type === 'propose_todos' ? (action.savedTodoIds ?? []) : [],
          todos: [],
        });
      }

      if (action.status === 'dismissed') {
        return fail(
          c,
          409,
          'ACTION_ALREADY_DISMISSED',
          'Usulan aksi ini sudah dibatalkan sebelumnya.',
        );
      }

      if (action.type === 'manage_todos') {
        const allOps = action.operations;
        const chosenOps =
          body.selected && body.selected.length > 0
            ? Array.from(new Set(body.selected))
                .filter((idx) => idx >= 0 && idx < allOps.length)
                .map((idx) => allOps[idx])
            : allOps;

        if (chosenOps.length === 0) {
          return fail(
            c,
            422,
            'NO_TODOS_SELECTED',
            'Pilih minimal satu perubahan untuk diterapkan.',
          );
        }

        const claimedRows = await sql`
          UPDATE messages m
          SET meta = jsonb_set(
            COALESCE(m.meta, '{}'::jsonb),
            '{action,status}',
            '"saved"'::jsonb,
            TRUE
          )
          FROM conversations c
          WHERE m.id = ${messageId}::uuid
            AND m.conversation_id = c.id
            AND c.user_id = ${userId}::uuid
            AND m.meta->'action'->>'type' = 'manage_todos'
            AND m.meta->'action'->>'status' = 'pending'
          RETURNING m.id
        `;

        if (claimedRows.length === 0) {
          return ok(c, {
            alreadySaved: true,
            status: 'saved',
            savedTodoIds: [],
            todos: [],
          });
        }

        let updatedCount = 0;
        let deletedCount = 0;

        for (const op of chosenOps) {
          if (op.op === 'delete') {
            const deleted = await sql`
              DELETE FROM todos
              WHERE id = ${op.todoId}::uuid AND user_id = ${userId}::uuid
              RETURNING id
            `;
            if (deleted.length > 0) deletedCount += 1;
            continue;
          }

          const existingRows = await sql`
            SELECT id, title, description, deadline, deadline_has_time, category, status, completed_at
            FROM todos
            WHERE id = ${op.todoId}::uuid AND user_id = ${userId}::uuid
            LIMIT 1
          `;
          if (existingRows.length === 0) continue;

          const cur = existingRows[0];
          const nextTitle = op.title ?? String(cur.title);
          const nextDesc =
            op.description !== undefined
              ? op.description
              : (cur.description as string | null);
          const nextDeadline =
            op.deadline !== undefined
              ? op.deadline
              : (toIsoString(cur.deadline) ?? null);
          const nextHasTime =
            op.deadline === null
              ? false
              : op.deadlineHasTime !== undefined
                ? op.deadlineHasTime
                : cur.deadline_has_time !== false;
          const nextCategory = op.category ?? String(cur.category);
          const nextStatus = op.status ?? String(cur.status);
          const nextCompletedAt =
            nextStatus === 'selesai'
              ? cur.status === 'selesai'
                ? toIsoString(cur.completed_at)
                : new Date().toISOString()
              : null;

          await sql`
            UPDATE todos
            SET
              title = ${nextTitle},
              description = ${nextDesc},
              deadline = ${nextDeadline},
              deadline_has_time = ${nextHasTime},
              category = ${nextCategory},
              status = ${nextStatus},
              completed_at = ${nextCompletedAt},
              updated_at = NOW()
            WHERE id = ${op.todoId}::uuid AND user_id = ${userId}::uuid
          `;
          updatedCount += 1;
        }

        return ok(c, {
          alreadySaved: false,
          status: 'saved',
          updatedCount,
          deletedCount,
          savedTodoIds: [],
          todos: [],
        });
      }

      const allTodos = action.todos;
      const chosenTodos =
        body.selected && body.selected.length > 0
          ? Array.from(new Set(body.selected))
              .filter((idx) => idx >= 0 && idx < allTodos.length)
              .map((idx) => allTodos[idx])
          : allTodos;

      if (chosenTodos.length === 0) {
        return fail(
          c,
          422,
          'NO_TODOS_SELECTED',
          'Pilih minimal satu tugas untuk disimpan.',
        );
      }

      const recordsPayload = JSON.stringify(
        chosenTodos.map((t) => ({
          title: t.title,
          description: t.description ?? null,
          deadline: t.deadline ?? null,
          deadline_has_time: t.deadline ? t.deadlineHasTime : false,
          category: t.category || 'Pribadi',
          estimated_minutes: t.estimatedMinutes ?? null,
        })),
      );

      // Klaim status 'pending' -> 'saved' secara atomik dan insert todo hanya bila klaim berhasil
      const insertedRows = await sql`
        WITH claimed AS (
          UPDATE messages m
          SET meta = jsonb_set(
            COALESCE(m.meta, '{}'::jsonb),
            '{action,status}',
            '"saved"'::jsonb,
            TRUE
          )
          FROM conversations c
          WHERE m.id = ${messageId}::uuid
            AND m.conversation_id = c.id
            AND c.user_id = ${userId}::uuid
            AND m.meta->'action'->>'type' = 'propose_todos'
            AND m.meta->'action'->>'status' = 'pending'
          RETURNING m.id
        ),
        inserted AS (
          INSERT INTO todos (
            user_id, title, description, deadline, deadline_has_time, category, estimated_minutes
          )
          SELECT
            ${userId}::uuid,
            x.title,
            x.description,
            x.deadline,
            x.deadline_has_time,
            x.category,
            x.estimated_minutes
          FROM jsonb_to_recordset(${recordsPayload}::jsonb) AS x(
            title TEXT,
            description TEXT,
            deadline TIMESTAMPTZ,
            deadline_has_time BOOLEAN,
            category TEXT,
            estimated_minutes INT
          )
          WHERE EXISTS (SELECT 1 FROM claimed)
          RETURNING id, title, description, deadline, deadline_has_time, category, estimated_minutes, status, priority_score, completed_at, created_at, updated_at
        )
        SELECT * FROM inserted
      `;

      // Jika kosong, berarti request paralel lain baru saja menyimpannya -> baca ulang (idempoten)
      if (insertedRows.length === 0) {
        const refreshed = await sql`
          SELECT meta FROM messages WHERE id = ${messageId}::uuid LIMIT 1
        `;
        const refreshedAction = (refreshed[0]?.meta as { action?: ChatMessageActionMeta } | null)?.action;
        return ok(c, {
          alreadySaved: true,
          status: refreshedAction?.status ?? 'saved',
          savedTodoIds:
            refreshedAction?.type === 'propose_todos'
              ? (refreshedAction.savedTodoIds ?? [])
              : [],
          todos: [],
        });
      }

      const savedTodoIds = insertedRows.map((r) => String(r.id));
      await sql`
        UPDATE messages
        SET meta = jsonb_set(
          meta,
          '{action,savedTodoIds}',
          ${JSON.stringify(savedTodoIds)}::jsonb,
          TRUE
        )
        WHERE id = ${messageId}::uuid
      `;

      const todos = insertedRows.map((r) => ({
        id: String(r.id),
        title: String(r.title),
        description: r.description ? String(r.description) : null,
        deadline: toIsoString(r.deadline),
        deadlineHasTime: r.deadline_has_time !== false,
        category: String(r.category),
        estimatedMinutes:
          typeof r.estimated_minutes === 'number' ? r.estimated_minutes : null,
        status: String(r.status),
        priorityScore: typeof r.priority_score === 'number' ? r.priority_score : null,
        completedAt: toIsoString(r.completed_at),
        createdAt: toIsoString(r.created_at) ?? new Date().toISOString(),
        updatedAt: toIsoString(r.updated_at) ?? new Date().toISOString(),
      }));

      return ok(
        c,
        {
          alreadySaved: false,
          status: 'saved',
          savedTodoIds,
          todos,
        },
        201,
      );
    } catch (err) {
      console.error('[ConfirmActionError]', err);
      return fail(c, 500, 'CONFIRM_ACTION_FAILED', 'Gagal menyimpan usulan tugas.');
    }
  },
);

// POST /api/v1/chat/messages/:id/action/dismiss
chat.post(
  '/messages/:id/action/dismiss',
  validateParam(uuidParamSchema),
  async (c) => {
    const userId = c.get('userId');
    const { id: messageId } = c.req.valid('param');

    try {
      const msgRows = await sql`
        SELECT m.id, m.meta
        FROM messages m
        INNER JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = ${messageId}::uuid
          AND c.user_id = ${userId}::uuid
        LIMIT 1
      `;

      if (msgRows.length === 0) {
        return fail(c, 404, 'MESSAGE_NOT_FOUND', 'Pesan tidak ditemukan.');
      }

      const meta = msgRows[0].meta as { action?: ChatMessageActionMeta } | null;
      if (
        !meta?.action ||
        (meta.action.type !== 'propose_todos' && meta.action.type !== 'manage_todos')
      ) {
        return fail(c, 400, 'NO_ACTION', 'Pesan ini tidak memiliki usulan aksi tugas.');
      }

      if (meta.action.status === 'saved') {
        return fail(
          c,
          409,
          'ACTION_ALREADY_SAVED',
          'Tugas dari pesan ini sudah disimpan.',
        );
      }

      await sql`
        UPDATE messages
        SET meta = jsonb_set(meta, '{action,status}', '"dismissed"'::jsonb, TRUE)
        WHERE id = ${messageId}::uuid
      `;

      return ok(c, { messageId, status: 'dismissed' });
    } catch (err) {
      console.error('[DismissActionError]', err);
      return fail(c, 500, 'DISMISS_ACTION_FAILED', 'Gagal membatalkan usulan tugas.');
    }
  },
);

// POST /api/v1/chat/conversations/:id/generate-title
chat.post(
  '/conversations/:id/generate-title',
  validateParam(uuidParamSchema),
  async (c) => {
    const userId = c.get('userId');
    const { id: conversationId } = c.req.valid('param');

    try {
      const convRows = await sql`
        SELECT id, title, title_locked FROM conversations
        WHERE id = ${conversationId}::uuid AND user_id = ${userId}::uuid
        LIMIT 1
      `;

      if (convRows.length === 0) {
        return fail(c, 404, 'CONVERSATION_NOT_FOUND', 'Percakapan tidak ditemukan.');
      }

      const msgRows = await sql`
        SELECT content
        FROM messages
        WHERE conversation_id = ${conversationId}::uuid
          AND role = 'user'
        ORDER BY created_at ASC
        LIMIT 1
      `;

      if (msgRows.length === 0) {
        return fail(
          c,
          400,
          'CONVERSATION_EMPTY',
          'Belum ada pesan untuk dijadikan judul.',
        );
      }

      const title = await tryGenerateConversationTitle(String(msgRows[0].content));
      if (!title) {
        return fail(c, 502, 'GENERATE_TITLE_FAILED', 'AI gagal membuat judul.');
      }

      await sql`
        UPDATE conversations
        SET title = ${title}, title_locked = FALSE, updated_at = NOW()
        WHERE id = ${conversationId}::uuid AND user_id = ${userId}::uuid
      `;

      return ok(c, { id: conversationId, title });
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.error('[GenerateTitleError]', err);
      return fail(
        c,
        500,
        'GENERATE_TITLE_FAILED',
        'Gagal membuat judul percakapan.',
      );
    }
  },
);

// POST /api/v1/chat/conversations/:id/regenerate
chat.post(
  '/conversations/:id/regenerate',
  validateParam(uuidParamSchema),
  validateJson(regenerateSchema),
  async (c) => {
    const userId = c.get('userId');
    const { id: conversationId } = c.req.valid('param');
    const body = c.req.valid('json');
    const env = getEnv();

    try {
      const convRows = await sql`
        SELECT id
        FROM conversations
        WHERE id = ${conversationId}::uuid AND user_id = ${userId}::uuid
        LIMIT 1
      `;

      if (convRows.length === 0) {
        return fail(c, 404, 'CONVERSATION_NOT_FOUND', 'Percakapan tidak ditemukan.');
      }

      await enforceDailyAiLimit(userId);

      const latestRows = await sql`
        SELECT id, role
        FROM messages
        WHERE conversation_id = ${conversationId}::uuid
        ORDER BY created_at DESC
        LIMIT 1
      `;

      if (latestRows.length > 0 && latestRows[0].role === 'assistant') {
        await sql`
          DELETE FROM messages
          WHERE id = ${String(latestRows[0].id)}::uuid
        `;
      }

      const contextRows = await sql`
        SELECT role, content
        FROM messages
        WHERE conversation_id = ${conversationId}::uuid
          AND role IN ('user', 'assistant')
        ORDER BY created_at DESC
        LIMIT ${env.AI_CONTEXT_MESSAGES}
      `;

      if (contextRows.length === 0) {
        return fail(
          c,
          400,
          'NO_USER_MESSAGE',
          'Tidak ada pesan pengguna untuk dibuatkan ulang jawabannya.',
        );
      }

      const aiMessages: AiMessage[] = contextRows.reverse().map((row) => ({
        role: row.role === 'assistant' ? 'assistant' : 'user',
        content: String(row.content),
      }));

      const { systemPrompt, nowReadableText } = await resolveUnifiedSystemPrompt(userId);
      const lastUserText = String(
        [...aiMessages].reverse().find((m) => m.role === 'user')?.content ?? '',
      );
      const isSimplePrompt = isSimpleCasualPrompt(lastUserText);

      if (!body.stream) {
        const { systemPrompt: finalSystemPrompt, sources } =
          await augmentPromptWithWebSearchIfNeeded({
            systemPrompt,
            userText: lastUserText,
            nowReadable: nowReadableText,
          });

        const aiResult = await generate({
          system: finalSystemPrompt,
          messages: aiMessages,
          fastMode: isSimplePrompt,
          taskKind: 'chat',
        });

        const { cleanText, action: actionMeta } = extractActionFromText(aiResult.text);
        const metaJson = buildAssistantMetaJson(actionMeta, sources);

        const savedRows = await sql`
          INSERT INTO messages (conversation_id, role, content, model, input_tokens, output_tokens, meta)
          VALUES (
            ${conversationId}::uuid,
            'assistant',
            ${cleanText},
            ${aiResult.model},
            ${aiResult.usage.inputTokens},
            ${aiResult.usage.outputTokens},
            ${metaJson}::jsonb
          )
          RETURNING id, conversation_id, role, content, attachments, model, input_tokens, output_tokens, meta, created_at
        `;

        await sql`
          UPDATE conversations
          SET last_message_at = NOW(), updated_at = NOW()
          WHERE id = ${conversationId}::uuid
        `;

        return ok(c, {
          conversationId,
          assistantMessage: serializeMessage(savedRows[0] as DbMessageRow),
        });
      }

      return streamSSE(c, async (sse) => {
        const abortController = new AbortController();
        const rawSignal = c.req.raw.signal;
        const onRawAbort = () => abortController.abort();
        if (rawSignal.aborted) {
          abortController.abort();
        } else {
          rawSignal.addEventListener('abort', onRawAbort, { once: true });
        }
        sse.onAbort(() => abortController.abort());

        await sse.writeSSE({
          event: 'status',
          data: JSON.stringify({
            phase: 'thinking',
            detail: 'Memahami ulang pertanyaan...',
          }),
        });

        const streamFilter = new TaskmateActionStreamFilter(async () => {
          if (!abortController.signal.aborted) {
            await sse.writeSSE({
              event: 'status',
              data: JSON.stringify({
                phase: 'preparing_todos',
                detail: 'Menyiapkan daftar tugas...',
              }),
            });
          }
        });

        let completedNormally = false;

        try {
          const { systemPrompt: finalSystemPrompt, sources } =
            await augmentPromptWithWebSearchIfNeeded({
              systemPrompt,
              userText: lastUserText,
              nowReadable: nowReadableText,
              signal: abortController.signal,
              onSearching: async (query) => {
                if (!abortController.signal.aborted) {
                  await sse.writeSSE({
                    event: 'status',
                    data: JSON.stringify({
                      phase: 'searching_web',
                      detail: `Mencari di internet: "${query}"...`,
                      query,
                    }),
                  });
                }
              },
              onAnalyzing: async (didSearch) => {
                if (didSearch && !abortController.signal.aborted) {
                  await sse.writeSSE({
                    event: 'status',
                    data: JSON.stringify({
                      phase: 'analyzing',
                      detail: 'Menganalisa hasil pencarian & menyusun jawaban...',
                    }),
                  });
                }
              },
            });

          for await (const event of generateStream(
            {
              system: finalSystemPrompt,
              messages: aiMessages,
              fastMode: isSimplePrompt,
              taskKind: 'chat',
            },
            { signal: abortController.signal },
          )) {
            if (abortController.signal.aborted) break;

            if (event.type === 'delta') {
              const visibleDelta = await streamFilter.push(event.text);
              if (visibleDelta.length > 0) {
                await sse.writeSSE({
                  event: 'delta',
                  data: JSON.stringify({ text: visibleDelta }),
                });
              }
            } else if (event.type === 'done') {
              completedNormally = true;
              const { remainingText, cleanText, action: actionMeta } =
                streamFilter.finalize();
              if (remainingText.length > 0) {
                await sse.writeSSE({
                  event: 'delta',
                  data: JSON.stringify({ text: remainingText }),
                });
              }

              const metaJson = buildAssistantMetaJson(actionMeta, sources);

              const savedRows = await sql`
                INSERT INTO messages (conversation_id, role, content, model, input_tokens, output_tokens, meta)
                VALUES (
                  ${conversationId}::uuid,
                  'assistant',
                  ${cleanText},
                  ${event.model},
                  ${event.usage.inputTokens},
                  ${event.usage.outputTokens},
                  ${metaJson}::jsonb
                )
                RETURNING id
              `;
              const assistantMessageId = String(savedRows[0].id);

              await sql`
                UPDATE conversations
                SET last_message_at = NOW(), updated_at = NOW()
                WHERE id = ${conversationId}::uuid
              `;

              if (sources.length > 0) {
                await sse.writeSSE({
                  event: 'sources',
                  data: JSON.stringify({
                    messageId: assistantMessageId,
                    sources,
                  }),
                });
              }

              if (actionMeta) {
                await sse.writeSSE({
                  event: 'action',
                  data: JSON.stringify(
                    actionMeta.type === 'propose_todos'
                      ? {
                          messageId: assistantMessageId,
                          type: actionMeta.type,
                          status: actionMeta.status,
                          todos: actionMeta.todos,
                        }
                      : {
                          messageId: assistantMessageId,
                          type: actionMeta.type,
                          status: actionMeta.status,
                          operations: actionMeta.operations,
                        },
                  ),
                });
              }

              await sse.writeSSE({
                event: 'done',
                data: JSON.stringify({
                  assistantMessageId,
                  model: event.model,
                  finishReason: event.finishReason,
                  usage: event.usage,
                }),
              });
            }
          }

          if (!completedNormally) {
            const partial = streamFilter.finalize().cleanText;
            if (partial.length > 0) {
              const stoppedMeta = JSON.stringify({ stopped: true });
              await sql`
                INSERT INTO messages (conversation_id, role, content, meta)
                VALUES (${conversationId}::uuid, 'assistant', ${partial}, ${stoppedMeta}::jsonb)
              `;
            }
          }
        } catch (err) {
          const code = err instanceof AppError ? err.code : 'AI_STREAM_ERROR';
          const message =
            err instanceof AppError
              ? err.message
              : 'Terjadi gangguan saat mengulang respons AI.';
          if (!abortController.signal.aborted) {
            await sse.writeSSE({
              event: 'error',
              data: JSON.stringify({ code, message }),
            });
          }
        } finally {
          rawSignal.removeEventListener('abort', onRawAbort);
        }
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.error('[RegenerateError]', err);
      return fail(c, 500, 'REGENERATE_FAILED', 'Gagal mengulang jawaban AI.');
    }
  },
);

// DELETE /api/v1/chat/messages/:id
chat.delete('/messages/:id', validateParam(uuidParamSchema), async (c) => {
  const userId = c.get('userId');
  const { id } = c.req.valid('param');

  try {
    const deleted = await sql`
      DELETE FROM messages m
      USING conversations c
      WHERE m.id = ${id}::uuid
        AND m.conversation_id = c.id
        AND c.user_id = ${userId}::uuid
      RETURNING m.id
    `;

    if (deleted.length === 0) {
      return fail(c, 404, 'MESSAGE_NOT_FOUND', 'Pesan tidak ditemukan.');
    }

    return ok(c, { id, deleted: true });
  } catch (err) {
    console.error('[DeleteMessageError]', err);
    return fail(c, 500, 'DELETE_MESSAGE_FAILED', 'Gagal menghapus pesan.');
  }
});

export default chat;
