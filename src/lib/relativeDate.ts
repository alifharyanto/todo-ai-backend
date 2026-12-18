// Helper tanggal relatif berbasis selisih HARI KALENDER di zona waktu pengguna.
// File ini disalin identik antara backend dan frontend.

const DAY_NAMES_UPPER = [
  'MINGGU',
  'SENIN',
  'SELASA',
  'RABU',
  'KAMIS',
  'JUMAT',
  'SABTU',
] as const;

const DAY_NAMES_TITLE = [
  'Minggu',
  'Senin',
  'Selasa',
  'Rabu',
  'Kamis',
  'Jumat',
  'Sabtu',
] as const;

const MONTH_NAMES_SHORT_UPPER = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MEI',
  'JUN',
  'JUL',
  'AGU',
  'SEP',
  'OKT',
  'NOV',
  'DES',
] as const;

const MONTH_NAMES_LONG_TITLE = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
] as const;

export interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function safeTimezone(tz: string): string {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return tz;
  } catch {
    return 'Asia/Jakarta';
  }
}

function toDate(value: Date | string): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function getZonedParts(dateInput: Date | string, tz = 'Asia/Jakarta'): ZonedDateParts {
  const date = toDate(dateInput) ?? new Date();
  const timeZone = safeTimezone(tz);

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) {
    map[part.type] = part.value;
  }

  const rawHour = Number(map.hour ?? '0');
  return {
    year: Number(map.year ?? '1970'),
    month: Number(map.month ?? '1'),
    day: Number(map.day ?? '1'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(map.minute ?? '0'),
    dayOfWeek: WEEKDAY_MAP[map.weekday ?? 'Sun'] ?? 0,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatTimeDot(parts: ZonedDateParts): string {
  return `${pad2(parts.hour)}.${pad2(parts.minute)}`;
}

/**
 * Selisih hari kalender (deadline - now) di zona waktu pengguna.
 */
export function daysUntil(
  deadline: Date | string | null | undefined,
  now: Date | string = new Date(),
  tz = 'Asia/Jakarta',
): number | null {
  if (!deadline) return null;
  const dDate = toDate(deadline);
  const nDate = toDate(now);
  if (!dDate || !nDate) return null;

  const dParts = getZonedParts(dDate, tz);
  const nParts = getZonedParts(nDate, tz);

  const dUtcDay = Date.UTC(dParts.year, dParts.month - 1, dParts.day);
  const nUtcDay = Date.UTC(nParts.year, nParts.month - 1, nParts.day);
  return Math.round((dUtcDay - nUtcDay) / (24 * 60 * 60 * 1000));
}

/**
 * Selisih jam eksak (deadline - now), dibulatkan ke 1 desimal.
 */
export function hoursUntil(
  deadline: Date | string | null | undefined,
  now: Date | string = new Date(),
): number | null {
  if (!deadline) return null;
  const dDate = toDate(deadline);
  const nDate = toDate(now);
  if (!dDate || !nDate) return null;

  const diffHours = (dDate.getTime() - nDate.getTime()) / (60 * 60 * 1000);
  return Math.round(diffHours * 10) / 10;
}

/**
 * Menentukan apakah tugas sudah melewati tenggat.
 * Jika hasTime = false, baru dianggap terlewat jika hari kalender sekarang > hari kalender deadline.
 */
export function isOverdue(
  deadline: Date | string | null | undefined,
  hasTime: boolean,
  now: Date | string = new Date(),
  tz = 'Asia/Jakarta',
): boolean {
  if (!deadline) return false;
  const dDate = toDate(deadline);
  const nDate = toDate(now);
  if (!dDate || !nDate) return false;

  if (!hasTime) {
    const dayDiff = daysUntil(dDate, nDate, tz);
    return dayDiff !== null && dayDiff < 0;
  }

  return dDate.getTime() < nDate.getTime();
}

/**
 * Format label tanggal relatif huruf kapital sesuai aturan TaskMate / FX Intelligence.
 */
export function relativeLabel(
  deadline: Date | string | null | undefined,
  hasTime = true,
  now: Date | string = new Date(),
  tz = 'Asia/Jakarta',
): string {
  if (!deadline) return 'TANPA TANGGAL';
  const dDate = toDate(deadline);
  const nDate = toDate(now);
  if (!dDate || !nDate) return 'TANPA TANGGAL';

  const dayDiff = daysUntil(dDate, nDate, tz);
  if (dayDiff === null) return 'TANPA TANGGAL';

  const overdue = isOverdue(dDate, hasTime, nDate, tz);
  if (overdue) {
    if (!hasTime) {
      return `TERLEWAT ${Math.max(1, Math.abs(dayDiff))} HARI`;
    }

    const diffMs = nDate.getTime() - dDate.getTime();
    const diffMinutes = Math.max(1, Math.floor(diffMs / (60 * 1000)));
    if (diffMinutes < 60) {
      return `TERLEWAT ${diffMinutes} MENIT`;
    }

    const diffHours = Math.floor(diffMs / (60 * 60 * 1000));
    if (diffHours < 24) {
      return `TERLEWAT ${diffHours} JAM`;
    }

    const diffDays = Math.max(1, Math.abs(dayDiff));
    return `TERLEWAT ${diffDays} HARI`;
  }

  const dParts = getZonedParts(dDate, tz);
  const nParts = getZonedParts(nDate, tz);
  const timeSuffix = hasTime ? `, ${formatTimeDot(dParts)}` : '';

  if (dayDiff === 0) {
    return `HARI INI${timeSuffix}`;
  }
  if (dayDiff === 1) {
    return `BESOK${timeSuffix}`;
  }
  if (dayDiff === 2) {
    return `LUSA${timeSuffix}`;
  }
  if (dayDiff >= 3 && dayDiff <= 6) {
    return `${DAY_NAMES_UPPER[dParts.dayOfWeek]}${timeSuffix}`;
  }

  const monthShort = MONTH_NAMES_SHORT_UPPER[dParts.month - 1] ?? 'JAN';
  const yearPart = dParts.year !== nParts.year ? ` ${dParts.year}` : '';
  return `${dParts.day} ${monthShort}${yearPart}${timeSuffix}`;
}

function getTzAbbreviation(date: Date, tz: string): string {
  const safeTz = safeTimezone(tz);
  if (safeTz === 'Asia/Jakarta' || safeTz === 'Asia/Pontianak') return 'WIB';
  if (safeTz === 'Asia/Makassar') return 'WITA';
  if (safeTz === 'Asia/Jayapura') return 'WIT';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: safeTz,
      timeZoneName: 'short',
    }).formatToParts(date);
    return parts.find((p) => p.type === 'timeZoneName')?.value ?? safeTz;
  } catch {
    return safeTz;
  }
}

/**
 * Format waktu sekarang yang mudah dibaca manusia: "Jumat, 18 Desember 2026, 14.05 WIB".
 */
export function nowReadable(
  now: Date | string = new Date(),
  tz = 'Asia/Jakarta',
): string {
  const date = toDate(now) ?? new Date();
  const parts = getZonedParts(date, tz);
  const dayName = DAY_NAMES_TITLE[parts.dayOfWeek] ?? 'Senin';
  const monthName = MONTH_NAMES_LONG_TITLE[parts.month - 1] ?? 'Januari';
  const tzAbbr = getTzAbbreviation(date, tz);

  return `${dayName}, ${parts.day} ${monthName} ${parts.year}, ${formatTimeDot(parts)} ${tzAbbr}`;
}

export type DayPart = 'pagi' | 'siang' | 'sore' | 'malam';

export function dayPart(
  now: Date | string = new Date(),
  tz = 'Asia/Jakarta',
): DayPart {
  const parts = getZonedParts(now, tz);
  if (parts.hour >= 5 && parts.hour < 11) return 'pagi';
  if (parts.hour >= 11 && parts.hour < 15) return 'siang';
  if (parts.hour >= 15 && parts.hour < 18) return 'sore';
  return 'malam';
}

export function formatDeadlineLocal(
  deadline: Date | string | null | undefined,
  hasTime = true,
  tz = 'Asia/Jakarta',
): string | null {
  if (!deadline) return null;
  const dDate = toDate(deadline);
  if (!dDate) return null;
  const p = getZonedParts(dDate, tz);
  const dateStr = `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
  return hasTime ? `${dateStr} ${pad2(p.hour)}:${pad2(p.minute)}` : dateStr;
}

export function formatLocalYmd(
  dateInput: Date | string = new Date(),
  tz = 'Asia/Jakarta',
): string {
  const p = getZonedParts(dateInput, tz);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}
