const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  detectPlatform,
  isSupportedVideoUrl,
  isSupportedSourceUrl,
  normalizeSocialUrl,
} = require('./lib/platforms');
const {
  normalizeSourceTarget,
  extractSocialUrlsFromHtml,
  scanSource,
  scanAllSources,
} = require('./lib/scanner');
const { extractCanonicalId } = require('./lib/store');
const { authArgs, downloadVideo, fetchVideoMetadata, isDownloadUrl } = require('./lib/ytdlp');

// 1. Platform detection & URL validation
assert.strictEqual(detectPlatform('https://x.com/user/status/1234567890'), 'x');
assert.strictEqual(detectPlatform('https://twitter.com/user/status/1234567890'), 'x');
assert.strictEqual(detectPlatform('https://www.instagram.com/reel/C8abc123/'), 'instagram');
assert.strictEqual(detectPlatform('https://www.facebook.com/reel/987654321'), 'facebook');
assert.strictEqual(detectPlatform('https://fb.watch/abc123XYZ/'), 'facebook');
assert.strictEqual(detectPlatform('https://www.youtube.com/shorts/abc12345678'), 'youtube');

assert.strictEqual(isSupportedVideoUrl('https://x.com/NASA/status/1800000000000000000?s=20'), true);
assert.strictEqual(isSupportedVideoUrl('https://twitter.com/i/status/1800000000000000000'), true);
assert.strictEqual(isSupportedVideoUrl('https://fxtwitter.com/NASA/status/1800000000000000000'), true);
assert.strictEqual(isSupportedVideoUrl('https://www.instagram.com/reel/C8xyz123_/?igsh=abc'), true);
assert.strictEqual(isSupportedVideoUrl('https://www.instagram.com/p/C8xyz123_/'), true);
assert.strictEqual(isSupportedVideoUrl('https://www.instagram.com/stories/user/1234567890/'), true);
assert.strictEqual(isSupportedVideoUrl('https://www.facebook.com/reel/1234567890123'), true);
assert.strictEqual(isSupportedVideoUrl('https://www.facebook.com/watch/?v=1234567890123'), true);
assert.strictEqual(isSupportedVideoUrl('https://www.facebook.com/somepage/videos/1234567890123'), true);
assert.strictEqual(isSupportedVideoUrl('https://www.facebook.com/share/r/1A2b3C4d/'), true);
assert.strictEqual(isSupportedVideoUrl('https://fb.watch/u1234567/'), true);
assert.strictEqual(isSupportedVideoUrl('https://facebook.com/watch?v=1234567890123'), true);
assert.strictEqual(isSupportedVideoUrl('https://m.facebook.com/video.php?v=1234567890123'), true);
assert.strictEqual(isSupportedVideoUrl('https://www.facebook.com/page/videos/clip-title/1234567890123/'), true);
assert.strictEqual(isSupportedVideoUrl('https://www.instagram.com/username/reel/C8xyz123_/'), true);
assert.strictEqual(isSupportedVideoUrl('https://x.com/i/web/status/1234567890123'), true);
assert.strictEqual(isSupportedVideoUrl('https://facebook.com/watch?preview=1234567890123'), false);
assert.strictEqual(isSupportedVideoUrl('https://x.com/user/status/123evil'), false);
assert.strictEqual(isSupportedVideoUrl('https://not-facebook.com/reel/1234567890123'), false);
assert.strictEqual(isSupportedVideoUrl('https://x.com@localhost/user/status/123'), false);

// YouTube remains available through explicit source and upload links.
assert.strictEqual(isSupportedVideoUrl('https://www.youtube.com/shorts/abc12345678'), false);
assert.strictEqual(isDownloadUrl('https://www.youtube.com/watch?v=abc12345678'), true);
assert.strictEqual(isDownloadUrl('https://youtu.be/abc12345678'), true);

// Source URLs (including tags/profiles)
assert.strictEqual(isSupportedSourceUrl('https://www.instagram.com/explore/tags/anime/'), true);
assert.strictEqual(isSupportedSourceUrl('https://x.com/anime_clips'), true);
assert.strictEqual(isSupportedSourceUrl('https://www.facebook.com/somepage/reels/'), true);
assert.strictEqual(isSupportedSourceUrl('https://www.youtube.com/@Channel/shorts'), true);

// 2. URL normalization
assert.strictEqual(
  normalizeSocialUrl('https://fxtwitter.com/user/status/12345?s=20&t=xyz'),
  'https://x.com/user/status/12345'
);
assert.strictEqual(
  normalizeSocialUrl('https://www.instagram.com/reel/C8xyz/?igsh=123'),
  'https://www.instagram.com/reel/C8xyz/'
);
assert.strictEqual(
  normalizeSocialUrl('https://www.instagram.com/username/reel/C8xyz/?igsh=123'),
  'https://www.instagram.com/reel/C8xyz/'
);
assert.strictEqual(
  normalizeSocialUrl('https://www.facebook.com/page/videos/clip-title/1234567890123/'),
  'https://www.facebook.com/page/videos/1234567890123/'
);
assert.strictEqual(
  normalizeSocialUrl('https://www.facebook.com/watch/?v=999888&ref=sharing'),
  'https://www.facebook.com/watch/?v=999888'
);

// 3. Scanner target normalization
assert.deepStrictEqual(normalizeSourceTarget({ type: 'keyword', url: 'Loki' }, 8), {
  mode: 'social_search',
  query: 'Loki',
  maxItems: 8,
});
assert.strictEqual(
  normalizeSourceTarget({ type: 'channel', url: 'https://www.youtube.com/@Channel/videos' }, 8).target,
  'https://www.youtube.com/@Channel/shorts'
);
assert.strictEqual(
  normalizeSourceTarget({ type: 'channel', url: 'https://www.instagram.com/explore/tags/loki/' }, 8).mode,
  'direct_url'
);

// 4. HTML URL extraction from search results
const mockHtml = `
  <a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fx.com%2Fmarvel%2Fstatus%2F1777777777777777777%3Fs%3D20">X</a>
  <a href="https://www.instagram.com/reel/C9abcDEF/?igsh=foo">IG</a>
  <a href="https://www.facebook.com/reel/555666777888">FB</a>
  <a href="https://www.bing.com/ck/a?u=a1${Buffer.from('https://facebook.com/watch?v=555666777999').toString('base64url')}">FB Watch</a>
  <a href="https://www.youtube.com/shorts/abcdefghijk">YT (should be ignored)</a>
`;
const extracted = extractSocialUrlsFromHtml(mockHtml);
assert.deepStrictEqual(extracted, [
  'https://x.com/marvel/status/1777777777777777777',
  'https://www.instagram.com/reel/C9abcDEF/',
  'https://www.facebook.com/reel/555666777888',
  'https://www.facebook.com/watch/?v=555666777999',
]);

// 5. Canonical ID extraction
assert.strictEqual(extractCanonicalId('https://x.com/marvel/status/1777777777777777777'), '1777777777777777777');
assert.strictEqual(extractCanonicalId('https://www.instagram.com/reel/C9abcDEF/'), 'C9abcDEF');
assert.strictEqual(extractCanonicalId('https://www.facebook.com/watch/?v=555666777888'), '555666777888');
assert.strictEqual(extractCanonicalId('https://fb.watch/abc123XYZ/'), 'abc123XYZ');
assert.strictEqual(extractCanonicalId('https://instagr.am/p/C9abcDEF/'), 'C9abcDEF');
assert.strictEqual(extractCanonicalId('https://www.youtube.com/watch?list=test&v=abc12345678'), 'abc12345678');
assert.strictEqual(extractCanonicalId('https://youtu.be/abc12345678'), 'abc12345678');
assert.strictEqual(extractCanonicalId('https://example.com/youtube.com/watch?v=abc12345678'), 'https://example.com/youtube.com/watch?v=abc12345678');

const previousSocialBrowser = process.env.YTDLP_SOCIAL_COOKIES_FROM_BROWSER;
const youtubeAuth = authArgs('https://youtu.be/abc12345678');
process.env.YTDLP_SOCIAL_COOKIES_FROM_BROWSER = 'chrome:Profile 2';
for (const url of [
  'https://www.instagram.com/reel/C9abcDEF/',
  'https://x.com/example/status/1777777777777777777',
  'https://www.facebook.com/reel/555666777888',
]) {
  assert.deepStrictEqual(authArgs(url), ['--cookies-from-browser', 'chrome:Profile 2']);
}
assert.deepStrictEqual(authArgs('https://youtu.be/abc12345678'), youtubeAuth);
if (previousSocialBrowser === undefined) delete process.env.YTDLP_SOCIAL_COOKIES_FROM_BROWSER;
else process.env.YTDLP_SOCIAL_COOKIES_FROM_BROWSER = previousSocialBrowser;

async function testFetchAndDownload() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shorts-social-'));
  const ytDlp = path.join(directory, 'fake-yt-dlp');
  const originalFetch = global.fetch;
  try {
    fs.writeFileSync(ytDlp, `#!${process.execPath}
const fs = require('fs');
const assert = require('assert');
const args = process.argv.slice(2);
const url = new URL(args.at(-1));
const item = {
  id: url.searchParams.get('v') || url.pathname.match(/[^/]+/g).at(-1),
  title: 'A short title',
  channel: 'Example creator',
  description: 'Line one\\nLine two',
  duration: url.pathname.includes('Toolong') ? 70 : 18,
  webpage_url: url.href,
};
assert.strictEqual(args.at(-2), '--');
if (args.includes('--dump-json')) {
  assert(args.includes('--no-flat-playlist'));
  console.log(JSON.stringify(item));
} else {
  assert.strictEqual(args[args.indexOf('--playlist-items') + 1], '1');
  if (args.includes('--skip-download')) {
    console.log(JSON.stringify(item));
  } else {
    const output = args[args.indexOf('-o') + 1].replace('%(id)s', item.id).replace('%(ext)s', 'mp4');
    if (url.pathname.includes('fail')) {
      fs.writeFileSync(output + '.part', 'incomplete');
      process.exit(1);
    }
    if (url.pathname.includes('skip')) process.exit(0);
    fs.writeFileSync(output, 'video fixture');
    console.log('[download]   42.5%');
    console.log('downloaded-video:' + JSON.stringify(output));
  }
}
`, { mode: 0o755 });

    const urls = {
      x: 'https://x.com/test/status/9900131319999999999',
      instagram: 'https://www.instagram.com/reel/SocialFixture91/',
      facebook: 'https://www.facebook.com/watch/?v=997181818199',
    };
    const sources = Object.values(urls).map((url) => ({ type: 'channel', url }));
    const scan = await scanAllSources(sources, ytDlp);
    assert.deepStrictEqual(scan.errors, []);
    assert.deepStrictEqual(scan.candidates.map((item) => item.platform), Object.keys(urls));

    global.fetch = async (url, options) => {
      if (new URL(url).hostname === 'mcp.exa.ai') return mockExaResponse(options, urls);
      const query = new URL(url).searchParams.get('q');
      const target = Object.keys(urls).find((platform) => query.includes(`site:${platform}.com`));
      return { ok: true, text: async () => `<a href="${urls[target]}">Video</a>` };
    };
    const keywordScan = await scanSource({ type: 'keyword', url: 'cats' }, ytDlp, 3);
    assert.strictEqual(keywordScan.error, null);
    assert.deepStrictEqual(keywordScan.items.map((item) => item.platform).sort(), Object.keys(urls).sort());

    const fallbackRequests = [];
    global.fetch = async (url) => {
      const endpoint = new URL(url);
      fallbackRequests.push(endpoint.hostname);
      if (endpoint.hostname === 'mcp.exa.ai') return { ok: false, status: 429 };
      if (endpoint.hostname === 'html.duckduckgo.com') return { ok: true, status: 202 };
      return { ok: true, status: 200, text: async () => mockHtml };
    };
    const fallbackScan = await scanSource({ type: 'keyword', url: 'cats' }, ytDlp, 3);
    assert(fallbackRequests.some((host) => host === 'www.bing.com'));
    assert.deepStrictEqual(fallbackScan.items.map((item) => item.platform).sort(), Object.keys(urls).sort());

    global.fetch = async () => { throw new Error('offline fixture'); };
    const unavailable = await scanSource({ type: 'keyword', url: 'cats' }, ytDlp, 3);
    assert.match(unavailable.error, /Exa: offline fixture.*DuckDuckGo: offline fixture.*Bing: offline fixture/);

    const longScan = await scanSource({ url: 'https://instagram.com/reel/Toolong/' }, ytDlp);
    assert.deepStrictEqual(longScan, { items: [], error: null });

    for (const item of scan.candidates) {
      const metadata = await fetchVideoMetadata(ytDlp, item.url);
      assert.strictEqual(metadata.description, 'Line one\nLine two');
      assert.strictEqual(metadata.uploader, 'Example creator');
      const progress = [];
      const result = await downloadVideo(ytDlp, directory, item.url, (message) => progress.push(message), item);
      assert.strictEqual(result.metadata.id, item.id);
      assert.strictEqual(fs.readFileSync(result.filePath, 'utf8'), 'video fixture');
      assert(progress.includes('Downloading: 42.5%'));
    }

    await assert.rejects(downloadVideo(ytDlp, directory, 'https://instagram.com/p/fail/'), /Download failed/);
    fs.writeFileSync(path.join(directory, 'old_skip.mp4'), 'old video');
    await assert.rejects(downloadVideo(ytDlp, directory, 'https://instagram.com/p/skip/'), /No completed video/);
    assert(!fs.readdirSync(directory).some((file) => file.endsWith('.part')));

    await testScheduledDiscovery(ytDlp, directory, urls);
  } finally {
    global.fetch = originalFetch;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function mockExaResponse(options, urls, streamed = false) {
  const request = JSON.parse(options.body);
  assert.strictEqual(request.params.name, 'web_search_exa');
  assert(!Object.keys(options.headers).some((header) => /key|cookie|authorization/i.test(header)));
  const query = request.params.arguments.query;
  const platform = Object.keys(urls).find((name) => query.includes(`site:${name}.com`));
  assert(platform);
  const payload = JSON.stringify({
    id: request.id,
    result: { content: [{ type: 'text', text: `Title: Example video\nURL: ${urls[platform]}\n` }] },
  });
  return { ok: true, text: async () => streamed ? `event: message\r\ndata: ${payload}\r\n\r\n` : payload };
}

async function testScheduledDiscovery(ytDlp, directory, urls) {
  const config = {
    enabled: true,
    schedule: '0 */8 * * *',
    sources: [],
    autoTrending: true,
    nicheFocus: 'gaming',
    privacy: 'private',
    enableVisualHook: false,
    enableLocalEnhancement: false,
    maxDailyUploads: 1,
  };
  const entries = [{
    id: 'previousUploadFixture',
    status: 'uploaded',
    uploadedAt: new Date().toISOString(),
  }];
  const store = require('./lib/store');
  store.getConfig = () => config;
  store.getHistory = () => entries;
  store.addToHistory = (entry) => entries.push(entry);

  const cron = require('node-cron');
  let runScheduledCycle;
  cron.schedule = (expression, callback) => {
    assert.strictEqual(expression, config.schedule);
    runScheduledCycle = callback;
    return { stop() {} };
  };

  require('./lib/shortsFormatter').ensureShortsFormat = async (file) => file;
  require('./lib/visualIdentity').getActiveBrandProfile = () => null;
  const quality = require('./lib/qualityChecker');
  quality.heuristicQualityCheck = () => ({ decision: 'APPROVE' });
  quality.checkVideoQuality = async () => ({ decision: 'APPROVE', reason: 'Fixture passed' });
  require('./lib/aiEngine').selectAndOptimizeVideo = async (candidates) => {
    assert.deepStrictEqual([...new Set(candidates.map((item) => item.platform))].sort(), Object.keys(urls).sort());
    return {
      selectedCandidate: candidates[0],
      optimizedTitle: 'Fixture title',
      optimizedDescription: 'Fixture description',
      aiReasoning: 'Fixture selected',
    };
  };

  const requests = [];
  global.fetch = async (url, options) => {
    const endpoint = new URL(url);
    assert.strictEqual(endpoint.hostname, 'mcp.exa.ai');
    requests.push(JSON.parse(options.body).params.arguments.query);
    return mockExaResponse(options, urls, true);
  };

  const { runAutoPilotCycle, setupScheduler } = require('./lib/autopilot');
  const dependencies = {
    ytDlpPath: ytDlp,
    oauth2Client: { credentials: { access_token: 'fixture-token' } },
    downloadFn: (url, onProgress, item) => downloadVideo(ytDlp, directory, url, onProgress, item),
    uploadFn: async (file, metadata) => {
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'video fixture');
      assert.strictEqual(metadata.privacy, 'private');
      return {
        videoId: 'scheduledFixture',
        url: 'https://www.youtube.com/watch?v=scheduledFixture',
        privacy: metadata.privacy,
      };
    },
  };
  setupScheduler(dependencies);

  assert.equal(typeof runScheduledCycle, 'function');
  await runScheduledCycle();
  assert(requests.some((query) => /gaming|gameplay|speedrun|esports|Minecraft/i.test(query)));
  assert.equal(entries.length, 2);
  assert.equal(entries[1].status, 'uploaded');
  assert.equal(entries[1].newVideoId, 'scheduledFixture');

  const rejected = await runAutoPilotCycle({
    ...dependencies,
    uploadFn: async () => {
      throw Object.assign(new Error('YouTube rejected the upload because the channel reached its upload limit.'), {
        youtubeUploadLimit: 'channel',
      });
    },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.youtubeUploadLimit, 'channel');
  assert.equal(entries.length, 2);
}

testFetchAndDownload()
  .then(() => console.log('All social source tests passed.'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
