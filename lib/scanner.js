const { execFile } = require('child_process');
const { isAlreadyUploaded } = require('./store');
const { authArgs, describeError } = require('./ytdlp');
const {
  detectPlatform,
  getSocialVideoId,
  isSupportedVideoUrl,
  isSupportedYouTubeVideoUrl,
  isSupportedSourceUrl,
  normalizeSocialUrl,
} = require('./platforms');

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

const MATCH_FILTER = '!is_live & !was_live & live_status =? "not_live" & duration <= 58 & duration >= 12';

/**
 * Normalizes a configured source into a scan descriptor for X (Twitter), Instagram, or Facebook.
 */
function normalizeSourceTarget(source, maxItems = 8) {
  const raw = String(source?.url || '').trim();

  if (!/^https?:\/\//i.test(raw)) {
    return { mode: 'social_search', query: raw, maxItems };
  }

  const platform = detectPlatform(raw);
  if (isSupportedSourceUrl(raw)) {
    let target = normalizeSocialUrl(raw);
    if (platform === 'youtube' && !isSupportedYouTubeVideoUrl(raw)) {
      const url = new URL(raw);
      const channel = url.pathname.match(/^\/(?:@[^/]+|(?:channel|c|user)\/[^/]+)/i);
      if (channel) {
        url.pathname = `${channel[0]}/shorts`;
        url.search = '';
        target = url.href;
      }
    }
    return { mode: 'direct_url', target, platform, maxItems };
  }

  return { mode: 'unsupported', target: raw, platform };
}

/**
 * Decode HTML entities in scraped search result URLs.
 */
function decodeHtmlEntities(str) {
  const entities = { amp: '&', quot: '"', '#39': "'", lt: '<', gt: '>' };
  return String(str || '').replace(/&(amp|quot|#39|lt|gt);/g, (_, entity) => entities[entity]);
}

/**
 * Extract candidate X, Instagram, and Facebook video URLs from search engine HTML.
 */
function extractSocialUrlsFromHtml(html) {
  const found = [];
  const seen = new Set();

  const pushIfValid = (rawCandidate) => {
    const decoded = decodeHtmlEntities(rawCandidate).trim();
    if (!decoded) return;

    // Unwrap DuckDuckGo / Bing redirect links if present
    let candidate = decoded;
    try {
      if (candidate.startsWith('//')) {
        candidate = 'https:' + candidate;
      }
      const link = new URL(candidate, 'https://html.duckduckgo.com');
      if (/(^|\.)duckduckgo\.com$/.test(link.hostname) && link.pathname === '/l/') {
        candidate = link.searchParams.get('uddg') || candidate;
      }
      if (/(^|\.)bing\.com$/.test(link.hostname) && link.pathname === '/ck/a') {
        const encoded = link.searchParams.get('u');
        if (encoded?.startsWith('a1')) candidate = Buffer.from(encoded.slice(2), 'base64url').toString('utf8');
      }
    } catch {
      // keep candidate as-is
    }

    if (!isSupportedVideoUrl(candidate)) return;
    const normalized = normalizeSocialUrl(candidate);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      found.push(normalized);
    }
  };

  // Match href="..." attributes
  const hrefRegex = /href=["']([^"']+)["']/gi;
  let match;
  while ((match = hrefRegex.exec(html)) !== null) {
    pushIfValid(match[1]);
  }

  // Also match bare URLs in text/snippets
  const urlRegex = /https?:\/\/(?:www\.|mobile\.|m\.|web\.)?(?:x\.com|twitter\.com|instagram\.com|instagr\.am|facebook\.com|fb\.watch)\/[^\s"'<>)]+/gi;
  while ((match = urlRegex.exec(html)) !== null) {
    pushIfValid(match[0]);
  }

  return found;
}

/**
 * Fetch HTML from a search URL with a timeout and browser-like headers.
 */
async function fetchSearchHtml(searchUrl) {
  const res = await fetch(searchUrl, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok || res.status === 202) {
    throw new Error(`HTTP ${res.status}`);
  }
  return await res.text();
}

async function searchExa(query) {
  const response = await fetch('https://mcp.exa.ai/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'web_search_exa', arguments: { query, numResults: 12 } },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const body = (await response.text()).trim();
  let data;
  if (body.startsWith('{')) {
    data = JSON.parse(body);
  } else {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const payload = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart());
      if (!payload.length) continue;
      const message = JSON.parse(payload.join('\n'));
      if (message.id === 1) {
        data = message;
        break;
      }
    }
  }
  if (data?.error || data?.result?.isError || !Array.isArray(data?.result?.content)) {
    throw new Error('Search request failed or free allowance was reached');
  }
  const content = data.result.content.map((item) => item.text || '').join('\n');
  return extractSocialUrlsFromHtml(content);
}

/**
 * Use keyless search services for public post discovery.
 */
async function searchWebForSocialUrls(platform, query) {
  const matchesPlatform = (url) => isSupportedVideoUrl(url) && detectPlatform(url) === platform;
  const errors = [];
  try {
    const urls = (await searchExa(query)).filter(matchesPlatform);
    if (urls.length > 0) return { urls, errors };
  } catch (err) {
    errors.push(`Exa: ${err.cause?.code || err.message}`);
  }

  const encoded = encodeURIComponent(query);
  const providers = [
    ['DuckDuckGo', `https://html.duckduckgo.com/html/?q=${encoded}`],
    ['Bing', `https://www.bing.com/search?q=${encoded}`],
  ];
  for (const [name, endpoint] of providers) {
    try {
      const urls = extractSocialUrlsFromHtml(await fetchSearchHtml(endpoint)).filter(matchesPlatform);
      if (urls.length > 0) return { urls, errors };
    } catch (err) {
      errors.push(`${name}: ${err.cause?.code || err.message}`);
    }
  }
  return { urls: [], errors };
}

/**
 * Discover candidate video URLs across X (Twitter), Instagram, and Facebook for a keyword query.
 * Interleaves results round-robin across all 3 platforms for balanced coverage.
 */
async function discoverSocialVideoUrls(keyword, maxItems = 8) {
  const cleanQuery = String(keyword || '').trim().replace(/(?:^|\s)#?shorts$/i, '').trim().slice(0, 300);
  if (!cleanQuery) return { urls: [], errors: [] };

  const results = await Promise.all([
    searchWebForSocialUrls('x', `site:x.com ${cleanQuery} X post status video`),
    searchWebForSocialUrls('instagram', `site:instagram.com ${cleanQuery} reel`),
    searchWebForSocialUrls('facebook', `site:facebook.com ${cleanQuery} reel`),
  ]);

  // Round-robin interleave across X, Instagram, and Facebook
  const urls = [];
  const seen = new Set();
  const targetCount = Math.max(maxItems * 2, 12);
  const longestResult = Math.max(...results.map((result) => result.urls.length));
  for (let index = 0; index < longestResult && urls.length < targetCount; index++) {
    for (const result of results) {
      if (urls.length >= targetCount) break;
      const link = result.urls[index];
      if (!link) continue;
      const key = `${detectPlatform(link)}:${getSocialVideoId(link)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      urls.push(normalizeSocialUrl(link));
    }
  }

  return { urls, errors: [...new Set(results.flatMap((result) => result.errors))] };
}

/**
 * Parse yt-dlp JSON lines into filtered candidate objects.
 */
function parseYtDlpCandidates(stdout, source, target) {
  const candidates = [];
  const lines = String(stdout || '').trim().split('\n');
  const matchesTarget = detectPlatform(target) === 'youtube' ? isSupportedYouTubeVideoUrl : isSupportedVideoUrl;
  const singleVideo = matchesTarget(target);
  if (singleVideo && isAlreadyUploaded(target)) return candidates;

  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      const videoId = item.id;

      // Reject live streams or upcoming premieres
      if (
        item.is_live === true ||
        item.was_live === true ||
        item.live_status === 'is_live' ||
        item.live_status === 'is_upcoming' ||
        item.live_status === 'post_live'
      ) {
        continue;
      }

      if (typeof item.duration === 'number' && (item.duration > 58 || item.duration < 12)) {
        continue;
      }

      const extractedUrl = [item.webpage_url, item.url].find(matchesTarget);
      const videoUrl = singleVideo ? target : extractedUrl;
      if (!videoUrl || !videoId) continue;

      const platform = detectPlatform(videoUrl);
      if (isAlreadyUploaded(String(videoId)) || (extractedUrl && isAlreadyUploaded(extractedUrl))) continue;

      candidates.push({
        id: String(videoId),
        url: normalizeSocialUrl(videoUrl),
        platform,
        title: item.title || 'Untitled Clip',
        description: item.description || '',
        duration: item.duration || null,
        viewCount: item.view_count || null,
        uploader: item.uploader || item.channel || source.name || 'Creator',
        channelUrl: item.channel_url || item.uploader_url || '',
        sourceName: source.name || source.url,
        sourcePercentage: Number(source.percentage || source.weight || 0),
      });
    } catch {
      // ignore malformed JSON lines
    }
  }

  return candidates;
}

/**
 * Run yt-dlp metadata extraction on a single URL or playlist/tag URL.
 */
function scanDirectUrl(target, ytDlpPath, maxItems, source) {
  return new Promise((resolve) => {
    const singleVideo = isSupportedVideoUrl(target) || isSupportedYouTubeVideoUrl(target);
    const flatPlaylist = !singleVideo && detectPlatform(target) === 'youtube';
    const args = [
      '--no-warnings',
      ...(flatPlaylist ? ['--flat-playlist'] : ['--no-flat-playlist']),
      ...(singleVideo ? ['--no-playlist'] : []),
      ...authArgs(target),
      '--dump-json',
      '--playlist-end', String(singleVideo ? 1 : maxItems),
      '--match-filter', MATCH_FILTER,
      '--',
      target,
    ];

    execFile(ytDlpPath, args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const items = parseYtDlpCandidates(stdout, source, target);
      if (err && items.length === 0) {
        const raw = String(stderr || err.message || '').replace(/\s+/g, ' ').trim().slice(0, 400);
        return resolve({ items: [], error: raw });
      }
      resolve({ items, error: null });
    });
  });
}

/**
 * Scan a single source (keyword across X/Instagram/Facebook, or direct X/Instagram/Facebook URL).
 * @returns {Promise<{ items: Array, error: string|null }>}
 */
async function scanSource(source, ytDlpPath, maxItems = 8) {
  const normalized = normalizeSourceTarget(source, maxItems);

  if (normalized.mode === 'unsupported') {
    const msg = `Unsupported source URL "${normalized.target}". Provide a supported video URL or a keyword query.`;
    console.warn(`[Scanner] ${msg}`);
    return { items: [], error: msg };
  }

  if (normalized.mode === 'direct_url') {
    const res = await scanDirectUrl(normalized.target, ytDlpPath, maxItems, source);
    if (res.error) {
      console.warn(`[Scanner] Warning querying source "${source.name || normalized.target}": ${describeError(res.error).slice(0, 240)}`);
    }
    return res;
  }

  // Social keyword search across X (Twitter), Instagram, and Facebook
  const { urls, errors } = await discoverSocialVideoUrls(normalized.query, maxItems);
  if (urls.length === 0) {
    const detail = errors.length ? ` ${errors.join('; ')}.` : '';
    return { items: [], error: `Free search found no Instagram, X, or Facebook video links.${detail}` };
  }

  const probePool = urls.filter((url) => !isAlreadyUploaded(url)).slice(0, Math.max(maxItems * 2, 10));
  const results = [];
  const probeErrors = [];
  let nextIdx = 0;
  let found = 0;

  const probeWorker = async () => {
    while (nextIdx < probePool.length && found < maxItems) {
      const index = nextIdx++;
      const res = await scanDirectUrl(probePool[index], ytDlpPath, 1, source);
      if (res.error) {
        probeErrors.push(res.error);
      } else if (res.items.length > 0) {
        results[index] = res.items;
        found += res.items.length;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, probePool.length) }, () => probeWorker()));

  if (found === 0 && probeErrors.length > 0) {
    return { items: [], error: probeErrors[0] };
  }

  return { items: results.flat().slice(0, maxItems), error: null };
}

/**
 * Scan all configured sources and gather non-duplicate candidates strictly under 60 seconds.
 */
async function scanAllSources(sources, ytDlpPath, maxTotal = 15) {
  if (!sources || sources.length === 0) {
    return { candidates: [], errors: [] };
  }

  const concurrency = Math.max(1, Math.min(10, Number(process.env.SCAN_CONCURRENCY) || 3));
  const perSource = new Array(sources.length);
  let nextIndex = 0;
  const perSourceLimit = Math.max(5, Number(process.env.SCAN_PER_SOURCE) || 8);

  const worker = async () => {
    while (nextIndex < sources.length) {
      const index = nextIndex++;
      const result = await scanSource(sources[index], ytDlpPath, perSourceLimit);
      perSource[index] = result;
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, sources.length) }, () => worker()));

  const allCandidates = [];
  const errors = [];
  const seenIds = new Set();

  for (let i = 0; i < perSource.length; i++) {
    const result = perSource[i];
    if (!result) continue;
    if (result.error) {
      errors.push({ source: sources[i].name || sources[i].url, error: result.error });
      continue;
    }
    for (const c of result.items) {
      if (!seenIds.has(c.id)) {
        seenIds.add(c.id);
        allCandidates.push(c);
      }
    }
  }

  return { candidates: allCandidates, errors };
}

module.exports = {
  scanSource,
  scanAllSources,
  normalizeSourceTarget,
  discoverSocialVideoUrls,
  extractSocialUrlsFromHtml,
};
