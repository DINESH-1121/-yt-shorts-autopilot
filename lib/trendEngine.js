const aiClient = require('./aiClient');
const fs = require('fs');
const path = require('path');

const TREND_CACHE_PATH = path.join(__dirname, '..', 'trend-queries.json');
// Trend queries are cached for 1 hour by default (override with TREND_CACHE_HOURS)
const TREND_CACHE_TTL_MS = Math.max(0, Number(process.env.TREND_CACHE_HOURS ?? 1)) * 60 * 60 * 1000;

/**
 * Returns cached trend queries while they are still fresh, otherwise null.
 * Invalidates cache if the configured topic fingerprint has changed.
 */
function readTrendCache(expectedFingerprint = null) {
  if (TREND_CACHE_TTL_MS === 0) return null;
  try {
    const cached = JSON.parse(fs.readFileSync(TREND_CACHE_PATH, 'utf-8'));
    if (!Array.isArray(cached?.queries) || cached.queries.length === 0) return null;
    const age = Date.now() - new Date(cached.generatedAt).getTime();
    if (!Number.isFinite(age) || age > TREND_CACHE_TTL_MS) return null;
    if (expectedFingerprint && cached.topicsFingerprint && cached.topicsFingerprint !== expectedFingerprint) {
      return null;
    }
    return { queries: cached.queries, generatedAt: cached.generatedAt };
  } catch {
    return null;
  }
}

function writeTrendCache(queries, topicsFingerprint = '') {
  try {
    fs.writeFileSync(TREND_CACHE_PATH, JSON.stringify({
      generatedAt: new Date().toISOString(),
      topicsFingerprint,
      queries
    }, null, 2));
  } catch (err) {
    console.warn('[TrendEngine] Could not write trend cache:', err.message);
  }
}

function clearTrendCache() {
  try {
    if (fs.existsSync(TREND_CACHE_PATH)) {
      fs.unlinkSync(TREND_CACHE_PATH);
      console.log('[TrendEngine] 🗑️ Cleared trend queries cache.');
    }
  } catch (err) {
    console.warn('[TrendEngine] Could not clear trend cache:', err.message);
  }
}

const TREND_POOLS = {
  anime: [
    'Solo Leveling edits',
    'Attack on Titan edits',
    'Jujutsu Kaisen edits',
    'Demon Slayer edits',
    'anime fight highlights',
  ],
  smart_mix: [
    'gaming clutch plays',
    'unusual gameplay moments',
    'new technology demos',
    'gaming speedrun highlights',
    'gaming tournament highlights',
    'gadgets in action',
  ],
  gaming: [
    'gaming clutch plays',
    'speedrun highlights',
    'esports tournament highlights',
    'unusual gameplay moments',
    'Minecraft build showcase',
  ],
  awaited_launches: [
    'upcoming games gameplay reveal',
    'new game launch trailer',
    'upcoming console hands on',
    'new game demo highlights',
    'upcoming game graphics showcase',
  ],
  trending_now: [
    'trending gaming clips',
    'viral technology demos',
    'viral animation edits',
    'trending sports highlights',
    'viral live music moments',
  ],
};

/**
 * Generates dynamic high-hype search queries aligned with creator strategy and trending topics
 * @param {object} opts
 * @param {string} [opts.model] Preferred model ref ("provider/model"); the free-model chain handles fallback
 * @param {number} [opts.count]
 * @param {boolean} [opts.forceRefresh] Bypass the on-disk query cache
 * @param {string} [opts.nicheFocus] Strategy focus
 * @param {Array} [opts.sources] Configured creator sources
 */
async function getDynamicSearchQueries({ model = 'opencode/glm-5.3-flash-free', count = 5, forceRefresh = false, nicheFocus = 'smart_mix', sources = [] } = {}) {
  const sourceTopics = (sources || [])
    .map((source) => String(source.name || source.url || '').trim())
    .filter((topic) => topic && !/^https?:\/\//i.test(topic));
  const topicsFingerprint = [nicheFocus, ...sourceTopics.slice().sort()].join('|');
  const presetTopics = TREND_POOLS[nicheFocus] || TREND_POOLS.smart_mix;

  if (!forceRefresh) {
    const cached = readTrendCache(topicsFingerprint);
    if (cached) {
      console.log(`[TrendEngine] ♻️ Using cached trend queries from ${cached.generatedAt}`);
      return cached.queries.slice(0, count);
    }
    if (sourceTopics.length === 0) {
      const start = Math.floor(Date.now() / 86400000) % presetTopics.length;
      return [...presetTopics.slice(start), ...presetTopics.slice(0, start)].slice(0, count);
    }
  }

  const preferredModel = aiClient.normalizeModelName(model);

  try {
    let focusInstructions = '';
    if (sourceTopics.length > 0) {
      focusInstructions = `The creator focuses strictly on these target topics/categories:
${sourceTopics.map(t => `- ${t}`).join('\n')}

MANDATORY RULES:
- Every generated query MUST be directly relevant to one of the creator's target topics listed above.
- Distribute the ${count} queries evenly across the creator's target topics so each topic gets viral discovery coverage.
- NEVER generate random unrelated topics (no magic tricks, animal fails, life hacks, or random gadget reviews unless in target list).
- For cinema/movies (e.g. Christopher Nolan, Dune, Marvel), generate queries for scene edits, trailers, or cinematic moments (e.g. "epic scenes edit", "cinematic edit").
- For anime, generate queries for epic fight edits or viral anime moments.
- For gaming, generate queries for high-stakes clutch plays or viral gaming clips.`;
    } else {
      focusInstructions = `Content Focus Mode: ${nicheFocus}
- Include diverse queries spanning popular gaming, trending entertainment/anime, viral cinema, or innovative tech depending on the focus mode.`;
    }

    const prompt = `You are an elite viral short-form video trends strategist targeting high-CTR vertical clips on X (Twitter), Instagram Reels, and Facebook Reels.
Generate exactly ${count} diverse, high-CTR search queries to discover the freshest, most viral short-form videos on X (Twitter), Instagram, and Facebook right now.

${focusInstructions}

Requirements:
- Each query must be 2-5 clean keywords optimized for discovering viral clips on X (Twitter), Instagram Reels, and Facebook Reels.
- Do NOT include "#shorts" or "youtube" in the queries.
- Return ONLY a valid JSON array of ${count} query strings. For example: ["<query_1>", "<query_2>", "<query_3>"]`;

    const { result: queries } = await aiClient.generateJSON(prompt, {
      model: preferredModel,
      task: 'metadata',
      expectArray: true
    });

    if (Array.isArray(queries) && queries.length > 0) {
      console.log(`[TrendEngine] 🧠 AI generated ${queries.length} dynamic queries matching target topics:`, queries);
      writeTrendCache(queries, topicsFingerprint);
      return queries.slice(0, count);
    }
  } catch (err) {
    console.warn('[TrendEngine] AI dynamic query error, using target-aligned fallback:', err.message);
  }

  // Fallback: If AI fails or returns empty, construct targeted queries directly from configured sources
  if (sourceTopics.length > 0) {
    const suffixes = ['viral edit', 'epic moments', 'best scenes', 'trending clips', '4k edit'];
    const targeted = [];
    const shuffledTopics = [...sourceTopics].sort(() => 0.5 - Math.random());
    for (let i = 0; i < count; i++) {
      const topic = shuffledTopics[i % shuffledTopics.length];
      const suffix = suffixes[i % suffixes.length];
      targeted.push(`${topic} ${suffix}`);
    }
    console.log(`[TrendEngine] 🎯 Generated ${targeted.length} target-aligned fallback queries:`, targeted);
    writeTrendCache(targeted, topicsFingerprint);
    return targeted;
  }

  return presetTopics.slice(-count);
}

module.exports = {
  getDynamicSearchQueries,
  clearTrendCache,
  TREND_POOLS,
  readTrendCache,
  TREND_CACHE_PATH
};
