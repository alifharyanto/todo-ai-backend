import { FALLBACK_GREETINGS } from '../../../config/greetingsFallback.js';
import type {
  AiAdapter,
  AiGenerateInput,
  AiGenerateOutput,
  AiProviderConfig,
} from '../types.js';

function extractLastUserText(input: AiGenerateInput): string {
  const last = [...input.messages].reverse().find((m) => m.role === 'user');
  if (!last) return '';
  if (typeof last.content === 'string') return last.content;
  return last.content
    .filter((p) => p.type === 'text')
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('\n');
}

function buildMockChatText(userText: string): string {
  const lower = userText.toLowerCase();

  // Simulasi keluaran blok kode biasa (js/ts/python) untuk pengujian Markdown
  if (lower.includes('contoh kode') || lower.includes('javascript') || lower.includes('python')) {
    return [
      'Berikut contoh fungsi ringkasnya:',
      '',
      '```javascript',
      'function hitungPrioritas(tugas) {',
      '  return tugas.sort((a, b) => a.deadline - b.deadline);',
      '}',
      '```',
    ].join('\n');
  }

  // Simulasi AI mengusulkan pembuatan tugas beserta blok taskmate-todos
  if (
    lower.includes('besok') ||
    lower.includes('ingetin') ||
    lower.includes('tambahkan tugas') ||
    lower.includes('buatkan jadwal') ||
    lower.includes('buat jadwal')
  ) {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    tomorrow.setHours(10, 0, 0, 0);
    const title =
      userText
        .replace(/^tambahkan tugas:\s*/i, '')
        .replace(/^buatkan jadwal untuk hari ini:\s*/i, '')
        .trim()
        .slice(0, 80) || 'Tugas baru dari obrolan';

    const payload = {
      todos: [
        {
          title,
          description: null,
          deadline: tomorrow.toISOString(),
          deadlineHasTime: true,
          category: lower.includes('kuliah') || lower.includes('kalkulus') ? 'Kuliah' : 'Pribadi',
          estimatedMinutes: null,
        },
      ],
    };

    return [
      'Aku sudah menyiapkan draf tugas berikut untukmu. Silakan periksa di kartu bawah sebelum disimpan ke Todo List.',
      '',
      '```taskmate-todos',
      JSON.stringify(payload),
      '```',
    ].join('\n');
  }

  if (/curhat|stres|capek|sedih|lelah|bingung/.test(lower)) {
    return 'Kedengarannya berat banget ya, ketika semuanya terasa menumpuk sekaligus. Wajar kalau kamu merasa lelah. Dari semua itu, hal mana yang paling bikin kamu kepikiran sekarang?';
  }

  if (/prioritas|mana dulu|analisis|mepet|jadwal/.test(lower)) {
    return [
      'Ini urutan yang paling masuk akal berdasarkan tenggat tugasmu:',
      '',
      '1. **Selesaikan tugas dengan tenggat terdekat** lebih dulu di jam fokus pagi.',
      '2. **Lanjutkan tugas berikutnya** di siang hari dengan jeda singkat 10 menit.',
      '3. **Sisakan tugas fleksibel** untuk sore hari agar tetap tenang.',
      '',
      'Pelan-pelan, kamu pasti bisa selesaikan satu per satu.',
    ].join('\n');
  }

  return `Ini respons simulasi (mock) dari FX Intelligence untuk pesanmu: "${userText.slice(0, 120)}".`;
}

/**
 * Menghasilkan respons tiruan realistis sesuai taskKind atau konteks prompt untuk mode AI_API=mock.
 */
export function buildMockResponse(
  input: AiGenerateInput,
  cfg: AiProviderConfig,
): AiGenerateOutput {
  const sys = (input.system ?? '').toLowerCase();
  const userText = extractLastUserText(input);
  const taskKind = input.taskKind;

  let text = '';

  if (taskKind === 'greetings' || (input.responseFormat === 'json' && sys.includes('20 gaya bahasa'))) {
    text = JSON.stringify({ greetings: FALLBACK_GREETINGS });
  } else if (taskKind === 'reminders' || (input.responseFormat === 'json' && sys.includes('notifikasi pengingat'))) {
    const match = sys.match(/daftar slot \(json\):\s*(\[[\s\S]*?\]);/i);
    let slots: Array<{ id: string; kind: string; todoTitle?: string | null; relativeLabel?: string }> = [];
    if (match && match[1]) {
      try {
        slots = JSON.parse(match[1]) as typeof slots;
      } catch {
        slots = [];
      }
    }
    const items = slots.map((slot) => ({
      id: slot.id,
      title:
        slot.kind === 'overdue'
          ? 'Ada tugas terlewat'
          : slot.kind.startsWith('digest')
            ? 'Ringkasan jadwal hari ini'
            : 'Pengingat tugas',
      body: slot.todoTitle
        ? `${slot.todoTitle} (${slot.relativeLabel ?? 'segera'}).`
        : `Cek daftar tugasmu (${slot.relativeLabel ?? 'hari ini'}).`,
    }));
    text = JSON.stringify({ items });
  } else if (
    taskKind === 'analyze' ||
    (input.responseFormat === 'json' && sys.includes('analis prioritas') && sys.includes('ordered'))
  ) {
    const idMatches = Array.from(userText.matchAll(/"id"\s*:\s*"([0-9a-f-]{36})"/gi)).map(
      (m) => m[1],
    );
    const ordered = idMatches.map((todoId, idx) => {
      const priority = idx === 0 ? 'tinggi' : idx === 1 ? 'sedang' : 'rendah';
      const slots = [
        { start: '09:00', end: '10:30' },
        { start: '13:30', end: '15:00' },
        { start: '17:00', end: '17:30' },
      ];
      return {
        todoId,
        rank: idx + 1,
        priority,
        reason:
          priority === 'tinggi'
            ? 'Tenggat paling dekat dan berdampak tinggi.'
            : priority === 'sedang'
              ? 'Kerjakan setelah tugas prioritas utama beres.'
              : 'Jadwal fleksibel, bisa diselesaikan di waktu luang.',
        suggestedSlot: slots[idx] ?? null,
      };
    });
    text = JSON.stringify({
      ordered,
      overdue: [],
      encouragement:
        'Mulai dari satu tugas terpenting dulu agar ritme kerjamu tetap tenang dan terarah.',
    });
  } else if (
    taskKind === 'extract' ||
    (input.responseFormat === 'json' && sys.includes('ekstraksi tugas'))
  ) {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    tomorrow.setHours(10, 0, 0, 0);
    text = JSON.stringify({
      todos: [
        {
          title: userText.slice(0, 80) || 'Tugas baru dari catatan',
          description: null,
          deadline: tomorrow.toISOString(),
          deadlineHasTime: true,
          category: 'Kuliah',
          estimatedMinutes: null,
        },
      ],
    });
  } else if (taskKind === 'shortcuts' || sys.includes('rekomendasi shortcut')) {
    text = JSON.stringify({
      shortcuts: [
        {
          label: 'Tugas mana yang paling prioritas hari ini?',
          prompt: 'Tugas mana yang paling prioritas untuk kukerjakan hari ini?',
          icon: 'bolt',
        },
        {
          label: 'Ringkas jadwal besok',
          prompt: 'Ringkas jadwal dan tugasku untuk besok.',
          icon: 'calendar-days',
        },
      ],
    });
  } else if (taskKind === 'search_decide' || sys.includes('pencarian web')) {
    const lower = userText.toLowerCase();
    const needs = /(presiden|berita|terkini|terbaru|cuaca|kurs|harga|siapa\s+.*\s+sekarang)/.test(
      lower,
    );
    text = JSON.stringify({
      needSearch: needs,
      query: needs ? userText.slice(0, 100) : null,
    });
  } else if (taskKind === 'title' || sys.includes('judul percakapan')) {
    const words = userText
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .trim()
      .split(/\s+/)
      .slice(0, 4)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
    text = words.join(' ').slice(0, 60) || 'Rencana Tugas Harian';
  } else {
    text = buildMockChatText(userText);
  }

  const inputTokens = Math.max(10, Math.ceil((userText.length + sys.length) / 4));
  const outputTokens = Math.max(10, Math.ceil(text.length / 4));

  return {
    text,
    model: cfg.model || 'mock-fx-v1',
    provider: 'mock',
    finishReason: 'stop',
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    },
  };
}

export const mockAdapter: AiAdapter = {
  format: 'mock',
  buildRequest() {
    return { url: 'mock://local', headers: {}, body: {} };
  },
  parseResponse(json, cfg) {
    return buildMockResponse(json as AiGenerateInput, cfg);
  },
  parseStreamChunk() {
    return null;
  },
};
