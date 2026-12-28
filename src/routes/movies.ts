import { Hono } from 'hono';
import { getEnv } from '../config/env.js';
import { sql } from '../db.js';
import { verifyAccessToken } from '../lib/crypto.js';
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

interface EditorialShelf {
  key: string;
  title: string;
  badgeLabel?: string;
  showRank?: boolean;
  aiCurated?: boolean;
  aiReason?: string;
  items: ReturnType<typeof mapMediaItem>[];
}

interface StoredAiShelfSpec {
  key: string;
  title: string;
  mediaType: 'movie' | 'tv';
  withGenres?: string;
  withOriginCountry?: string;
  withOriginalLanguage?: string;
  sortBy?: 'popularity.desc' | 'vote_average.desc';
  reason?: string;
  suggestedTitles?: string[];
}

async function getUserPersonalizationSpecs(authHeader?: string): Promise<StoredAiShelfSpec[]> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return [];
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) return [];
  try {
    const userId = await verifyAccessToken(token);
    const rows = await sql`
      SELECT status, enabled, ai_shelves
      FROM user_movie_personalization
      WHERE user_id = ${userId}::uuid
        AND status = 'completed'
        AND enabled = TRUE
      LIMIT 1
    `;
    const row = rows[0] as { ai_shelves?: unknown } | undefined;
    if (!row || !Array.isArray(row.ai_shelves)) return [];
    return row.ai_shelves.slice(0, 5) as StoredAiShelfSpec[];
  } catch {
    return [];
  }
}

async function getUserFavoriteGenres(authHeader?: string): Promise<string[]> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return [];
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) return [];
  try {
    const userId = await verifyAccessToken(token);
    // Bila user menonaktifkan personalisasi, kembalikan kosong agar beranda memakai katalog standar
    const prefRows = await sql`
      SELECT enabled
      FROM user_movie_personalization
      WHERE user_id = ${userId}::uuid
      LIMIT 1
    `;
    if (prefRows[0] && (prefRows[0] as { enabled?: boolean }).enabled === false) {
      return [];
    }

    const [wlRows, ratingRows] = await Promise.all([
      sql`
        SELECT item_json
        FROM user_movie_watchlist
        WHERE user_id = ${userId}::uuid
        ORDER BY created_at DESC
        LIMIT 30
      `,
      sql`
        SELECT media_id, media_type
        FROM user_movie_ratings
        WHERE user_id = ${userId}::uuid
          AND rating IN ('like', 'love')
        ORDER BY updated_at DESC
        LIMIT 30
      `,
    ]);

    const freq = new Map<number, number>();
    const likedIds = new Set<string>(
      ratingRows.map((r) => {
        const row = r as { media_type: string; media_id: number };
        return `${row.media_type}:${row.media_id}`;
      }),
    );

    for (const r of wlRows) {
      const item = (r as { item_json?: { genreIds?: number[]; mediaType?: string; id?: number } }).item_json;
      if (!item || !Array.isArray(item.genreIds)) continue;
      const weight = likedIds.has(`${item.mediaType}:${item.id}`) ? 2 : 1;
      for (const gid of item.genreIds) {
        if (typeof gid === 'number' && gid > 0) {
          freq.set(gid, (freq.get(gid) ?? 0) + weight);
        }
      }
    }

    return Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([gid]) => String(gid));
  } catch {
    return [];
  }
}

// GET /api/v1/movies/catalog
movies.get('/catalog', async (c) => {
  const lang = resolveLang(c.req.query('lang'));
  const isEn = lang === 'en-US';
  const authHeader = c.req.header('authorization');

  const today = new Date();
  const sixtyDaysAgo = new Date(today.getTime() - 60 * 24 * 60 * 60 * 1000);
  const toIsoDate = (d: Date) => d.toISOString().slice(0, 10);
  const gteRecent = toIsoDate(sixtyDaysAgo);
  const lteToday = toIsoDate(today);

  const safeFetch = (endpoint: string, params: Record<string, string | number | boolean | undefined>) =>
    tmdbRequest<{ results: TmdbRawResult[] }>(endpoint, { ...params, language: lang }).catch(() => ({
      results: [] as TmdbRawResult[],
    }));

  const withPoster = (items: ReturnType<typeof mapMediaItem>[]) =>
    items.filter((x) => Boolean(x.posterPath || x.backdropPath));

  try {
    const favGenresPromise = getUserFavoriteGenres(authHeader);
    const aiShelfSpecsPromise = getUserPersonalizationSpecs(authHeader);

    const [
      trendingRes,
      popularMoviesRes,
      nowPlayingIdRes,
      localIdMoviesRes,
      upcomingRes,
      newlyAddedRes,
      popularTvRes,
      topSeriesRes,
      onTheAirRes,
      kdramaRes,
      kmoviesRes,
      asianDramaRes,
      animeRes,
      hollywoodRes,
      familyNightRes,
      twistThrillerRes,
      horrorNightRes,
      romanceBaperRes,
      nonstopActionRes,
      scifiFantasyRes,
      trueHistoryRes,
      quickWatchRes,
      allTimeBestRes,
      documentaryRes,
      intlDramaTvRes,
      idActionRes,
      idRomanceRes,
      idThrillerRes,
      krActionRes,
      krRomanceRes,
      krThrillerRes,
      favGenres,
      aiShelfSpecs,
    ] = await Promise.all([
      safeFetch('/trending/all/week', {}),
      safeFetch('/movie/popular', { region: 'ID' }),
      safeFetch('/movie/now_playing', { region: 'ID' }),
      safeFetch('/discover/movie', {
        with_origin_country: 'ID',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/movie/upcoming', { region: 'ID' }),
      safeFetch('/discover/movie', {
        'primary_release_date.gte': gteRecent,
        'primary_release_date.lte': lteToday,
        sort_by: 'popularity.desc',
        'vote_count.gte': 10,
      }),
      safeFetch('/tv/popular', {}),
      safeFetch('/tv/top_rated', {}),
      safeFetch('/tv/on_the_air', {}),
      safeFetch('/discover/tv', {
        with_origin_country: 'KR',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/movie', {
        with_original_language: 'ko',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/tv', {
        with_origin_country: 'CN|TW|TH',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/tv', {
        with_genres: '16',
        with_original_language: 'ja',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/movie', {
        with_original_language: 'en',
        sort_by: 'popularity.desc',
        'vote_count.gte': 1500,
      }),
      safeFetch('/discover/movie', {
        with_genres: '10751',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/movie', {
        with_genres: '53|9648|80',
        'vote_average.gte': 6.6,
        'vote_count.gte': 150,
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/movie', {
        with_genres: '27',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/movie', {
        with_genres: '10749',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/movie', {
        with_genres: '28',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/movie', {
        with_genres: '878|14',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/movie', {
        with_genres: '36',
        sort_by: 'popularity.desc',
        'vote_count.gte': 100,
      }),
      safeFetch('/discover/movie', {
        'with_runtime.lte': 100,
        'with_runtime.gte': 65,
        'vote_count.gte': 300,
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/movie', {
        sort_by: 'vote_average.desc',
        'vote_count.gte': 2000,
      }),
      safeFetch('/discover/movie', {
        with_genres: '99',
        sort_by: 'popularity.desc',
      }),
      safeFetch('/discover/tv', {
        with_genres: '18',
        without_origin_country: 'KR,ID,JP,CN,TW,TH',
        'vote_count.gte': 150,
        sort_by: 'vote_average.desc',
      }),
      safeFetch('/discover/movie', {
        with_origin_country: 'ID',
        with_genres: '28|12',
        sort_by: 'vote_average.desc',
      }),
      safeFetch('/discover/movie', {
        with_origin_country: 'ID',
        with_genres: '10749',
        sort_by: 'vote_average.desc',
      }),
      safeFetch('/discover/movie', {
        with_origin_country: 'ID',
        with_genres: '53',
        sort_by: 'vote_average.desc',
      }),
      safeFetch('/discover/movie', {
        with_origin_country: 'KR',
        with_genres: '28|12',
        sort_by: 'vote_average.desc',
      }),
      safeFetch('/discover/movie', {
        with_origin_country: 'KR',
        with_genres: '10749',
        sort_by: 'vote_average.desc',
      }),
      safeFetch('/discover/movie', {
        with_origin_country: 'KR',
        with_genres: '53',
        sort_by: 'vote_average.desc',
      }),
      favGenresPromise,
      aiShelfSpecsPromise,
    ]);

    const trending = withPoster(
      (trendingRes.results ?? [])
        .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
        .map((r) => mapMediaItem(r, r.media_type === 'tv' ? 'tv' : 'movie')),
    );
    const popularMovies = withPoster((popularMoviesRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const nowPlayingId = withPoster((nowPlayingIdRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const localIdMovies = withPoster((localIdMoviesRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const upcoming = withPoster((upcomingRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const newlyAdded = withPoster((newlyAddedRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const popularTv = withPoster((popularTvRes.results ?? []).map((r) => mapMediaItem(r, 'tv')));
    const topSeries = withPoster((topSeriesRes.results ?? []).map((r) => mapMediaItem(r, 'tv')));
    const onTheAir = withPoster((onTheAirRes.results ?? []).map((r) => mapMediaItem(r, 'tv')));
    const kdrama = withPoster((kdramaRes.results ?? []).map((r) => mapMediaItem(r, 'tv')));
    const kmovies = withPoster((kmoviesRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const asianDrama = withPoster((asianDramaRes.results ?? []).map((r) => mapMediaItem(r, 'tv')));
    const anime = withPoster((animeRes.results ?? []).map((r) => mapMediaItem(r, 'tv')));
    const hollywood = withPoster((hollywoodRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const familyNight = withPoster((familyNightRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const twistThriller = withPoster((twistThrillerRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const horrorNight = withPoster((horrorNightRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const romanceBaper = withPoster((romanceBaperRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const nonstopAction = withPoster((nonstopActionRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const scifiFantasy = withPoster((scifiFantasyRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const trueHistory = withPoster((trueHistoryRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const quickWatch = withPoster((quickWatchRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const allTimeBest = withPoster((allTimeBestRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const documentary = withPoster((documentaryRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const intlDramaTv = withPoster((intlDramaTvRes.results ?? []).map((r) => mapMediaItem(r, 'tv')));
    const idAction = withPoster((idActionRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const idRomance = withPoster((idRomanceRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const idThriller = withPoster((idThrillerRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const krAction = withPoster((krActionRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const krRomance = withPoster((krRomanceRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
    const krThriller = withPoster((krThrillerRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));

    // Prioritas: 1) Indonesia -> 2) Korea -> 3) Internasional, diurutkan sesuai rating + acak ringan
    // Maksimal 20 film per kategori, minimal 8 film per kategori.
    const isIndo = (item: ReturnType<typeof mapMediaItem>) =>
      item.originalLanguage === 'id' || Boolean(item.originCountry?.includes('ID'));
    const isKorea = (item: ReturnType<typeof mapMediaItem>) =>
      item.originalLanguage === 'ko' || Boolean(item.originCountry?.includes('KR'));

    const sortByRatingWithShuffle = (list: ReturnType<typeof mapMediaItem>[]) =>
      [...list]
        .map((item) => ({
          item,
          score: (item.voteAverage || 0) + Math.random() * 1.6,
        }))
        .sort((a, b) => b.score - a.score)
        .map((x) => x.item);

    const buildPrioritizedShelfItems = (
      sources: ReturnType<typeof mapMediaItem>[][],
      maxItems = 20,
    ) => {
      const merged = dedupeMedia(sources.flat());
      const idTier = sortByRatingWithShuffle(merged.filter(isIndo));
      const krTier = sortByRatingWithShuffle(merged.filter((x) => !isIndo(x) && isKorea(x)));
      const intlTier = sortByRatingWithShuffle(merged.filter((x) => !isIndo(x) && !isKorea(x)));
      return [...idTier, ...krTier, ...intlTier].slice(0, maxItems);
    };

    // Personalisasi "Kami Rasa Kamu Akan Suka Ini" dari genre favorit user di Neon DB
    let forYouItems = buildPrioritizedShelfItems([localIdMovies, kmovies, trending, popularMovies], 20);
    if (favGenres.length > 0) {
      const personalizedRes = await safeFetch('/discover/movie', {
        with_genres: favGenres.join('|'),
        sort_by: 'popularity.desc',
        'vote_count.gte': 50,
      });
      const personalized = withPoster((personalizedRes.results ?? []).map((r) => mapMediaItem(r, 'movie')));
      if (personalized.length >= 8) {
        forYouItems = buildPrioritizedShelfItems([personalized, localIdMovies, kmovies], 20);
      }
    }

    // Realtime Top 10 Populer di Indonesia (prioritas ID -> KR -> Internasional)
    const popularIndonesia = buildPrioritizedShelfItems(
      [nowPlayingId.slice(0, 8), localIdMovies.slice(0, 8), kmovies.slice(0, 4), popularMovies.slice(0, 6)],
      10,
    );

    const favoritesItems = buildPrioritizedShelfItems(
      [localIdMovies, nowPlayingId, kdrama, kmovies, allTimeBest, popularMovies],
      20,
    );

    const asiaTvItems = buildPrioritizedShelfItems([kdrama, asianDrama, anime], 20);

    const actionAdvItems = buildPrioritizedShelfItems([idAction, krAction, nonstopAction], 20);
    const romanceItems = buildPrioritizedShelfItems([idRomance, krRomance, romanceBaper], 20);
    const thrillerItems = buildPrioritizedShelfItems([idThriller, krThriller, twistThriller], 20);

    // Fetch rak personalisasi AI milik user (jika ada), campurkan dengan rak kurasi kita
    let aiCuratedShelves: EditorialShelf[] = [];
    if (aiShelfSpecs.length > 0) {
      const resolvedAi = await Promise.all(
        aiShelfSpecs.map(async (spec): Promise<EditorialShelf | null> => {
          const mediaType: 'movie' | 'tv' = spec.mediaType === 'tv' ? 'tv' : 'movie';
          const endpoint = mediaType === 'tv' ? '/discover/tv' : '/discover/movie';
          const params: Record<string, string | number | boolean | undefined> = {
            sort_by: spec.sortBy === 'vote_average.desc' ? 'vote_average.desc' : 'popularity.desc',
            'vote_count.gte': spec.withOriginCountry === 'ID' ? 10 : spec.sortBy === 'vote_average.desc' ? 120 : 50,
            'vote_average.gte': spec.sortBy === 'vote_average.desc' ? 6.5 : 5.5,
          };
          if (spec.withGenres) params.with_genres = spec.withGenres;
          if (spec.withOriginCountry) params.with_origin_country = spec.withOriginCountry;
          if (spec.withOriginalLanguage) params.with_original_language = spec.withOriginalLanguage;

          const primaryRes = await safeFetch(endpoint, params);
          let items = withPoster((primaryRes.results ?? []).map((r) => mapMediaItem(r, mediaType)))
            .filter((x) => !x.adult && Boolean(x.backdropPath) && x.year !== '—');

          // Bila ada judul spesifik hasil riset tren internet, cari ketat di TMDB & taruh di depan
          if (spec.suggestedTitles && spec.suggestedTitles.length > 0) {
            const searched = await Promise.all(
              spec.suggestedTitles.slice(0, 10).map(async (rawTitle) => {
                const q = rawTitle.trim().toLowerCase();
                const res = await safeFetch('/search/multi', { query: rawTitle, include_adult: false });
                const candidates = (res.results ?? [])
                  .filter(
                    (r) =>
                      (r.media_type === 'movie' || r.media_type === 'tv') &&
                      !r.adult &&
                      Boolean(r.poster_path) &&
                      Boolean(r.backdrop_path) &&
                      (r.vote_average ?? 0) >= 5.5 &&
                      (r.popularity ?? 0) >= 2,
                  )
                  .sort((a, b) => {
                    const nameA = (a.title || a.name || '').trim().toLowerCase();
                    const nameB = (b.title || b.name || '').trim().toLowerCase();
                    const score = (n: string, r: TmdbRawResult) =>
                      (n === q ? 100 : n.startsWith(q) ? 50 : 0) +
                      Math.min(40, (r.popularity ?? 0) / 5) +
                      (r.vote_average ?? 0) * 3;
                    return score(nameB, b) - score(nameA, a);
                  });
                const hit = candidates[0];
                return hit ? mapMediaItem(hit, hit.media_type === 'tv' ? 'tv' : 'movie') : null;
              }),
            );
            const matched = searched.filter((x): x is ReturnType<typeof mapMediaItem> => x !== null);
            if (matched.length > 0) {
              items = dedupeMedia([...matched, ...items]);
            }
          }

          // Jika filter terlalu sempit (< 8 judul), longgarkan agar tetap terisi 8–20 judul berkualitas
          if (items.length < 8 && (spec.withOriginCountry || spec.withOriginalLanguage)) {
            const broaderParams: Record<string, string | number | boolean | undefined> = {
              sort_by: 'popularity.desc',
              'vote_count.gte': 50,
            };
            if (spec.withGenres) broaderParams.with_genres = spec.withGenres;
            const broaderRes = await safeFetch(endpoint, broaderParams);
            items = buildPrioritizedShelfItems(
              [
                items,
                withPoster((broaderRes.results ?? []).map((r) => mapMediaItem(r, mediaType))).filter(
                  (x) => !x.adult && Boolean(x.backdropPath),
                ),
              ],
              20,
            );
          } else {
            items = buildPrioritizedShelfItems([items], 20);
          }

          if (items.length < 8) return null;
          return {
            key: spec.key || `for-you-${mediaType}`,
            title: spec.title,
            items,
          };
        }),
      );
      aiCuratedShelves = resolvedAi.filter((s): s is EditorialShelf => s !== null);
    }

    const shelves: EditorialShelf[] = [
      ...aiCuratedShelves,
      {
        key: 'for-you',
        title: isEn ? "We Think You'll Love These" : 'Kami Rasa Kamu Akan Suka Ini',
        items: forYouItems,
      },
      {
        key: 'favorites',
        title: isEn ? 'Fan Favorites' : 'Favorit Banyak Orang',
        items: favoritesItems,
      },
      {
        key: 'kdrama',
        title: isEn ? 'Korean TV Shows' : 'Acara TV Korea',
        items: sortByRatingWithShuffle(dedupeMedia(kdrama)).slice(0, 20),
      },
      {
        key: 'indonesian-movies',
        title: isEn ? 'Indonesian Movies' : 'Film Indonesia',
        items: sortByRatingWithShuffle(dedupeMedia([...localIdMovies, ...nowPlayingId.filter(isIndo)])).slice(0, 20),
      },
      {
        key: 'action-adventure',
        title: isEn ? 'Action & Adventure Movies' : 'Film Laga & Petualangan',
        items: actionAdvItems,
      },
      {
        key: 'asian-tv',
        title: isEn ? 'Asian TV Shows' : 'Acara TV Asia',
        items: asiaTvItems,
      },
      {
        key: 'romance',
        title: isEn ? 'Romantic Movies' : 'Film Romantis',
        items: romanceItems,
      },
      {
        key: 'thriller',
        title: isEn ? 'Thriller Movies' : 'Film Thriller',
        items: thrillerItems,
      },
      {
        key: 'intl-drama-tv',
        title: isEn ? 'International TV Dramas' : 'Acara TV Drama Internasional',
        items: sortByRatingWithShuffle(dedupeMedia(intlDramaTv)).slice(0, 20),
      },
      {
        key: 'newly-added',
        title: isEn ? 'Newly Added' : 'Baru Ditambahkan',
        items: buildPrioritizedShelfItems([newlyAdded], 20),
      },
      {
        key: 'on-the-air',
        title: isEn ? 'New Episodes & On-Going Series' : 'Serial On-Going & Episode Baru',
        items: buildPrioritizedShelfItems([onTheAir], 20),
      },
      {
        key: 'anime',
        title: isEn ? 'Anime & Japanese Series' : 'Anime & Serial Jepang',
        items: sortByRatingWithShuffle(dedupeMedia(anime)).slice(0, 20),
      },
      {
        key: 'horror-night',
        title: isEn ? 'Horror & Supernatural Night' : 'Malam Horor & Supranatural',
        items: buildPrioritizedShelfItems([horrorNight], 20),
      },
      {
        key: 'family-night',
        title: isEn ? 'Family Movie Night' : 'Malam Kumpul-Kumpul Keluarga',
        items: buildPrioritizedShelfItems([familyNight], 20),
      },
      {
        key: 'scifi-fantasy',
        title: isEn ? 'Sci-Fi & Fantasy Worlds' : 'Dunia Fantasi & Fiksi Ilmiah',
        items: buildPrioritizedShelfItems([scifiFantasy], 20),
      },
      {
        key: 'upcoming',
        title: isEn ? 'Coming Soon' : 'Segera Tayang',
        items: buildPrioritizedShelfItems([upcoming], 20),
      },
      {
        key: 'quick-watch',
        title: isEn ? 'Quick Watches (Under 100 min)' : 'Tontonan Cepat (< 100 Menit)',
        items: buildPrioritizedShelfItems([quickWatch], 20),
      },
      {
        key: 'all-time-best',
        title: isEn ? 'Highest Rated of All Time' : 'Rating Tertinggi Sepanjang Masa',
        items: buildPrioritizedShelfItems([allTimeBest], 20),
      },
      {
        key: 'true-history',
        title: isEn ? 'Based on History & True Events' : 'Diangkat dari Kisah Nyata & Sejarah',
        items: buildPrioritizedShelfItems([trueHistory], 20),
      },
      {
        key: 'documentary',
        title: isEn ? 'Documentaries & True Stories' : 'Dokumenter & Fakta Menarik',
        items: buildPrioritizedShelfItems([documentary], 20),
      },
    ].filter((s) => s.items.length >= 8);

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
      indonesian: localIdMovies.slice(0, 15),
      family: familyNight.slice(0, 15),
      genres: {},
      shelves,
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
