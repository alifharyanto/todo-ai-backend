import { Hono } from 'hono';
import { getEnv } from '../config/env.js';
import { fail, ok } from '../lib/response.js';
import { requireAuth } from '../middleware/auth.js';
import type { AppEnv } from '../types/hono.js';

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';

interface TmdbRawResult {
  id: number;
  media_type?: string;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  genre_ids?: number[];
  original_language?: string;
  origin_country?: string[];
  adult?: boolean;
  popularity?: number;
}

interface TmdbDetailRaw extends TmdbRawResult {
  tagline?: string;
  runtime?: number | null;
  number_of_seasons?: number;
  number_of_episodes?: number;
  status?: string;
  genres?: { id: number; name: string }[];
  credits?: {
    cast?: { id: number; name: string; character?: string; profile_path?: string | null }[];
    crew?: { id: number; name: string; job?: string }[];
  };
  videos?: {
    results?: {
      id: string;
      key: string;
      name: string;
      site: string;
      type: string;
      official?: boolean;
    }[];
  };
  seasons?: {
    id: number;
    season_number: number;
    name: string;
    episode_count: number;
    air_date?: string;
    overview?: string;
    poster_path?: string | null;
  }[];
  recommendations?: {
    results?: TmdbRawResult[];
  };
  content_ratings?: {
    results?: { iso_3166_1?: string; rating?: string }[];
  };
  release_dates?: {
    results?: {
      iso_3166_1?: string;
      release_dates?: { certification?: string }[];
    }[];
  };
}

function normalizeAgeRating(raw: string): string {
  const val = raw.trim().toUpperCase().replace(/\s+/g, '');
  if (!val) return '';

  // Kode LSF Indonesia & internasional -> format angka (7+, 13+, 16+, 18+, 21+)
  if (val === 'D21+' || val === 'D21' || val === '21+' || val === '21') return '21+';
  if (
    val === 'D' ||
    val === 'D17+' ||
    val === 'D17' ||
    val === 'TV-MA' ||
    val === 'NC-17' ||
    val === 'NC17' ||
    val === 'R' ||
    val === 'R18' ||
    val === 'R21' ||
    val === 'M18' ||
    val === '18' ||
    val === '18+' ||
    val === '19' ||
    val === '19+' ||
    val === '17' ||
    val === '17+'
  ) {
    return '18+';
  }
  if (val === '16' || val === '16+' || val === 'NC16' || val === 'MA15+') return '16+';
  if (val === '15' || val === '15+' || val === 'M') return '15+';
  if (
    val === 'R13+' ||
    val === 'R13' ||
    val === 'TV-14' ||
    val === 'PG-13' ||
    val === 'PG13' ||
    val === '14' ||
    val === '14+' ||
    val === '13+' ||
    val === '13' ||
    val === '12' ||
    val === '12+' ||
    val === '12A'
  ) {
    return '13+';
  }
  if (val === 'BO' || val === 'TV-PG' || val === 'PG' || val === '7+' || val === '7' || val === 'TV-Y7') {
    return '7+';
  }
  if (val === 'SU' || val === 'TV-G' || val === 'TV-Y' || val === 'G' || val === 'ALL' || val === 'U') {
    return 'SU';
  }

  // Fallback untuk format seperti "D17+", "18-R", "U-16", dll.
  const numMatch = val.match(/\d{1,2}/);
  if (numMatch) {
    const num = Number(numMatch[0]);
    if (num >= 21) return '21+';
    if (num >= 17) return '18+';
    if (num >= 15) return '16+';
    if (num >= 12) return '13+';
    if (num >= 6) return '7+';
    return 'SU';
  }

  return '13+';
}

function extractContentRating(typeParam: 'movie' | 'tv', raw: TmdbDetailRaw): string | undefined {
  const preferredCountries = ['ID', 'KR', 'US', 'SG', 'GB'];

  if (typeParam === 'tv') {
    const rows = raw.content_ratings?.results ?? [];
    for (const cc of preferredCountries) {
      const hit = rows.find((r) => r.iso_3166_1 === cc && r.rating?.trim());
      if (hit?.rating) return normalizeAgeRating(hit.rating);
    }
    const fallback = rows.find((r) => r.rating?.trim());
    return fallback?.rating ? normalizeAgeRating(fallback.rating) : undefined;
  }

  const rows = raw.release_dates?.results ?? [];
  for (const cc of preferredCountries) {
    const country = rows.find((r) => r.iso_3166_1 === cc);
    const cert = country?.release_dates?.find((d) => d.certification?.trim())?.certification;
    if (cert) return normalizeAgeRating(cert);
  }
  for (const country of rows) {
    const cert = country.release_dates?.find((d) => d.certification?.trim())?.certification;
    if (cert) return normalizeAgeRating(cert);
  }
  return undefined;
}

function getTmdbCredentials() {
  const env = getEnv();
  return {
    apiKey: env.TMDB_API_KEY.trim(),
    readToken: env.TMDB_READ_TOKEN.trim(),
  };
}

async function tmdbRequest<T>(
  endpoint: string,
  params: Record<string, string | number | boolean | undefined> = {},
): Promise<T> {
  const { apiKey, readToken } = getTmdbCredentials();
  if (!apiKey && !readToken) {
    throw new Error('TMDB_NOT_CONFIGURED');
  }

  const query = new URLSearchParams();
  if (apiKey) query.set('api_key', apiKey);
  query.set('language', String(params.language ?? 'id-ID'));

  for (const [k, v] of Object.entries(params)) {
    if (k === 'language' || v === undefined || v === '') continue;
    query.set(k, String(v));
  }

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (!apiKey && readToken) {
    headers.Authorization = `Bearer ${readToken}`;
  }

  const res = await fetch(`${TMDB_BASE_URL}${endpoint}?${query.toString()}`, {
    headers,
  });

  if (!res.ok) {
    if (res.status === 401) throw new Error('TMDB_INVALID_KEY');
    throw new Error(`TMDB_HTTP_${res.status}`);
  }

  return (await res.json()) as T;
}

function hasNonLatinScript(text: string): boolean {
  return /[\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u4E00-\u9FFF\uAC00-\uD7AF]/.test(
    text,
  );
}

function mapMediaItem(raw: TmdbRawResult, fallbackType: 'movie' | 'tv') {
  const mediaType =
    raw.media_type === 'tv'
      ? 'tv'
      : raw.media_type === 'movie'
        ? 'movie'
        : fallbackType;
  const releaseDate = raw.release_date || raw.first_air_date || '';

  return {
    id: raw.id,
    mediaType,
    title: raw.title || raw.name || raw.original_title || raw.original_name || 'Tanpa Judul',
    originalTitle: raw.original_title || raw.original_name,
    overview: raw.overview || 'Sinopsis belum tersedia.',
    posterPath: raw.poster_path ?? null,
    backdropPath: raw.backdrop_path ?? null,
    releaseDate,
    year: releaseDate ? releaseDate.slice(0, 4) : '—',
    voteAverage: typeof raw.vote_average === 'number' ? raw.vote_average : 0,
    genreIds: Array.isArray(raw.genre_ids) ? raw.genre_ids : [],
    originalLanguage: raw.original_language,
    originCountry: raw.origin_country,
    adult: raw.adult,
    popularity: raw.popularity,
  };
}

function resolveLang(raw?: string): 'id-ID' | 'en-US' {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'en' || normalized === 'en-us') return 'en-US';
  return 'id-ID';
}

function isFutureReleaseDate(dateStr?: string): boolean {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const releaseTime = new Date(`${dateStr}T00:00:00Z`).getTime();
  return Number.isFinite(releaseTime) && releaseTime > Date.now() + 24 * 60 * 60 * 1000;
}

async function checkVidlinkAvailable(
  mediaType: 'movie' | 'tv',
  id: number,
  releaseDate?: string,
): Promise<{ available: boolean; reason?: 'unreleased' | 'not_found' }> {
  if (isFutureReleaseDate(releaseDate)) {
    return { available: false, reason: 'unreleased' };
  }

  const targetUrl =
    mediaType === 'tv'
      ? `https://vidlink.pro/tv/${id}/1/1`
      : `https://vidlink.pro/movie/${id}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(targetUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0',
        Accept: 'text/html',
      },
    });
    if (res.status === 404) {
      return { available: false, reason: 'not_found' };
    }
    const html = (await res.text()).slice(0, 60000).toLowerCase();
    const notFoundMarkers = [
      "we couldn't find this content",
      "couldn't find this content",
      'we could not find this content',
      'please check back another time',
      'content not found',
      'media not found',
    ];
    if (notFoundMarkers.some((m) => html.includes(m))) {
      return { available: false, reason: 'not_found' };
    }
    return { available: true };
  } catch {
    // Jika timeout atau diblokir jaringan, jangan salah menandai film sebagai tidak tersedia
    return { available: true };
  } finally {
    clearTimeout(timer);
  }
}

function handleTmdbError(c: Parameters<typeof fail>[0], err: unknown) {
  const message = err instanceof Error ? err.message : '';
  if (message === 'TMDB_NOT_CONFIGURED') {
    return fail(
      c,
      503,
      'TMDB_NOT_CONFIGURED',
      'TMDB_API_KEY belum diatur di backend-fx-developer/.env.',
    );
  }
  if (message === 'TMDB_INVALID_KEY') {
    return fail(c, 502, 'TMDB_INVALID_KEY', 'TMDB_API_KEY di backend tidak valid.');
  }
  console.error('[MoviesProxyError]', err);
  return fail(c, 502, 'TMDB_UPSTREAM_ERROR', 'Gagal memuat data dari TMDB.');
}

const movies = new Hono<AppEnv>();

movies.use('*', requireAuth);

const SMART_SEARCH_RULES: {
  patterns: RegExp[];
  params: Record<string, string>;
  type?: 'both' | 'movie' | 'tv';
}[] = [
  {
    patterns: [/\bindonesia\b/i, /\bindo\b/i, /\bnusantara\b/i, /\blok(al|al)\b/i],
    params: { with_origin_country: 'ID', sort_by: 'popularity.desc' },
    type: 'both',
  },
  {
    patterns: [/\bkorea\b/i, /\bdrakor\b/i, /\bkdrama\b/i, /\bk-drama\b/i],
    params: { with_original_language: 'ko', sort_by: 'popularity.desc' },
    type: 'both',
  },
  {
    patterns: [/\banime\b/i],
    params: { with_genres: '16', with_original_language: 'ja', sort_by: 'popularity.desc' },
    type: 'tv',
  },
  {
    patterns: [/\bjepang\b/i, /\bjapan\b/i],
    params: { with_original_language: 'ja', sort_by: 'popularity.desc' },
    type: 'both',
  },
  {
    patterns: [/\bhoror\b/i, /\bhorror\b/i, /\bseram\b/i, /\bhantu\b/i],
    params: { with_genres: '27', sort_by: 'popularity.desc' },
    type: 'movie',
  },
  {
    patterns: [/\baksi\b/i, /\baction\b/i],
    params: { with_genres: '28', sort_by: 'popularity.desc' },
    type: 'movie',
  },
  {
    patterns: [/\bkomedi\b/i, /\bcomedy\b/i, /\blucu\b/i],
    params: { with_genres: '35', sort_by: 'popularity.desc' },
    type: 'movie',
  },
  {
    patterns: [/\bromansa\b/i, /\bromance\b/i, /\bromantis\b/i],
    params: { with_genres: '10749', sort_by: 'popularity.desc' },
    type: 'movie',
  },
  {
    patterns: [/\bthriller\b/i, /\btegang\b/i],
    params: { with_genres: '53', sort_by: 'popularity.desc' },
    type: 'movie',
  },
  {
    patterns: [/\bdrama\b/i],
    params: { with_genres: '18', sort_by: 'popularity.desc' },
    type: 'both',
  },
  {
    patterns: [/\bpetualangan\b/i, /\badventure\b/i],
    params: { with_genres: '12', sort_by: 'popularity.desc' },
    type: 'movie',
  },
  {
    patterns: [/\bfiksi ilmiah\b/i, /\bsci-?fi\b/i],
    params: { with_genres: '878', sort_by: 'popularity.desc' },
    type: 'movie',
  },
  {
    patterns: [/\banimasi\b/i, /\banimation\b/i, /\bkartun\b/i],
    params: { with_genres: '16', sort_by: 'popularity.desc' },
    type: 'both',
  },
  {
    patterns: [/\bkriminal\b/i, /\bcrime\b/i],
    params: { with_genres: '80', sort_by: 'popularity.desc' },
    type: 'both',
  },
  {
    patterns: [/\bmisteri\b/i, /\bmystery\b/i],
    params: { with_genres: '9648', sort_by: 'popularity.desc' },
    type: 'both',
  },
  {
    patterns: [/\bdokumenter\b/i, /\bdocumentary\b/i],
    params: { with_genres: '99', sort_by: 'popularity.desc' },
    type: 'both',
  },
];

function dedupeMedia(items: ReturnType<typeof mapMediaItem>[]) {
  const seen = new Set<string>();
  const out: ReturnType<typeof mapMediaItem>[] = [];
  for (const item of items) {
    const key = `${item.mediaType}:${item.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

// GET /api/v1/movies/catalog
movies.get('/catalog', async (c) => {
  const lang = resolveLang(c.req.query('lang'));
  const genreSpecs = [
    { key: 'action', id: '28' },
    { key: 'horror', id: '27' },
    { key: 'thriller', id: '53' },
    { key: 'drama', id: '18' },
    { key: 'comedy', id: '35' },
    { key: 'romance', id: '10749' },
    { key: 'adventure', id: '12' },
    { key: 'scifi', id: '878' },
    { key: 'animation', id: '16' },
    { key: 'crime', id: '80' },
    { key: 'mystery', id: '9648' },
    { key: 'documentary', id: '99' },
  ] as const;

  try {
    const [
      trendingRes,
      popularMoviesRes,
      nowPlayingIdRes,
      localIdMoviesRes,
      popularTvRes,
      topSeriesRes,
      animeRes,
      indonesianRes,
      familyRes,
      ...genreResults
    ] = await Promise.all([
      tmdbRequest<{ results: TmdbRawResult[] }>('/trending/all/week', { language: lang }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/movie/popular', { region: 'ID', language: lang }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/movie/now_playing', { region: 'ID', language: lang }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/discover/movie', {
        with_origin_country: 'ID',
        sort_by: 'popularity.desc',
        language: lang,
      }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/tv/popular', { language: lang }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/tv/top_rated', { language: lang }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/discover/tv', {
        with_genres: '16',
        with_original_language: 'ja',
        sort_by: 'popularity.desc',
        language: lang,
      }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/discover/movie', {
        with_original_language: 'id',
        sort_by: 'popularity.desc',
        language: lang,
      }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/discover/movie', {
        with_genres: '10751',
        sort_by: 'popularity.desc',
        language: lang,
      }),
      ...genreSpecs.map((g) =>
        tmdbRequest<{ results: TmdbRawResult[] }>('/discover/movie', {
          with_genres: g.id,
          sort_by: 'popularity.desc',
          language: lang,
        }).catch(() => ({ results: [] as TmdbRawResult[] })),
      ),
    ]);

    const trending = (trendingRes.results ?? [])
      .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
      .map((r) => mapMediaItem(r, r.media_type === 'tv' ? 'tv' : 'movie'));
    const popularMovies = (popularMoviesRes.results ?? []).map((r) => mapMediaItem(r, 'movie'));
    const nowPlayingId = (nowPlayingIdRes.results ?? []).map((r) => mapMediaItem(r, 'movie'));
    const localIdMovies = (localIdMoviesRes.results ?? []).map((r) => mapMediaItem(r, 'movie'));
    const popularTv = (popularTvRes.results ?? []).map((r) => mapMediaItem(r, 'tv'));
    const topSeries = (topSeriesRes.results ?? []).map((r) => mapMediaItem(r, 'tv'));
    const anime = (animeRes.results ?? []).map((r) => mapMediaItem(r, 'tv'));
    const indonesian = (indonesianRes.results ?? []).map((r) => mapMediaItem(r, 'movie'));
    const family = (familyRes.results ?? []).map((r) => mapMediaItem(r, 'movie'));

    // Realtime Top 10 Populer di Indonesia: gabungan film tayang di ID + produksi lokal terpopuler
    const popularIndonesia = dedupeMedia([
      ...nowPlayingId.slice(0, 6),
      ...localIdMovies.slice(0, 6),
      ...popularMovies.slice(0, 6),
    ]).slice(0, 10);

    const genreShelves: Record<string, ReturnType<typeof mapMediaItem>[]> = {};
    genreSpecs.forEach((g, idx) => {
      const rows = genreResults[idx]?.results ?? [];
      genreShelves[g.key] = rows.slice(0, 12).map((r) => mapMediaItem(r, 'movie'));
    });

    const featured =
      trending.find((item) => Boolean(item.posterPath || item.backdropPath)) ??
      popularMovies[0] ??
      popularTv[0] ??
      null;

    return ok(c, {
      featured,
      trending: trending.slice(0, 15),
      popularIndonesia,
      popularMovies: popularMovies.slice(0, 15),
      popularTv: popularTv.slice(0, 15),
      topSeries: topSeries.slice(0, 12),
      anime: anime.slice(0, 15),
      indonesian: indonesian.slice(0, 15),
      family: family.slice(0, 15),
      genres: genreShelves,
    });
  } catch (err) {
    return handleTmdbError(c, err);
  }
});

// GET /api/v1/movies/recommended (hingga 50 rekomendasi film & serial untuk halaman Pencarian)
movies.get('/recommended', async (c) => {
  const lang = resolveLang(c.req.query('lang'));
  try {
    const [trendingRes, movieP1, movieP2, tvP1] = await Promise.all([
      tmdbRequest<{ results: TmdbRawResult[] }>('/trending/all/week', { language: lang }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/movie/popular', { language: lang, page: 1, region: 'ID' }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/movie/popular', { language: lang, page: 2, region: 'ID' }),
      tmdbRequest<{ results: TmdbRawResult[] }>('/tv/popular', { language: lang, page: 1 }),
    ]);

    const combined = dedupeMedia([
      ...(trendingRes.results ?? [])
        .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
        .map((r) => mapMediaItem(r, r.media_type === 'tv' ? 'tv' : 'movie')),
      ...(movieP1.results ?? []).map((r) => mapMediaItem(r, 'movie')),
      ...(tvP1.results ?? []).map((r) => mapMediaItem(r, 'tv')),
      ...(movieP2.results ?? []).map((r) => mapMediaItem(r, 'movie')),
    ]).slice(0, 50);

    return ok(c, { items: combined });
  } catch (err) {
    return handleTmdbError(c, err);
  }
});

function hasValidOverview(text: string): boolean {
  const cleaned = text.trim().toLowerCase();
  return (
    cleaned.length >= 12 &&
    cleaned !== 'sinopsis belum tersedia.' &&
    cleaned !== 'synopsis not available.'
  );
}

/**
 * Filter & urutkan hasil pencarian agar:
 * - Tidak menampilkan film tanpa poster / tanpa metadata penting / konten aneh berpopularitas rendah.
 * - Mengutamakan kecocokan judul, kelengkapan gambar (backdrop + poster), sinopsis, rating, popularitas, dan rilisan Indonesia.
 */
function filterAndRankSearch(
  items: ReturnType<typeof mapMediaItem>[],
  rawQuery: string,
): ReturnType<typeof mapMediaItem>[] {
  const q = rawQuery.trim().toLowerCase();

  const cleaned = dedupeMedia(items).filter((item) => {
    if (item.adult) return false;
    // Wajib memiliki poster agar tidak muncul card placeholder kosong
    if (!item.posterPath) return false;
    // Wajib memiliki tahun rilis valid
    if (!item.year || item.year === '—') return false;
    // Wajib memiliki sinopsis atau rating/popularitas yang meyakinkan
    const hasOverview = hasValidOverview(item.overview);
    const popularity = item.popularity ?? 0;
    const isObscureJunk = !hasOverview && item.voteAverage <= 0 && popularity < 2;
    if (isObscureJunk) return false;
    // Buang entri tanpa backdrop kecuali cukup populer atau punya rating/sinopsis
    if (!item.backdropPath && popularity < 3 && item.voteAverage < 4) return false;
    return true;
  });

  const scoreItem = (item: ReturnType<typeof mapMediaItem>): number => {
    const title = item.title.trim().toLowerCase();
    const orig = (item.originalTitle ?? '').trim().toLowerCase();
    let score = 0;

    if (title === q || orig === q) score += 120;
    else if (title.startsWith(q) || orig.startsWith(q)) score += 70;
    else if (title.includes(q) || orig.includes(q)) score += 35;

    if (item.backdropPath && item.posterPath) score += 35;
    if (hasValidOverview(item.overview)) score += 20;

    const popularity = item.popularity ?? 0;
    score += Math.min(60, Math.log10(popularity + 1) * 28);

    if (item.voteAverage > 0) {
      score += Math.min(25, item.voteAverage * 2.5);
    }

    if (item.originalLanguage === 'id' || item.originCountry?.includes('ID')) {
      score += 18;
    }

    const yearNum = Number(item.year);
    if (Number.isFinite(yearNum)) {
      if (yearNum >= 2022) score += 12;
      else if (yearNum >= 2015) score += 6;
      else if (yearNum < 1995 && popularity < 3) score -= 10;
    }

    return score;
  };

  return cleaned.sort((a, b) => scoreItem(b) - scoreItem(a));
}

// GET /api/v1/movies/search?q=... (smart keyword filter: "indonesia movie", "drakor", "horror", dll.)
movies.get('/search', async (c) => {
  const q = (c.req.query('q') ?? '').trim();
  const lang = resolveLang(c.req.query('lang'));
  if (!q) {
    return ok(c, { items: [] });
  }

  try {
    const matchedRule = SMART_SEARCH_RULES.find((rule) =>
      rule.patterns.some((p) => p.test(q)),
    );

    if (matchedRule) {
      const wantsMovie =
        /\b(movie|movies|film)\b/i.test(q) || matchedRule.type === 'movie';
      const wantsTv =
        /\b(series|serial|tv|drakor|anime|kdrama)\b/i.test(q) || matchedRule.type === 'tv';

      const tasks: Promise<ReturnType<typeof mapMediaItem>[]>[] = [];

      if (wantsMovie || (!wantsMovie && !wantsTv)) {
        tasks.push(
          tmdbRequest<{ results: TmdbRawResult[] }>('/discover/movie', {
            ...matchedRule.params,
            language: lang,
          })
            .then((r) => (r.results ?? []).map((x) => mapMediaItem(x, 'movie')))
            .catch(() => []),
        );
      }

      if (wantsTv || (!wantsMovie && !wantsTv)) {
        tasks.push(
          tmdbRequest<{ results: TmdbRawResult[] }>('/discover/tv', {
            ...matchedRule.params,
            language: lang,
          })
            .then((r) => (r.results ?? []).map((x) => mapMediaItem(x, 'tv')))
            .catch(() => []),
        );
      }

      // Gabungkan juga hasil pencarian judul langsung agar tetap relevan bila mencari judul asli
      tasks.push(
        tmdbRequest<{ results: TmdbRawResult[] }>('/search/multi', {
          query: q,
          include_adult: false,
          language: lang,
        })
          .then((r) =>
            (r.results ?? [])
              .filter((x) => x.media_type === 'movie' || x.media_type === 'tv')
              .map((x) => mapMediaItem(x, x.media_type === 'tv' ? 'tv' : 'movie')),
          )
          .catch(() => []),
      );

      const batches = await Promise.all(tasks);
      const merged = filterAndRankSearch(batches.flat(), q).slice(0, 40);
      return ok(c, { items: merged });
    }

    const res = await tmdbRequest<{ results: TmdbRawResult[] }>('/search/multi', {
      query: q,
      include_adult: false,
      language: lang,
    });
    const rawItems = (res.results ?? [])
      .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
      .map((r) => mapMediaItem(r, r.media_type === 'tv' ? 'tv' : 'movie'));

    const items = filterAndRankSearch(rawItems, q).slice(0, 30);

    return ok(c, { items });
  } catch (err) {
    return handleTmdbError(c, err);
  }
});

// GET /api/v1/movies/availability/:type/:id
movies.get('/availability/:type/:id', async (c) => {
  const typeParam = c.req.param('type');
  const idParam = Number(c.req.param('id'));
  const releaseDate = c.req.query('releaseDate');

  if ((typeParam !== 'movie' && typeParam !== 'tv') || !Number.isInteger(idParam) || idParam <= 0) {
    return fail(c, 422, 'VALIDATION_ERROR', 'Tipe atau ID tayangan tidak valid.');
  }

  const status = await checkVidlinkAvailable(typeParam, idParam, releaseDate);
  return ok(c, status);
});

// GET /api/v1/movies/tv/:id/season/:season
movies.get('/tv/:id/season/:season', async (c) => {
  const tvId = Number(c.req.param('id'));
  const seasonNumber = Number(c.req.param('season'));
  const lang = resolveLang(c.req.query('lang'));

  if (!Number.isInteger(tvId) || tvId <= 0 || !Number.isInteger(seasonNumber) || seasonNumber < 0) {
    return fail(c, 422, 'VALIDATION_ERROR', 'ID serial atau nomor musim tidak valid.');
  }

  try {
    const res = await tmdbRequest<{
      episodes?: {
        id: number;
        episode_number: number;
        season_number: number;
        name?: string;
        overview?: string;
        still_path?: string | null;
        runtime?: number | null;
        air_date?: string;
      }[];
    }>(`/tv/${tvId}/season/${seasonNumber}`, { language: lang });

    const episodes = (res.episodes ?? []).map((ep) => ({
      id: ep.id,
      episodeNumber: ep.episode_number,
      seasonNumber: ep.season_number,
      name: ep.name || `Episode ${ep.episode_number}`,
      overview: ep.overview || (lang === 'en-US' ? 'No summary available.' : 'Ringkasan episode belum tersedia.'),
      stillPath: ep.still_path ?? null,
      runtime: ep.runtime ?? null,
      airDate: ep.air_date,
    }));

    return ok(c, { episodes });
  } catch (err) {
    return handleTmdbError(c, err);
  }
});

// GET /api/v1/movies/:type/:id
movies.get('/:type/:id', async (c) => {
  const typeParam = c.req.param('type');
  const idParam = Number(c.req.param('id'));
  const lang = resolveLang(c.req.query('lang'));

  if ((typeParam !== 'movie' && typeParam !== 'tv') || !Number.isInteger(idParam) || idParam <= 0) {
    return fail(c, 422, 'VALIDATION_ERROR', 'Tipe atau ID tayangan tidak valid.');
  }

  try {
    const extraAppend = typeParam === 'tv' ? 'content_ratings' : 'release_dates';
    const raw = await tmdbRequest<TmdbDetailRaw>(`/${typeParam}/${idParam}`, {
      language: lang,
      append_to_response: `credits,videos,recommendations,${extraAppend}`,
    });

    let videosRaw = raw.videos?.results ?? [];
    let overviewText = raw.overview?.trim() ?? '';
    let titleText = (raw.title || raw.name || raw.original_title || raw.original_name || '').trim();

    if (lang === 'id-ID' && (videosRaw.length === 0 || !overviewText || hasNonLatinScript(titleText))) {
      try {
        const enRaw = await tmdbRequest<TmdbDetailRaw>(`/${typeParam}/${idParam}`, {
          language: 'en-US',
          append_to_response: 'videos',
        });
        if (videosRaw.length === 0 && enRaw.videos?.results) {
          videosRaw = enRaw.videos.results;
        }
        if (!overviewText && enRaw.overview) {
          overviewText = enRaw.overview;
        }
        const enTitle = (enRaw.title || enRaw.name || '').trim();
        if (enTitle && hasNonLatinScript(titleText)) {
          titleText = enTitle;
        }
      } catch {
        // Abaikan fallback error
      }
    }

    const base = mapMediaItem(
      {
        ...raw,
        ...(titleText ? { title: titleText, name: titleText } : {}),
        overview:
          overviewText || (lang === 'en-US' ? 'Synopsis not available.' : 'Sinopsis belum tersedia.'),
      },
      typeParam,
    );

    const cast = (raw.credits?.cast ?? []).slice(0, 30).map((member) => ({
      id: member.id,
      name: member.name,
      character: member.character ?? '',
      profilePath: member.profile_path ?? null,
    }));

    const directors = (raw.credits?.crew ?? [])
      .filter((member) => member.job === 'Director' || member.job === 'Executive Producer')
      .slice(0, 2)
      .map((member) => member.name);

    const videos = videosRaw
      .filter((v) => v.site === 'YouTube')
      .sort((a, b) => {
        const score = (v: typeof a) =>
          (v.type === 'Trailer' ? 4 : v.type === 'Teaser' ? 2 : 0) + (v.official ? 1 : 0);
        return score(b) - score(a);
      })
      .slice(0, 6)
      .map((v) => ({
        id: v.id,
        key: v.key,
        name: v.name,
        site: v.site,
        type: v.type,
        official: Boolean(v.official),
      }));

    const seasons = (raw.seasons ?? [])
      .filter((s) => s.season_number > 0)
      .map((s) => ({
        id: s.id,
        seasonNumber: s.season_number,
        name: s.name || (lang === 'en-US' ? `Season ${s.season_number}` : `Musim ${s.season_number}`),
        episodeCount: s.episode_count,
        airDate: s.air_date,
        overview: s.overview,
        posterPath: s.poster_path ?? null,
      }));

    const recommendations = (raw.recommendations?.results ?? [])
      .slice(0, 12)
      .map((r) => mapMediaItem(r, typeParam));

    const availability = await checkVidlinkAvailable(typeParam, idParam, base.releaseDate);
    const contentRating = extractContentRating(typeParam, raw);

    return ok(c, {
      detail: {
        ...base,
        contentRating,
        tagline: raw.tagline,
        runtime: raw.runtime ?? null,
        numberOfSeasons: raw.number_of_seasons,
        numberOfEpisodes: raw.number_of_episodes,
        status: raw.status,
        genres: raw.genres ?? [],
        cast,
        directors,
        videos,
        seasons,
        recommendations,
        available: availability.available,
        unavailableReason: availability.reason,
      },
    });
  } catch (err) {
    return handleTmdbError(c, err);
  }
});

export default movies;
