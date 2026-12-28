/**
 * Parser teks durasi bebas (Bahasa Indonesia & Inggris) menjadi timestamp kedaluwarsa.
 * Contoh: "30 MENIT", "2 jam", "1 HARI", "7 days", "1 minggu", "1 bulan".
 */
export function parseDurationToExpiry(raw?: string | null): {
  expiresAt: string | null;
  normalizedText: string | null;
} {
  const input = (raw ?? '').trim();
  if (!input) return { expiresAt: null, normalizedText: null };

  const match = input.match(
    /^(\d+(?:[.,]\d+)?)\s*(detik|dtk|sec|secs|second|seconds|menit|mnt|min|mins|minute|minutes|jam|hr|hrs|hour|hours|hari|day|days|minggu|mgg|week|weeks|bulan|bln|month|months|tahun|thn|year|years)$/i,
  );

  if (!match) {
    // Jika admin mengetik teks bebas lain, tetap simpan teksnya tanpa auto-expiry
    return { expiresAt: null, normalizedText: input };
  }

  const amount = Number(match[1].replace(',', '.'));
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) {
    return { expiresAt: null, normalizedText: input };
  }

  let ms = 0;
  let labelUnit = unit;
  if (/^(detik|dtk|sec|secs|second|seconds)$/.test(unit)) {
    ms = amount * 1000;
    labelUnit = 'detik';
  } else if (/^(menit|mnt|min|mins|minute|minutes)$/.test(unit)) {
    ms = amount * 60 * 1000;
    labelUnit = 'menit';
  } else if (/^(jam|hr|hrs|hour|hours)$/.test(unit)) {
    ms = amount * 60 * 60 * 1000;
    labelUnit = 'jam';
  } else if (/^(hari|day|days)$/.test(unit)) {
    ms = amount * 24 * 60 * 60 * 1000;
    labelUnit = 'hari';
  } else if (/^(minggu|mgg|week|weeks)$/.test(unit)) {
    ms = amount * 7 * 24 * 60 * 60 * 1000;
    labelUnit = 'minggu';
  } else if (/^(bulan|bln|month|months)$/.test(unit)) {
    ms = amount * 30 * 24 * 60 * 60 * 1000;
    labelUnit = 'bulan';
  } else if (/^(tahun|thn|year|years)$/.test(unit)) {
    ms = amount * 365 * 24 * 60 * 60 * 1000;
    labelUnit = 'tahun';
  }

  return {
    expiresAt: ms > 0 ? new Date(Date.now() + ms).toISOString() : null,
    normalizedText: `${amount} ${labelUnit}`,
  };
}

export interface ParsedDeviceInfo {
  deviceLabel: string;
  os: string;
  client: string;
  deviceType: 'mobile' | 'desktop' | 'unknown';
}

export function parseUserAgent(uaRaw?: string | null): ParsedDeviceInfo {
  const ua = (uaRaw ?? '').trim();
  if (!ua) {
    return {
      deviceLabel: 'Perangkat tidak diketahui',
      os: '—',
      client: '—',
      deviceType: 'unknown',
    };
  }

  let os = '—';
  let deviceType: 'mobile' | 'desktop' | 'unknown' = 'unknown';

  if (/android/i.test(ua)) {
    const v = ua.match(/android\s+([\d.]+)/i)?.[1];
    os = v ? `Android ${v}` : 'Android';
    deviceType = 'mobile';
  } else if (/iphone|ipad|ipod/i.test(ua)) {
    const v = ua.match(/OS\s+([\d_]+)/i)?.[1]?.replace(/_/g, '.');
    os = v ? `iOS ${v}` : 'iOS';
    deviceType = 'mobile';
  } else if (/windows nt 10\.0/i.test(ua)) {
    os = 'Windows 10/11';
    deviceType = 'desktop';
  } else if (/windows/i.test(ua)) {
    os = 'Windows';
    deviceType = 'desktop';
  } else if (/mac os x/i.test(ua)) {
    os = 'macOS';
    deviceType = 'desktop';
  } else if (/linux/i.test(ua)) {
    os = 'Linux';
    deviceType = 'desktop';
  }

  let client = 'Aplikasi FX Movie';
  if (/electron/i.test(ua)) client = 'FX Movie Desktop (Electron)';
  else if (/expo|okhttp|reactnative|dalvik/i.test(ua)) client = 'FX Movie Android';
  else if (/edg\//i.test(ua)) client = 'Microsoft Edge';
  else if (/chrome\//i.test(ua)) client = 'Google Chrome';
  else if (/firefox\//i.test(ua)) client = 'Mozilla Firefox';
  else if (/safari\//i.test(ua)) client = 'Safari';

  // Ambil model HP Android bila tercantum (mis. "SM-A546E", "Redmi Note 12")
  const modelMatch = ua.match(/Android\s+[\d.]+;\s*([^;)]+)\s*(?:Build\/|\))/i)?.[1]?.trim();
  const deviceLabel =
    modelMatch && modelMatch.toLowerCase() !== 'k'
      ? `${modelMatch} (${os})`
      : os !== '—'
        ? `${client} • ${os}`
        : ua.slice(0, 60);

  return { deviceLabel, os, client, deviceType };
}

export interface IpGeoInfo {
  ip: string;
  country: string | null;
  region: string | null;
  city: string | null;
  isp: string | null;
  label: string;
}

const geoCache = new Map<string, { data: IpGeoInfo; expiresAt: number }>();

function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '').trim();
  return (
    !clean ||
    clean === 'unknown' ||
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === 'localhost' ||
    clean.startsWith('10.') ||
    clean.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(clean)
  );
}

export async function lookupIpRegion(rawIp?: string | null): Promise<IpGeoInfo> {
  const cleanIp = (rawIp ?? '').replace(/^::ffff:/i, '').split(',')[0]?.trim() ?? '';
  if (isPrivateIp(cleanIp)) {
    return {
      ip: cleanIp || '—',
      country: 'Lokal',
      region: 'Jaringan Lokal',
      city: null,
      isp: null,
      label: 'Lokal / Private Network',
    };
  }

  const cached = geoCache.get(cleanIp);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(
      `http://ip-api.com/json/${encodeURIComponent(cleanIp)}?fields=status,country,regionName,city,isp`,
      { signal: controller.signal },
    );
    if (!res.ok) throw new Error('geo failed');
    const json = (await res.json()) as {
      status?: string;
      country?: string;
      regionName?: string;
      city?: string;
      isp?: string;
    };
    if (json.status !== 'success') throw new Error('geo status');

    const parts = [json.city, json.regionName, json.country].filter(Boolean);
    const info: IpGeoInfo = {
      ip: cleanIp,
      country: json.country ?? null,
      region: json.regionName ?? null,
      city: json.city ?? null,
      isp: json.isp ?? null,
      label: parts.join(', ') || 'Tidak diketahui',
    };
    geoCache.set(cleanIp, { data: info, expiresAt: Date.now() + 60 * 60 * 1000 });
    return info;
  } catch {
    return {
      ip: cleanIp,
      country: null,
      region: null,
      city: null,
      isp: null,
      label: 'Region tidak tersedia',
    };
  } finally {
    clearTimeout(timer);
  }
}
