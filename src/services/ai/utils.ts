import { AppError } from '../../lib/response.js';
import type { AiMessage, AiPart } from './types.js';

export function isTextMimeType(mimeType: string): boolean {
  const lower = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  return (
    lower.startsWith('text/') ||
    lower === 'application/json' ||
    lower === 'application/xml'
  );
}

/**
 * Mengubah file teks (txt/csv/json/md) menjadi teks biasa dan memvalidasi dukungan lampiran biner per provider.
 */
export function normalizeMessagesAttachments(
  messages: AiMessage[],
  options: {
    supportsImageUrl: boolean;
    supportsPdf: boolean;
  },
): AiMessage[] {
  return messages.map((msg) => {
    if (typeof msg.content === 'string') {
      return msg;
    }

    const normalizedParts: AiPart[] = [];

    for (const part of msg.content) {
      if (part.type === 'text') {
        normalizedParts.push(part);
        continue;
      }

      if (part.type === 'image') {
        if (!part.data && part.url && !options.supportsImageUrl) {
          throw new AppError(
            415,
            'ATTACHMENT_NOT_SUPPORTED',
            'Provider AI aktif memerlukan gambar dalam format base64.',
          );
        }
        normalizedParts.push(part);
        continue;
      }

      if (part.type === 'file') {
        if (isTextMimeType(part.mimeType)) {
          const decoded = Buffer.from(part.data, 'base64').toString('utf8');
          const label = part.name ? `[Lampiran: ${part.name}]` : '[Lampiran teks]';
          normalizedParts.push({
            type: 'text',
            text: `${label}\n${decoded}`,
          });
          continue;
        }

        if (part.mimeType.toLowerCase() === 'application/pdf' && options.supportsPdf) {
          normalizedParts.push(part);
          continue;
        }

        throw new AppError(
          415,
          'ATTACHMENT_NOT_SUPPORTED',
          `Lampiran bertipe "${part.mimeType}" tidak didukung oleh provider AI aktif.`,
        );
      }
    }

    return { role: msg.role, content: normalizedParts };
  });
}

/**
 * Menghapus blok <think>...</think> dari output model reasoning seperti DeepSeek R1 / QwQ.
 */
export function stripThinkBlocks(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

/**
 * Filter streaming state agar konten di dalam <think>...</think> tidak pernah terkirim ke klien.
 */
export class ThinkStreamFilter {
  private insideThink = false;
  private carry = '';

  public push(chunk: string): string {
    let buffer = this.carry + chunk;
    this.carry = '';
    let output = '';

    while (buffer.length > 0) {
      if (this.insideThink) {
        const closeIdx = buffer.toLowerCase().indexOf('</think>');
        if (closeIdx === -1) {
          // Simpan 8 karakter terakhir untuk mendeteksi </think> yang terpotong antar chunk
          this.carry = buffer.slice(-8);
          return output;
        }
        buffer = buffer.slice(closeIdx + '</think>'.length);
        this.insideThink = false;
      } else {
        const openIdx = buffer.toLowerCase().indexOf('<think>');
        if (openIdx === -1) {
          // Sisakan maksimal 6 karakter terakhir jika berpotensi awal tag <think>
          const lastLt = buffer.lastIndexOf('<');
          if (lastLt !== -1 && buffer.length - lastLt < 7) {
            output += buffer.slice(0, lastLt);
            this.carry = buffer.slice(lastLt);
          } else {
            output += buffer;
          }
          return output;
        }
        output += buffer.slice(0, openIdx);
        buffer = buffer.slice(openIdx + '<think>'.length);
        this.insideThink = true;
      }
    }

    return output;
  }

  public flush(): string {
    if (this.insideThink) {
      this.carry = '';
      return '';
    }
    const rest = this.carry;
    this.carry = '';
    return rest;
  }
}
