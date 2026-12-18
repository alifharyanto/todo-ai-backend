import fs from 'node:fs';
import path from 'node:path';
import type { AiPersonalization } from '../services/todoContext.js';

export interface TodoPromptContextItem {
  id: string;
  title: string;
  description: string | null;
  category: string;
  status: string;
  deadlineLocal: string | null;
  deadlineHasTime: boolean;
  relative: string;
  daysUntil: number | null;
  hoursUntil: number | null;
  overdue: boolean;
}

export interface ReminderSlotPromptItem {
  id: string;
  kind: 'before_24h' | 'before_3h' | 'overdue' | 'digest_morning' | 'digest_evening';
  todoTitle: string | null;
  relativeLabel: string;
  summaryTitles?: string[];
  extraCount?: number;
}

interface SysPromptEntry {
  description?: string;
  template: string;
}

interface SysPromptConfig {
  chat: SysPromptEntry;
  todo_extract: SysPromptEntry;
  todo_analyze: SysPromptEntry;
  generate_title: SysPromptEntry;
  home_greetings: SysPromptEntry;
  reminder_texts: SysPromptEntry;
}

let cachedPrompts: SysPromptConfig | null = null;

function loadSysPrompts(): SysPromptConfig {
  if (cachedPrompts) return cachedPrompts;
  try {
    const fileUrl = new URL('./SYS_PROMPT.json', import.meta.url);
    const raw = fs.readFileSync(fileUrl, 'utf8');
    cachedPrompts = JSON.parse(raw) as SysPromptConfig;
    return cachedPrompts;
  } catch {
    const fallbackPath = path.join(process.cwd(), 'src', 'config', 'SYS_PROMPT.json');
    const raw = fs.readFileSync(fallbackPath, 'utf8');
    cachedPrompts = JSON.parse(raw) as SysPromptConfig;
    return cachedPrompts;
  }
}

function renderTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replaceAll(`{{${key}}}`, value);
  }
  return result;
}

function buildPersonalizationBlock(prefs?: AiPersonalization): string {
  if (!prefs) return '';

  const styleMap: Record<AiPersonalization['languageStyle'], string> = {
    seimbang: 'Seimbang, santai namun tetap sopan dan jelas',
    formal: 'Formal, rapi, dan profesional (gunakan saya/Anda jika cocok)',
    santai: 'Santai, akrab, dan luwes seperti teman bicara',
    ringkas: 'Sangat ringkas, padat, langsung ke poin utama',
    suportif: 'Hangat, empatik, dan menyemangati dengan tenang',
  };

  const emojiMap: Record<AiPersonalization['emojiLevel'], string> = {
    tidak_ada: 'Jangan gunakan emoji dalam balasan.',
    sedikit: 'Boleh pakai 1-2 emoji ringan jika relevan.',
    banyak: 'Gunakan cukup banyak emoji yang ekspresif dan sesuai konteks dalam balasan.',
  };

  const lines = [
    '',
    'PERSONALISASI PENGGUNA (DATA PREFERENSI):',
    `- Nama asisten yang dipakai: ${prefs.aiName}`,
    `- Gaya bahasa: ${styleMap[prefs.languageStyle]}`,
    `- Preferensi emoji: ${emojiMap[prefs.emojiLevel]}`,
  ];

  if (prefs.customPrompt) {
    lines.push(`- Instruksi khusus dari pengguna: ${prefs.customPrompt}`);
  }
  if (prefs.importedMemory) {
    lines.push(`- Memori/konteks yang diimpor pengguna dari AI lain:\n${prefs.importedMemory}`);
  }
  lines.push(
    '- Catatan: terapkan nama, gaya bahasa, preferensi emoji, dan konteks di atas selama tidak melanggar aturan keamanan data dan format blok taskmate-todos.',
    '',
  );

  return lines.join('\n');
}

/**
 * Menyusun system prompt terpadu untuk chatbot (selalu menyertakan Todo List user + kategori + waktu lokal).
 */
export function buildUnifiedChatPrompt(params: {
  todos: TodoPromptContextItem[];
  categories: string[];
  nowIso: string;
  nowReadable: string;
  timezone: string;
  firstName: string;
  personalization?: AiPersonalization;
}): string {
  const prompts = loadSysPrompts();
  return renderTemplate(prompts.chat.template, {
    aiName: params.personalization?.aiName || 'FX Intelligence',
    personalizationBlock: buildPersonalizationBlock(params.personalization),
    nowIso: params.nowIso,
    nowReadable: params.nowReadable,
    timezone: params.timezone,
    firstName: params.firstName,
    categoriesJson: JSON.stringify(params.categories),
    todosJson: JSON.stringify(params.todos, null, 2),
  });
}

export function buildTodoExtractPrompt(params: {
  nowIso: string;
  nowReadable: string;
  timezone: string;
  categories: string[];
}): string {
  const prompts = loadSysPrompts();
  return renderTemplate(prompts.todo_extract.template, {
    nowIso: params.nowIso,
    nowReadable: params.nowReadable,
    timezone: params.timezone,
    categoriesJson: JSON.stringify(params.categories),
  });
}

export function buildTodoAnalyzePrompt(params: {
  todos: TodoPromptContextItem[];
  nowIso: string;
  nowReadable: string;
  timezone: string;
}): string {
  const prompts = loadSysPrompts();
  return renderTemplate(prompts.todo_analyze.template, {
    nowIso: params.nowIso,
    nowReadable: params.nowReadable,
    timezone: params.timezone,
    todosJson: JSON.stringify(params.todos, null, 2),
  });
}

export function getTitleGeneratorPrompt(): string {
  return loadSysPrompts().generate_title.template;
}

export function buildHomeGreetingsPrompt(params: {
  nowReadable: string;
  timezone: string;
  dayPart: string;
  firstName: string;
}): string {
  const prompts = loadSysPrompts();
  return renderTemplate(prompts.home_greetings.template, {
    nowReadable: params.nowReadable,
    timezone: params.timezone,
    dayPart: params.dayPart,
    firstName: params.firstName,
  });
}

export function buildReminderTextsPrompt(params: {
  nowReadable: string;
  timezone: string;
  slots: ReminderSlotPromptItem[];
}): string {
  const prompts = loadSysPrompts();
  return renderTemplate(prompts.reminder_texts.template, {
    nowReadable: params.nowReadable,
    timezone: params.timezone,
    slotsJson: JSON.stringify(params.slots),
  });
}
