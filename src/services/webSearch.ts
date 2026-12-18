import { getEnv } from '../config/env.js';
import { generate } from './ai/index.js';
import type { AiPart } from './ai/types.js';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  sourceDomain?: string;
}

export interface WebSearchSourceMeta {
  url: string;
  domain: string;
  faviconUrl: string;
  title: string;
}

export interface WebSearchDecision {
  needSearch: boolean;
  query: string | null;
}

const TRIVIAL_MESSAGE_REGEX =
  /^(hai|halo|hi|hello|hey|p|tes|test|pagi|siang|sore|malam|selamat\s+(pagi|siang|sore|malam)|apa\s+kabar(\s+kamu)?|gimana\s+kabar(mu|nya)?|kabar\s+baik|lagi\s+(apa|ngapain)|kamu\s+siapa|siapa\s+kamu|oke|ok|siap|sip|makasih|terima\s*kasih|thanks|thank\s*you|baik|noted|mantap|keren|wkwk+|haha+)[!?.~\s]*$/i;

/**
 * Menandai pesan obrolan ringan/sapaan singkat yang tidak perlu proses berpikir berat
 * maupun pengecekan pencarian internet.
 */
export function isSimpleCasualPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 6) return true;
  return TRIVIAL_MESSAGE_REGEX.test(trimmed);
}

export function extractUserTextForSearch(
  content: string | AiPart[] | undefined,
): string {
  if (!content) return '';
  if (typeof content === 'string') return content.trim();
  return content
    .filter((p): p is Extract<AiPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join(' ')
    .trim();
}

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (match && match[1]) return match[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

/**
 * Meminta AI memutuskan apakah pertanyaan pengguna memerlukan pencarian internet terkini.
 * Fail-open: bila gagal/timeout, lanjutkan chat tanpa pencarian web.
 */
export async function decideIfNeedsWebSearch(
  userText: string,
  nowReadable: string,
  signal?: AbortSignal,
): Promise<WebSearchDecision> {
  const env = getEnv();
  if (!env.WEB_SEARCH_ENABLED) {
    return { needSearch: false, query: null };
  }

  const trimmed = userText.trim();
  if (isSimpleCasualPrompt(trimmed) || signal?.aborted) {
    return { needSearch: false, query: null };
  }

  const system = [
    'Kamu adalah pengambil keputusan pencarian web. Balas HANYA JSON valid tanpa markdown.',
    `Waktu saat ini: ${nowReadable}.`,
    'Tentukan apakah pesan pengguna membutuhkan pencarian internet untuk fakta terkini, berita terbaru, tokoh/pejabat saat ini, jadwal/skor/harga/cuaca terbaru, atau informasi faktual terbaru.',
    'Set needSearch=false untuk: sapaan biasa, curhat, pertanyaan umum tentang Todo List pribadi pengguna, permintaan membuat jadwal/tugas, pemrograman dasar, atau obrolan santai.',
    'Skema JSON persis: {"needSearch":true|false,"query":"kata kunci pencarian singkat atau null"}',
  ].join('\n');

  const decisionCtrl = new AbortController();
  const onParentAbort = () => decisionCtrl.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });
  const decisionTimer = setTimeout(() => decisionCtrl.abort(), 3000);

  try {
    const res = await generate(
      {
        system,
        messages: [{ role: 'user', content: trimmed.slice(0, 500) }],
        temperature: 0,
        maxOutputTokens: 120,
        responseFormat: 'json',
        fastMode: true,
        taskKind: 'search_decide',
      },
      { signal: decisionCtrl.signal },
    );

    const parsed = JSON.parse(stripJsonFence(res.text)) as {
      needSearch?: unknown;
      query?: unknown;
    };

    const needSearch = parsed.needSearch === true;
    const query =
      typeof parsed.query === 'string' && parsed.query.trim().length > 0
        ? parsed.query.trim().slice(0, 140)
        : needSearch
          ? trimmed.slice(0, 140)
          : null;

    return { needSearch: needSearch && Boolean(query), query };
  } catch {
    return { needSearch: false, query: null };
  } finally {
    clearTimeout(decisionTimer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

async function searchWithTavily(
  query: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      search_depth: 'basic',
      max_results: 5,
    }),
    signal,
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  return (data.results ?? [])
    .slice(0, 5)
    .map((r) => ({
      title: String(r.title ?? '').trim(),
      url: String(r.url ?? '').trim(),
      snippet: String(r.content ?? '').trim().slice(0, 350),
    }))
    .filter((r) => r.title && r.snippet);
}

async function searchWithSerper(
  query: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const res = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-KEY': apiKey,
    },
    body: JSON.stringify({ q: query, gl: 'id', hl: 'id', num: 5 }),
    signal,
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    organic?: Array<{ title?: string; link?: string; snippet?: string }>;
  };
  return (data.organic ?? [])
    .slice(0, 5)
    .map((r) => ({
      title: String(r.title ?? '').trim(),
      url: String(r.link ?? '').trim(),
      snippet: String(r.snippet ?? '').trim().slice(0, 350),
    }))
    .filter((r) => r.title && r.snippet);
}

async function searchDuckDuckGoHtml(
  query: string,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; FXIntelligenceBot/1.0)',
        Accept: 'text/html',
      },
      signal,
    });
    if (!res.ok) return [];
    const html = await res.text();

    const linkRegex =
      /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRegex =
      /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;

    const links: Array<{ url: string; title: string }> = [];
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(html)) !== null && links.length < 5) {
      const title = stripHtmlTags(match[2] ?? '');
      const href = match[1] ?? '';
      if (title && href) links.push({ title, url: href });
    }

    const snippets: string[] = [];
    while ((match = snippetRegex.exec(html)) !== null && snippets.length < 5) {
      snippets.push(stripHtmlTags(match[1] ?? ''));
    }

    return links
      .map((item, idx) => ({
        title: item.title,
        url: item.url,
        snippet: (snippets[idx] ?? '').slice(0, 350),
      }))
      .filter((r) => r.snippet.length > 0);
  } catch {
    return [];
  }
}

async function searchWikipediaId(
  query: string,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  try {
    const url =
      `https://id.wikipedia.org/w/api.php?action=query&list=search&format=json&utf8=1&srlimit=3&srsearch=` +
      encodeURIComponent(query);
    const res = await fetch(url, { signal });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      query?: {
        search?: Array<{ title?: string; snippet?: string }>;
      };
    };
    return (data.query?.search ?? [])
      .map((item) => {
        const title = String(item.title ?? '').trim();
        const snippet = stripHtmlTags(String(item.snippet ?? '')).slice(0, 350);
        return {
          title: `${title} - Wikipedia`,
          url: `https://id.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`,
          snippet,
        };
      })
      .filter((r) => r.title && r.snippet);
  } catch {
    return [];
  }
}

async function searchGoogleNewsRss(
  query: string,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  try {
    const url =
      `https://news.google.com/rss/search?q=${encodeURIComponent(query)}` +
      '&hl=id&gl=ID&ceid=ID:id';
    const res = await fetch(url, { signal });
    if (!res.ok) return [];
    const xml = await res.text();

    const items: WebSearchResultItem[] = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let match: RegExpExecArray | null;

    while ((match = itemRegex.exec(xml)) !== null && items.length < 3) {
      const block = match[1] ?? '';
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
      const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
      const sourceMatch = block.match(/<source[^>]*url="([^"]+)"[^>]*>/i);
      const pubDateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
      const descMatch = block.match(/<description>([\s\S]*?)<\/description>/i);

      const title = stripHtmlTags(titleMatch?.[1] ?? '').replace(/<!\[CDATA\[|\]\]>/g, '').trim();
      const link = (linkMatch?.[1] ?? '').trim();
      const sourceUrl = (sourceMatch?.[1] ?? '').trim();
      const pubDate = (pubDateMatch?.[1] ?? '').trim();
      const desc = stripHtmlTags(descMatch?.[1] ?? '').replace(/<!\[CDATA\[|\]\]>/g, '').trim();

      let sourceDomain: string | undefined;
      try {
        if (sourceUrl) {
          sourceDomain = new URL(sourceUrl).hostname.replace(/^www\./i, '');
        }
      } catch {
        sourceDomain = undefined;
      }

      if (title && link) {
        const snippet = [pubDate ? `(${pubDate})` : '', desc || title]
          .filter(Boolean)
          .join(' ')
          .slice(0, 350);
        items.push({ title, url: link, snippet, sourceDomain });
      }
    }

    return items;
  } catch {
    return [];
  }
}

/**
 * Mencari informasi di internet memakai Tavily/Serper (jika ada API key)
 * atau kombinasi gratis Google News RSS + DuckDuckGo + Wikipedia Indonesia tanpa API key.
 */
export async function searchInternet(
  query: string,
  externalSignal?: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const env = getEnv();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) return [];
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), 4500);

  try {
    if (env.TAVILY_API_KEY) {
      const items = await searchWithTavily(query, env.TAVILY_API_KEY, controller.signal);
      if (items.length > 0) return items;
    }
    if (env.SERPER_API_KEY) {
      const items = await searchWithSerper(query, env.SERPER_API_KEY, controller.signal);
      if (items.length > 0) return items;
    }

    const [newsRes, ddgRes, wikiRes] = await Promise.allSettled([
      searchGoogleNewsRss(query, controller.signal),
      searchDuckDuckGoHtml(query, controller.signal),
      searchWikipediaId(query, controller.signal),
    ]);

    const merged: WebSearchResultItem[] = [];
    if (newsRes.status === 'fulfilled') merged.push(...newsRes.value);
    if (ddgRes.status === 'fulfilled') merged.push(...ddgRes.value);
    if (wikiRes.status === 'fulfilled') merged.push(...wikiRes.value);

    return merged.slice(0, 5);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onAbort);
    }
  }
}

export function formatWebSearchContext(
  query: string,
  results: WebSearchResultItem[],
): string {
  if (results.length === 0) {
    return `\n\nHASIL PENCARIAN INTERNET ("${query}"):\nTidak ditemukan hasil pencarian yang relevan. Jika tidak yakin atas informasi terkini, sampaikan dengan jujur.`;
  }

  const lines = results.map(
    (item, idx) =>
      `${idx + 1}. ${item.title}\n   URL: ${item.url}\n   Ringkasan: ${item.snippet}`,
  );

  return [
    '',
    `HASIL PENCARIAN INTERNET UNTUK "${query}" (REFERENSI FAKTA TERKINI):`,
    ...lines,
    'Gunakan hasil pencarian di atas sebagai fakta terkini yang dapat dipercaya, sebutkan dengan ringkas dan jelas tanpa mengarang di luar fakta yang ada.',
  ].join('\n');
}

export function extractWebSources(
  results: WebSearchResultItem[],
): WebSearchSourceMeta[] {
  const seenDomains = new Set<string>();
  const sources: WebSearchSourceMeta[] = [];

  for (const item of results) {
    let domain = item.sourceDomain ?? '';
    if (!domain) {
      try {
        domain = new URL(item.url).hostname.replace(/^www\./i, '');
      } catch {
        continue;
      }
    }
    if (!domain || seenDomains.has(domain)) continue;
    seenDomains.add(domain);
    sources.push({
      url: item.url,
      domain,
      faviconUrl: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`,
      title: item.title,
    });
    if (sources.length >= 5) break;
  }

  return sources;
}

/**
 * Mengevaluasi apakah pesan memerlukan pencarian web; jika ya, memanggil callback status
 * lalu menyisipkan hasil pencarian ke system prompt dan mengembalikan sumber domainnya.
 */
export async function augmentPromptWithWebSearchIfNeeded(params: {
  systemPrompt: string;
  userText: string;
  nowReadable: string;
  onSearching?: (query: string) => Promise<void> | void;
  onAnalyzing?: (didSearch: boolean) => Promise<void> | void;
  signal?: AbortSignal;
}): Promise<{ systemPrompt: string; sources: WebSearchSourceMeta[] }> {
  const decision = await decideIfNeedsWebSearch(
    params.userText,
    params.nowReadable,
    params.signal,
  );
  if (!decision.needSearch || !decision.query || params.signal?.aborted) {
    await params.onAnalyzing?.(false);
    return { systemPrompt: params.systemPrompt, sources: [] };
  }

  await params.onSearching?.(decision.query);
  if (params.signal?.aborted) {
    return { systemPrompt: params.systemPrompt, sources: [] };
  }

  const results = await searchInternet(decision.query, params.signal);
  await params.onAnalyzing?.(true);

  return {
    systemPrompt: `${params.systemPrompt}${formatWebSearchContext(decision.query, results)}`,
    sources: extractWebSources(results),
  };
}
