import { z } from 'zod';

const proposedTodoItemSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).nullable().optional().default(null),
  deadline: z.string().datetime({ offset: true }).nullable().optional().default(null),
  deadlineHasTime: z.boolean().optional().default(true),
  category: z.string().trim().min(1).max(30).optional().default('Pribadi'),
  estimatedMinutes: z.number().int().positive().max(1440).nullable().optional().default(null),
});

const taskmateTodosPayloadSchema = z.object({
  todos: z.array(proposedTodoItemSchema).min(1).max(20),
});

const todoUpdateOpSchema = z.object({
  op: z.literal('update'),
  todoId: z.string().uuid(),
  currentTitle: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  deadline: z.string().datetime({ offset: true }).nullable().optional(),
  deadlineHasTime: z.boolean().optional(),
  category: z.string().trim().min(1).max(30).optional(),
  status: z.enum(['belum', 'proses', 'selesai']).optional(),
});

const todoDeleteOpSchema = z.object({
  op: z.literal('delete'),
  todoId: z.string().uuid(),
  currentTitle: z.string().trim().min(1).max(200),
});

const taskmateOpsPayloadSchema = z.object({
  operations: z.array(z.union([todoUpdateOpSchema, todoDeleteOpSchema])).min(1).max(20),
});

export type ProposedTodoItem = z.infer<typeof proposedTodoItemSchema>;
export type TodoOperationItem =
  | z.infer<typeof todoUpdateOpSchema>
  | z.infer<typeof todoDeleteOpSchema>;

export interface ProposeTodosActionMeta {
  type: 'propose_todos';
  status: 'pending' | 'saved' | 'dismissed';
  todos: ProposedTodoItem[];
  savedTodoIds?: string[];
}

export interface ManageTodosActionMeta {
  type: 'manage_todos';
  status: 'pending' | 'saved' | 'dismissed';
  operations: TodoOperationItem[];
}

export type ChatMessageActionMeta = ProposeTodosActionMeta | ManageTodosActionMeta;

const FENCE_PREFIX = '```taskmate-';
const FENCE_TODOS = '```taskmate-todos';
const FENCE_OPS = '```taskmate-ops';

function parseProposedTodosBlock(rawJson: string): ProposedTodoItem[] | null {
  try {
    const parsed = JSON.parse(rawJson.trim()) as unknown;
    const validated = taskmateTodosPayloadSchema.safeParse(parsed);
    if (!validated.success) {
      return null;
    }
    return validated.data.todos.map((item) => ({
      ...item,
      deadlineHasTime: item.deadline ? item.deadlineHasTime : false,
    }));
  } catch {
    return null;
  }
}

function parseTodoOpsBlock(rawJson: string): TodoOperationItem[] | null {
  try {
    const parsed = JSON.parse(rawJson.trim()) as unknown;
    const validated = taskmateOpsPayloadSchema.safeParse(parsed);
    if (!validated.success) {
      return null;
    }
    return validated.data.operations;
  } catch {
    return null;
  }
}

/**
 * Ekstrak & hapus blok ```taskmate-todos atau ```taskmate-ops dari respons AI lengkap.
 */
export function extractActionFromText(fullText: string): {
  cleanText: string;
  action: ChatMessageActionMeta | null;
} {
  const todosRegex = /```taskmate-todos\s*([\s\S]*?)```/i;
  const opsRegex = /```taskmate-ops\s*([\s\S]*?)```/i;

  const opsMatch = fullText.match(opsRegex);
  if (opsMatch) {
    const operations = parseTodoOpsBlock(opsMatch[1] ?? '');
    const cleanText = fullText.replace(opsRegex, '').replace(todosRegex, '').trim();
    return {
      cleanText,
      action: operations
        ? { type: 'manage_todos', status: 'pending', operations }
        : null,
    };
  }

  const todosMatch = fullText.match(todosRegex);
  if (todosMatch) {
    const todos = parseProposedTodosBlock(todosMatch[1] ?? '');
    const cleanText = fullText.replace(todosRegex, '').trim();
    return {
      cleanText,
      action: todos
        ? { type: 'propose_todos', status: 'pending', todos }
        : null,
    };
  }

  // Jika masih ada blok tak tertutup di akhir, bersihkan saja tanpa aksi
  const unclosedIdx = fullText.toLowerCase().indexOf(FENCE_PREFIX);
  if (unclosedIdx !== -1) {
    return {
      cleanText: fullText.slice(0, unclosedIdx).trim(),
      action: null,
    };
  }

  return { cleanText: fullText.trim(), action: null };
}

/**
 * Filter stream SSE agar potongan awal ```taskmate-todos / ```taskmate-ops tidak pernah bocor ke klien,
 * sedangkan blok kode biasa (```js, ```python, dll.) tetap diteruskan normal.
 */
export class TaskmateActionStreamFilter {
  private holdback = '';
  private capturingKind: 'todos' | 'ops' | null = null;
  private actionBuffer = '';
  private cleanAccumulated = '';
  private readonly onPreparingTodos?: () => Promise<void> | void;
  private preparingSignaled = false;

  constructor(onPreparingTodos?: () => Promise<void> | void) {
    this.onPreparingTodos = onPreparingTodos;
  }

  public async push(chunk: string): Promise<string> {
    if (this.capturingKind) {
      this.actionBuffer += chunk;
      return '';
    }

    const combined = this.holdback + chunk;
    this.holdback = '';

    const lower = combined.toLowerCase();
    const todosIdx = lower.indexOf(FENCE_TODOS);
    const opsIdx = lower.indexOf(FENCE_OPS);

    let fullOpenIdx = -1;
    let openLen = 0;
    let kind: 'todos' | 'ops' | null = null;

    if (todosIdx !== -1 && (opsIdx === -1 || todosIdx <= opsIdx)) {
      fullOpenIdx = todosIdx;
      openLen = FENCE_TODOS.length;
      kind = 'todos';
    } else if (opsIdx !== -1) {
      fullOpenIdx = opsIdx;
      openLen = FENCE_OPS.length;
      kind = 'ops';
    }

    if (fullOpenIdx !== -1 && kind) {
      const beforeBlock = combined.slice(0, fullOpenIdx);
      const afterOpen = combined.slice(fullOpenIdx + openLen);

      this.capturingKind = kind;
      this.actionBuffer = afterOpen;
      this.cleanAccumulated += beforeBlock;

      if (!this.preparingSignaled) {
        this.preparingSignaled = true;
        await this.onPreparingTodos?.();
      }
      return beforeBlock;
    }

    // Tahan kemungkinan prefix dari "```taskmate-todos" atau "```taskmate-ops"
    const maxCheck = Math.min(combined.length, FENCE_TODOS.length - 1);
    let prefixHoldLen = 0;
    for (let len = maxCheck; len >= 1; len -= 1) {
      const tailLower = lower.slice(lower.length - len);
      if (FENCE_TODOS.startsWith(tailLower) || FENCE_OPS.startsWith(tailLower)) {
        prefixHoldLen = len;
        break;
      }
    }

    if (prefixHoldLen > 0) {
      const safeOut = combined.slice(0, combined.length - prefixHoldLen);
      this.holdback = combined.slice(combined.length - prefixHoldLen);
      this.cleanAccumulated += safeOut;
      return safeOut;
    }

    this.cleanAccumulated += combined;
    return combined;
  }

  public finalize(): {
    remainingText: string;
    cleanText: string;
    action: ChatMessageActionMeta | null;
  } {
    if (this.capturingKind) {
      const closeIdx = this.actionBuffer.indexOf('```');
      const rawJson =
        closeIdx !== -1
          ? this.actionBuffer.slice(0, closeIdx)
          : this.actionBuffer;

      let action: ChatMessageActionMeta | null = null;
      if (this.capturingKind === 'ops') {
        const operations = parseTodoOpsBlock(rawJson);
        if (operations) {
          action = { type: 'manage_todos', status: 'pending', operations };
        }
      } else {
        const todos = parseProposedTodosBlock(rawJson);
        if (todos) {
          action = { type: 'propose_todos', status: 'pending', todos };
        }
      }

      return {
        remainingText: '',
        cleanText: this.cleanAccumulated.trim(),
        action,
      };
    }

    const remainingText = this.holdback;
    this.holdback = '';
    this.cleanAccumulated += remainingText;

    return {
      remainingText,
      cleanText: this.cleanAccumulated.trim(),
      action: null,
    };
  }
}
