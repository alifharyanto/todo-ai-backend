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

export type ProposedTodoItem = z.infer<typeof proposedTodoItemSchema>;

export interface ProposeTodosActionMeta {
  type: 'propose_todos';
  status: 'pending' | 'saved' | 'dismissed';
  todos: ProposedTodoItem[];
  savedTodoIds?: string[];
}

const FENCE_OPEN = '```taskmate-todos';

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

/**
 * Ekstrak & hapus blok ```taskmate-todos ... ``` dari respons AI lengkap (mode non-stream).
 */
export function extractProposedTodosFromText(fullText: string): {
  cleanText: string;
  todos: ProposedTodoItem[] | null;
} {
  const regex = /```taskmate-todos\s*([\s\S]*?)```/i;
  const match = fullText.match(regex);
  if (!match) {
    // Jika masih ada blok tak tertutup di akhir, bersihkan saja tanpa aksi
    const unclosedIdx = fullText.toLowerCase().indexOf(FENCE_OPEN);
    if (unclosedIdx !== -1) {
      return {
        cleanText: fullText.slice(0, unclosedIdx).trim(),
        todos: null,
      };
    }
    return { cleanText: fullText.trim(), todos: null };
  }

  const todos = parseProposedTodosBlock(match[1] ?? '');
  const cleanText = fullText.replace(regex, '').trim();
  return { cleanText, todos };
}

/**
 * Filter stream SSE agar potongan awal ```taskmate-todos tidak pernah bocor ke klien,
 * sedangkan blok kode biasa (```js, ```python, dll.) tetap diteruskan normal.
 */
export class TaskmateActionStreamFilter {
  private holdback = '';
  private capturingAction = false;
  private actionBuffer = '';
  private cleanAccumulated = '';
  private readonly onPreparingTodos?: () => Promise<void> | void;
  private preparingSignaled = false;

  constructor(onPreparingTodos?: () => Promise<void> | void) {
    this.onPreparingTodos = onPreparingTodos;
  }

  public async push(chunk: string): Promise<string> {
    if (this.capturingAction) {
      this.actionBuffer += chunk;
      return '';
    }

    const combined = this.holdback + chunk;
    this.holdback = '';

    const lower = combined.toLowerCase();
    const fullOpenIdx = lower.indexOf(FENCE_OPEN);

    if (fullOpenIdx !== -1) {
      const beforeBlock = combined.slice(0, fullOpenIdx);
      const afterOpen = combined.slice(fullOpenIdx + FENCE_OPEN.length);

      this.capturingAction = true;
      this.actionBuffer = afterOpen;
      this.cleanAccumulated += beforeBlock;

      if (!this.preparingSignaled) {
        this.preparingSignaled = true;
        await this.onPreparingTodos?.();
      }
      return beforeBlock;
    }

    // Cek apakah akhir string cocok sebagai prefix dari "```taskmate-todos"
    const maxCheck = Math.min(combined.length, FENCE_OPEN.length - 1);
    let prefixHoldLen = 0;
    for (let len = maxCheck; len >= 1; len -= 1) {
      const tailLower = lower.slice(lower.length - len);
      if (FENCE_OPEN.startsWith(tailLower)) {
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
    todos: ProposedTodoItem[] | null;
  } {
    if (this.capturingAction) {
      const closeIdx = this.actionBuffer.indexOf('```');
      const rawJson =
        closeIdx !== -1
          ? this.actionBuffer.slice(0, closeIdx)
          : this.actionBuffer;
      const todos = parseProposedTodosBlock(rawJson);

      return {
        remainingText: '',
        cleanText: this.cleanAccumulated.trim(),
        todos,
      };
    }

    const remainingText = this.holdback;
    this.holdback = '';
    this.cleanAccumulated += remainingText;

    return {
      remainingText,
      cleanText: this.cleanAccumulated.trim(),
      todos: null,
    };
  }
}
