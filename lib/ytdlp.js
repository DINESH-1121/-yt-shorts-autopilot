/**
 * Shared yt-dlp source video and authentication helpers.
 *
 * Some posts require a signed-in browser session for yt-dlp to extract video:
 *
 *   YTDLP_COOKIES=/path/to/cookies.txt     # exported Netscape cookie file
 *   YTDLP_COOKIES_FROM_BROWSER=chrome      # chrome | edge | safari | firefox ...
 *   YTDLP_SOCIAL_COOKIES_FROM_BROWSER=chrome  # overrides shared settings for Instagram/X/Facebook
 *
 * YTDLP_COOKIES wins when both are set.
 */

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { randomUUID } = require('crypto');
const { createInterface } = require('readline');
const { detectPlatform, isSupportedVideoUrl, isSupportedYouTubeVideoUrl, normalizeSocialUrl } = require('./platforms');

const PROJECT_ROOT = path.join(__dirname, '..');

let _cachedAuthArgs = null;

function resetAuthArgsCache() {
  _cachedAuthArgs = null;
}

/**
 * Auth/extractor args to prepend to any yt-dlp invocation.
 */
function authArgs(url) {
  const platform = detectPlatform(url);
  const socialBrowser = process.env.YTDLP_SOCIAL_COOKIES_FROM_BROWSER?.trim();
  if (socialBrowser && ['x', 'instagram', 'facebook'].includes(platform)) {
    return ['--cookies-from-browser', socialBrowser];
  }

  if (_cachedAuthArgs !== null) {
    return [..._cachedAuthArgs];
  }

  const args = [];

  const cookiesFile = (process.env.YTDLP_COOKIES || '').trim();
  let cookiesPassed = false;

  if (cookiesFile) {
    const resolved = path.isAbsolute(cookiesFile) ? cookiesFile : path.join(PROJECT_ROOT, cookiesFile);
    if (fs.existsSync(resolved)) {
      try {
        fs.accessSync(resolved, fs.constants.R_OK);
        args.push('--cookies', resolved);
        cookiesPassed = true;
      } catch (permErr) {
        console.warn(`[ytDlp] ⚠️ YTDLP_COOKIES exists at ${resolved} but cannot be read (macOS permission/EPERM). Checking project root...`);
      }
    } else {
      console.warn(`[ytDlp] YTDLP_COOKIES points to a missing file: ${resolved}`);
    }
  }

  // Automatic fallback to local cookies.txt in project root if not already passed
  if (!cookiesPassed) {
    const localCookies = path.join(PROJECT_ROOT, 'cookies.txt');
    if (fs.existsSync(localCookies)) {
      try {
        fs.accessSync(localCookies, fs.constants.R_OK);
        args.push('--cookies', localCookies);
        cookiesPassed = true;
      } catch {}
    }
  }

  if (!cookiesPassed) {
    const browser = (process.env.YTDLP_COOKIES_FROM_BROWSER || '').trim();
    if (browser) {
      args.push('--cookies-from-browser', browser);
    }
  }

  const playerClient = (process.env.YTDLP_PLAYER_CLIENT || '').trim();
  if (playerClient) {
    args.push('--extractor-args', `youtube:player_client=${playerClient}`);
  }

  _cachedAuthArgs = args;
  return args;
}

/**
 * True when yt-dlp output indicates a bot/login/authentication challenge on X, Instagram, or Facebook.
 */
function isBotCheckError(text) {
  return /sign in to confirm|confirm you.{0,3}re not a bot|not a bot|sign in to view|login required|log in to (facebook|instagram)|rate-?limit reached|requested content is not available|cookies are required/i.test(String(text || ''));
}

/**
 * True when the configured cookie source is unusable (no such browser profile,
 * unreadable cookie DB, unsupported browser).
 */
function isCookieConfigError(text) {
  return /could not find .*cookies database|unsupported browser|failed to decrypt cookies|operation not permitted.*cookies/i.test(String(text || ''));
}

/**
 * True when a failure needs the user to fix authentication settings.
 */
function hasAuthConfigError(text) {
  return isBotCheckError(text) || isCookieConfigError(text);
}

/**
 * Actionable message for the bot-check failure, including setup steps.
 */
function botCheckHint() {
  return 'The source could not be accessed. If an Instagram, X, or Facebook post requires sign-in, open it in your browser and set '
    + 'YTDLP_SOCIAL_COOKIES_FROM_BROWSER=chrome (or your browser) in .env, '
    + 'or export a cookie file and set YTDLP_COOKIES=/path/to/cookies.txt.';
}

/**
 * Actionable message when the configured browser cookie store cannot be read.
 */
function cookieConfigHint(browser) {
  const raw = String(browser || process.env.YTDLP_COOKIES_FROM_BROWSER || 'the configured browser');
  const name = raw.charAt(0).toUpperCase() + raw.slice(1);
  return `yt-dlp could not read ${name} cookies (no browser profile, or the profile is not readable). `
    + `Open the source post in ${name}, then quit the browser and retry. You can also export a cookie file and set YTDLP_COOKIES=/path/to/cookies.txt. `
    + 'To turn this off, remove YTDLP_COOKIES_FROM_BROWSER from .env.';
}

/**
 * Decorates an error message for a failed yt-dlp run with an actionable hint.
 */
function describeError(rawError) {
  const text = String(rawError || '');
  if (isBotCheckError(text)) {
    return `${botCheckHint()} (yt-dlp said: ${text.replace(/\s+/g, ' ').slice(0, 180)})`;
  }
  if (isCookieConfigError(text)) {
    const browserMatch = text.match(/could not find (\w+) cookies database/i);
    return cookieConfigHint(browserMatch ? browserMatch[1] : undefined);
  }
  return text;
}

function isDownloadUrl(url) {
  return isSupportedVideoUrl(url) || isSupportedYouTubeVideoUrl(url);
}

function singleVideoArgs(url) {
  return [
    ...authArgs(url),
    '--no-warnings',
    '--no-playlist',
    '--playlist-items', '1',
    '--no-live-from-start',
    '--match-filter', '!is_live & !was_live & live_status =? "not_live"',
  ];
}

async function fetchVideoMetadata(ytDlpPath, url, timeout = 35000) {
  if (!isDownloadUrl(url)) throw new Error('Unsupported video URL.');
  const target = normalizeSocialUrl(url);
  const args = [
    ...singleVideoArgs(target),
    '--skip-download',
    '--print', '%(.{id,title,uploader,channel,channel_url,uploader_url,description,webpage_url})j',
    '--', target,
  ];

  return new Promise((resolve, reject) => {
    execFile(ytDlpPath, args, { timeout }, (err, stdout, stderr) => {
      if (err) return reject(new Error(describeError(stderr.trim() || err.message)));
      try {
        const item = JSON.parse(stdout.trim());
        if (!item.id) throw new Error('Missing video ID');
        resolve({
          id: String(item.id),
          title: item.title || 'Untitled',
          uploader: item.uploader || item.channel || 'Creator',
          channelUrl: item.channel_url || item.uploader_url || '',
          description: (item.description || '').slice(0, 300),
          sourceUrl: isDownloadUrl(item.webpage_url) ? normalizeSocialUrl(item.webpage_url) : target,
        });
      } catch {
        reject(new Error('No downloadable video was found at this URL.'));
      }
    });
  });
}

async function downloadVideo(ytDlpPath, downloadsDir, url, onProgress, existingMetadata) {
  if (!isDownloadUrl(url)) throw new Error('Unsupported video URL.');
  const target = normalizeSocialUrl(url);
  if (!existingMetadata?.id) onProgress?.('Fetching video info...');
  const metadata = existingMetadata?.id ? existingMetadata : await fetchVideoMetadata(ytDlpPath, target, 60000);
  onProgress?.(`Found: "${metadata.title || 'Video'}"`);
  onProgress?.('Downloading video in high quality...');

  const prefix = `${randomUUID()}_`;
  const outputTemplate = path.join(downloadsDir, `${prefix}%(id)s.%(ext)s`);
  const pathMarker = 'downloaded-video:';
  const args = [
    ...singleVideoArgs(target),
    '--newline', '--progress', '--no-simulate',
    '--max-filesize', '250M',
    '-f', 'bv*+ba/b/bv',
    '--format-sort', 'res,fps:60,vcodec:h264,br,size',
    '--merge-output-format', 'mp4',
    '--print', `after_move:${pathMarker}%(filepath)j`,
    '-o', outputTemplate,
    '--', target,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(ytDlpPath, args);
    let downloadedPath;
    let stderr = '';
    let timedOut = false;
    let spawnError;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 90000);

    createInterface({ input: child.stdout }).on('line', (line) => {
      if (line.startsWith(pathMarker)) {
        try {
          downloadedPath = JSON.parse(line.slice(pathMarker.length));
        } catch {
          downloadedPath = null;
        }
      }
      const progress = line.match(/^\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (progress) onProgress?.(`Downloading: ${progress[1]}%`);
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    child.on('error', (err) => { spawnError = err; });

    child.on('close', (code) => {
      clearTimeout(timer);
      const ownedFile = typeof downloadedPath === 'string'
        && path.dirname(downloadedPath) === downloadsDir
        && path.basename(downloadedPath).startsWith(prefix)
        && fs.existsSync(downloadedPath);
      if (code === 0 && ownedFile && !timedOut) {
        return resolve({ filePath: downloadedPath, metadata });
      }
      try {
        for (const file of fs.readdirSync(downloadsDir)) {
          if (file.startsWith(prefix)) fs.rmSync(path.join(downloadsDir, file), { force: true });
        }
      } catch (err) {
        console.warn('[Downloader] Could not clean up download:', err.message);
      }
      if (timedOut) return reject(new Error('Video download timed out.'));
      const detail = stderr.trim() || spawnError?.message || 'No completed video file was produced.';
      return reject(new Error('Download failed: ' + describeError(detail)));
    });
  });
}

module.exports = {
  authArgs,
  resetAuthArgsCache,
  isBotCheckError,
  isCookieConfigError,
  hasAuthConfigError,
  botCheckHint,
  cookieConfigHint,
  describeError,
  fetchVideoMetadata,
  downloadVideo,
  isDownloadUrl,
  PROJECT_ROOT
};
