import { generate } from './ai/index.js';
import { searchInternet } from './webSearch.js';

export interface CuratedShelfSpec {
  key: string;
  title: string;
  mediaType: 'movie' | 'tv';
  withGenres: string;
  withOriginCountry?: string;
  withOriginalLanguage?: string;
  sortBy: 'popularity.desc' | 'vote_average.desc';
  reason: string;
  suggestedTitles?: string[];
}

export interface PreferenceSelection {
  id: string;
  label: string;
  mediaType?: 'movie' | 'tv' | 'mixed';
  genreIds?: number[];
  originCountry?: string;
}

export interface CurationResult {
  available: boolean;
  skipped: boolean;
  statusMessages: string[];
  summary: string;
  shelves: CuratedShelfSpec[];
  recommendedTitles: string[];
  provider?: string;
  model?: string;
  reason?: string;
}

const VALID_MOVIE_GENRE_IDS = new Set([
  28, 12, 16, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 53, 10752, 37,
]);

const VALID_TV_GENRE_IDS = new Set([
  10759, 16, 35, 80, 99, 18, 10751, 10762, 9648, 10763, 10764, 10765, 10766, 10767, 10768, 37,
]);

const ALLOWED_COUNTRIES = new Set(['ID', 'KR', 'JP', 'US', 'GB', 'TH', 'CN', 'TW', 'FR', 'ES']);
const ALLOWED_LANGS = new Set(['id', 'ko', 'ja', 'en', 'th', 'zh', 'fr', 'es']);

function stripAiMentions(text: string): string {
  return text
    .replace(/\bFX\s*Intelligence\s*AI\b/gi, 'FX Movie')
    .replace(/\bAI\s+FX\s*Movie\b/gi, 'FX Movie')
    .replace(/\b(Artificial\s+Intelligence|LLM|Groq|Gemini|OpenAI)\b/gi, 'sistem rekomendasi')
    .replace(/\bAI\b/g, 'sistem')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function extractJsonObject(raw: string): unknown {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('Non-JSON response');
  }
}

function sanitizeGenreIdList(raw: unknown, mediaType: 'movie' | 'tv'): number[] {
  const allowed = mediaType === 'tv' ? VALID_TV_GENRE_IDS : VALID_MOVIE_GENRE_IDS;
  if (!Array.isArray(raw)) return [];
  const nums = raw
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && allowed.has(n));
  return Array.from(new Set(nums)).slice(0, 3);
}

function sanitizeCountryPipe(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const parts = raw
    .toUpperCase()
    .split(/[|,]/)
    .map((s) => s.trim())
    .filter((s) => ALLOWED_COUNTRIES.has(s));
  return parts.length > 0 ? Array.from(new Set(parts)).join('|') : undefined;
}

function sanitizeLang(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const val = raw.trim().toLowerCase();
  return ALLOWED_LANGS.has(val) ? val : undefined;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function slugifyKey(raw: string, index: number): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return `for-you-${clean || 'shelf'}-${index}`;
}

async function gatherLiveMovieTrends(params: {
  selectedGenres: PreferenceSelection[];
  watchHistoryTitles?: string[];
  regions: string[];
  format: 'movie' | 'tv' | 'both';
  lang: 'id' | 'en';
}): Promise<string> {
  const year = new Date().getFullYear();
  const topGenre = params.selectedGenres[0]?.label ?? '';
  const historySample = params.watchHistoryTitles?.[0] ?? '';
  const wantsKr =
    params.regions.includes('KR') ||
    /korea|drakor|k-drama/i.test(`${topGenre} ${params.selectedGenres.map((g) => g.label).join(' ')}`);
  const wantsId =
    params.regions.includes('ID') || params.regions.includes('ALL') || params.regions.length === 0;
  const formatWord = params.format === 'tv' ? 'serial drama' : 'film';

  const queries: string[] = [];
  if (historySample) {
    queries.push(`rekomendasi film serial mirip ${historySample} terbaik`);
  }
  if (topGenre) {
    queries.push(`rekomendasi ${formatWord} ${topGenre} terbaik rating tinggi ${year}`);
  }
  if (wantsId) {
    queries.push(`film indonesia populer rating tinggi terbaru ${year - 1} ${year}`);
  }
  if (wantsKr && queries.length < 3) {
    queries.push(`drama korea terbaru populer rating tinggi ${year - 1} ${year}`);
  }
  if (queries.length < 3) {
    queries.push(`best trending ${params.format === 'tv' ? 'tv series' : 'movies'} ${year} high rated`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const settled = await Promise.allSettled(
      queries.slice(0, 3).map((q) => searchInternet(q, controller.signal)),
    );

    const lines: string[] = [];
    let count = 0;
    for (const res of settled) {
      if (res.status !== 'fulfilled') continue;
      for (const item of res.value.slice(0, 3)) {
        count += 1;
        lines.push(`${count}. ${item.title} — ${item.snippet.slice(0, 180)}`);
      }
    }
    return lines.length > 0 ? lines.join('\n') : '';
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Mencari tren film/serial terkini di internet lalu menyusun rencana kategori & judul rekomendasi
 * TMDB yang benar-benar sesuai jawaban user.
 * PENTING: Semua teks yang dikembalikan harus natural tanpa menyebut kata "AI", "model", "LLM", dll.
 * Bila layanan sedang bermasalah atau limit habis -> kembalikan `skipped: true`.
 */
export async function generatePersonalizedShelfPlan(params: {
  selectedGenres: PreferenceSelection[];
  watchHistoryTitles?: string[];
  regions?: string[];
  format?: 'movie' | 'tv' | 'both';
  lang: 'id' | 'en';
}): Promise<CurationResult> {
  const isEn = params.lang === 'en';
  const regions = (params.regions ?? []).filter(Boolean).slice(0, 4);
  const format = params.format ?? 'both';
  const pickedSummary =
    params.selectedGenres.length > 0
      ? params.selectedGenres
          .slice(0, 10)
          .map((g) => g.label)
          .join(', ')
      : isEn
        ? 'Based on recent watch history'
        : 'Berdasarkan riwayat tontonan terbaru';
  const historyList = (params.watchHistoryTitles ?? [])
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 12);
  const historyBlock =
    historyList.length > 0
      ? historyList.join(', ')
      : isEn
        ? '(No watch history yet)'
        : '(Belum ada riwayat tontonan)';
  const regionLabel = regions.length > 0 ? regions.join(', ') : 'ID, KR, INTL';
  const formatLabel = format === 'movie' ? 'Film' : format === 'tv' ? 'Serial / TV' : 'Film & Serial';

  // 1) Riset tren nyata di internet secara paralel sebelum menyusun rekomendasi
  const liveTrends = await gatherLiveMovieTrends({
    selectedGenres: params.selectedGenres,
    watchHistoryTitles: historyList,
    regions,
    format,
    lang: params.lang,
  });

  const systemPrompt = isEn
    ? 'You are an expert cinema & TV curator for FX Movie (Netflix-style streaming platform). Think carefully using the live web search results provided. NEVER mention the words "AI", "model", "LLM", "algorithm", "Groq", or "Gemini" in any user-facing text. Return STRICT valid JSON only.'
    : 'Kamu adalah kurator film & serial berpengalaman untuk FX Movie (platform streaming bergaya Netflix). Berpikirlah dengan cermat memanfaatkan hasil pencarian internet terkini yang diberikan. DILARANG KERAS menyebut kata "AI", "model", "LLM", "kecerdasan buatan", "Groq", "Gemini", atau "prompt" di teks mana pun yang dilihat pengguna. Balas HANYA JSON valid tanpa markdown.';

  const userPrompt = isEn
    ? `Viewer profile:
- Favorite genres/vibes: ${pickedSummary}
- Recently watched / liked titles: ${historyBlock}
- Preferred regions: ${regionLabel}
- Preferred format: ${formatLabel}

Live internet search context (current trends):
${liveTrends || '(Use your strong cinema knowledge prioritizing Indonesia, Korea, then international hits.)'}

Think carefully! Analyze both their stated genres AND what kind of stories/moods their recently watched/liked titles show (e.g., if they watch Korean romance dramas, prioritize similar high-rated Korean romance dramas). Prioritize Indonesia -> Korea -> International.
Return STRICT JSON:
{
  "summary": "1 warm natural sentence describing their personalized home screen (NO mention of AI)",
  "statusMessages": [
    "5 natural progress lines describing researching web trends, matching Indonesian/Korean/international hits, checking TMDB catalog, and arranging their home feed (NO mention of AI)"
  ],
  "recommendedTitles": [
    "8 to 12 VERY FAMOUS, mainstream, high-rated (7.0+), widely loved movie or TV series titles matching the profile & trends (NO obscure titles)"
  ],
  "shelves": [
    {
      "key": "short-slug",
      "title": "Natural Netflix-style shelf title (2-5 words, NO mention of AI)",
      "mediaType": "movie" | "tv",
      "withGenres": "TMDB genre IDs separated by | (max 2 IDs, e.g. '28|12')",
      "withOriginCountry": "optional 'ID', 'KR', 'JP', 'US', or '' for global mix",
      "withOriginalLanguage": "optional 'id', 'ko', 'ja', 'en', or ''",
      "sortBy": "popularity.desc" | "vote_average.desc",
      "reason": "1 short natural sentence why this matches their taste"
    }
  ]
}
Create exactly 4 shelves (respect format preference & keep genre IDs broad enough so TMDB returns 8-20 titles).
TMDB movie genre IDs: 28,12,16,35,80,99,18,10751,14,36,27,10402,9648,10749,878,53.
TMDB TV genre IDs: 10759,16,35,80,99,18,10751,9648,10765.`
    : `Profil penonton:
- Genre/suasana favorit: ${pickedSummary}
- Judul yang baru ditonton / disukai: ${historyBlock}
- Asal tontonan favorit: ${regionLabel}
- Format pilihan: ${formatLabel}

Hasil pencarian internet terkini (tren saat ini):
${liveTrends || '(Gunakan pengetahuan film terbaik dengan prioritas Indonesia, Korea, lalu internasional.)'}

Berpikirlah matang! Analisis baik genre pilihan MAUPUN pola selera dari riwayat tontonan/judul yang mereka sukai (contoh: jika mereka menonton drama Korea romantis, utamakan drama Korea romantis berating tinggi serupa). Prioritaskan Indonesia -> Korea -> Internasional.
Balas JSON VALID:
{
  "summary": "1 kalimat hangat & natural untuk merangkum beranda khusus mereka (JANGAN sebut kata AI)",
  "statusMessages": [
    "5 pesan progres natural seolah sistem sedang menelusuri tren internet, menyeleksi tayangan Indonesia/Korea/internasional, memeriksa katalog TMDB, dan menyusun beranda (JANGAN sebut kata AI)"
  ],
  "recommendedTitles": [
    "8 sampai 12 judul film atau serial SANGAT POPULER, terkenal, dan berating tinggi (7.0+) sesuai profil & tren di atas (JANGAN judul yang aneh atau kurang dikenal)"
  ],
  "shelves": [
    {
      "key": "slug-singkat",
      "title": "Judul rak menarik ala Netflix dalam Bahasa Indonesia (2-5 kata, JANGAN sebut kata AI)",
      "mediaType": "movie" | "tv",
      "withGenres": "ID genre TMDB dipisah | (maks 2 ID, contoh '28|12')",
      "withOriginCountry": "opsional 'ID', 'KR', 'JP', 'US', atau '' untuk campuran global",
      "withOriginalLanguage": "opsional 'id', 'ko', 'ja', 'en', atau ''",
      "sortBy": "popularity.desc" | "vote_average.desc",
      "reason": "1 kalimat singkat natural alasan rak ini cocok"
    }
  ]
}
Buat tepat 4 rak (ikuti format pilihan & pastikan ID genre cukup luas agar TMDB mengembalikan 8-20 judul).
ID genre film TMDB: 28,12,16,35,80,99,18,10751,14,36,27,10402,9648,10749,878,53.
ID genre serial TV TMDB: 10759,16,35,80,99,18,10751,9648,10765.`;

  try {
    const out = await withTimeout(
      generate({
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        temperature: 0.6,
        maxOutputTokens: 1600,
        responseFormat: 'json',
        taskKind: 'movie_personalization',
      }),
      18_000,
      'Recommendation curation',
    );

    const parsed = extractJsonObject(out.text) as {
      summary?: unknown;
      statusMessages?: unknown;
      recommendedTitles?: unknown;
      shelves?: unknown;
    };

    const statusMessages = Array.isArray(parsed?.statusMessages)
      ? parsed.statusMessages
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => stripAiMentions(s).slice(0, 120))
          .filter(Boolean)
          .slice(0, 6)
      : [];

    const recommendedTitles = Array.isArray(parsed?.recommendedTitles)
      ? parsed.recommendedTitles
          .filter((s): s is string => typeof s === 'string' && s.trim().length >= 2)
          .map((s) => s.trim().slice(0, 80))
          .slice(0, 12)
      : [];

    const rawShelves = Array.isArray(parsed?.shelves) ? parsed.shelves : [];
    const shelves: CuratedShelfSpec[] = [];

    for (let i = 0; i < rawShelves.length && shelves.length < 5; i += 1) {
      const raw = rawShelves[i];
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const titleRaw = typeof obj.title === 'string' ? stripAiMentions(obj.title).slice(0, 60) : '';
      if (!titleRaw) continue;

      const mediaType: 'movie' | 'tv' = obj.mediaType === 'tv' ? 'tv' : 'movie';
      const allowedSet = mediaType === 'tv' ? VALID_TV_GENRE_IDS : VALID_MOVIE_GENRE_IDS;
      const rawGenres =
        typeof obj.withGenres === 'string'
          ? obj.withGenres
              .split(/[|,]/)
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isInteger(n) && allowedSet.has(n))
          : Array.isArray(obj.withGenres)
            ? sanitizeGenreIdList(obj.withGenres, mediaType)
            : [];

      const withGenres = Array.from(new Set(rawGenres)).slice(0, 2).join('|');
      const withOriginCountry = sanitizeCountryPipe(obj.withOriginCountry);
      const withOriginalLanguage = sanitizeLang(obj.withOriginalLanguage);
      const sortBy: 'popularity.desc' | 'vote_average.desc' =
        obj.sortBy === 'vote_average.desc' ? 'vote_average.desc' : 'popularity.desc';
      const reason =
        typeof obj.reason === 'string' ? stripAiMentions(obj.reason).slice(0, 120) : '';

      if (!withGenres && !withOriginCountry && !withOriginalLanguage) continue;

      shelves.push({
        key: slugifyKey(typeof obj.key === 'string' ? obj.key : titleRaw, i),
        title: titleRaw,
        mediaType,
        withGenres,
        ...(withOriginCountry ? { withOriginCountry } : {}),
        ...(withOriginalLanguage ? { withOriginalLanguage } : {}),
        sortBy,
        reason,
        ...(i === 0 && recommendedTitles.length > 0
          ? { suggestedTitles: recommendedTitles }
          : {}),
      });
    }

    if (shelves.length === 0) {
      return {
        available: false,
        skipped: true,
        statusMessages: [],
        summary: '',
        shelves: [],
        recommendedTitles: [],
        reason: 'EMPTY_PLAN',
      };
    }

    return {
      available: true,
      skipped: false,
      statusMessages:
        statusMessages.length > 0
          ? statusMessages
          : isEn
            ? [
                `Analyzing your taste: ${pickedSummary}...`,
                'Searching current Indonesian, Korean & global trends...',
                'Matching top-rated titles in the catalog...',
                'Arranging your personalized home screen...',
              ]
            : [
                `Memahami pilihanmu: ${pickedSummary}...`,
                'Menelusuri tren film & serial populer Indonesia, Korea & dunia...',
                'Menyeleksi judul berating tinggi yang paling pas...',
                'Menyusun beranda FX Movie khusus untukmu...',
              ],
      summary:
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? stripAiMentions(parsed.summary).slice(0, 180)
          : isEn
            ? `Curated for your taste: ${pickedSummary}.`
            : `Disusun khusus sesuai seleramu: ${pickedSummary}.`,
      shelves,
      recommendedTitles,
      provider: out.provider,
      model: out.model,
    };
  } catch (err) {
    console.warn(
      '[MoviePersonalization] Gagal meracik rekomendasi, skip otomatis:',
      err instanceof Error ? err.message : 'Unknown error',
    );
    return {
      available: false,
      skipped: true,
      statusMessages: [],
      summary: '',
      shelves: [],
      recommendedTitles: [],
      reason: 'UNAVAILABLE',
    };
  }
}
