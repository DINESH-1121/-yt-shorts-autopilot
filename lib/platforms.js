const PLATFORM_HOSTS = {
  x: /^(?:(?:www|mobile)\.)?(?:x|twitter|fxtwitter|vxtwitter|fixupx)\.com$/,
  instagram: /^(?:www\.)?(?:instagram\.com|instagr\.am)$/,
  facebook: /^(?:(?:www|m|web)\.)?facebook\.com$|^(?:www\.)?fb\.watch$/,
  youtube: /^(?:(?:www|m)\.)?youtube\.com$|^youtu\.be$/,
};
const X_STATUS = /^\/(?:[\w]{1,30}|i\/web)\/status\/(\d+)(?:\/video\/\d+)?\/?$/i;
const INSTAGRAM_POST = /^\/(?:[\w.]+\/)?(reels?|p|tv)\/([\w-]+)\/?$/i;
const INSTAGRAM_STORY = /^\/stories\/[\w.]+\/(\d+)\/?$/i;
const INSTAGRAM_SHARE = /^\/share\/(?:reel|p)\/([\w-]+)\/?$/i;
const FACEBOOK_VIDEO = /^\/(?:(?:[\w.-]+\/)?videos(?:\/[\w.-]+)?|reels?|watch)\/(\d+)\/?$/i;
const FACEBOOK_POST = /^\/[\w.-]+\/posts\/([\w-]+)\/?$/i;
const FACEBOOK_SHARE = /^\/share\/[rv]\/([\w-]+)\/?$/i;
const SHORT_LINK = /^\/([\w-]+)\/?$/;
const FACEBOOK_WATCH = /^\/(?:watch\/?|video\.php)$/i;
const YOUTUBE_VIDEO = /^\/(?:shorts|live)\/([\w-]{11})\/?$/i;

function parseUrl(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw.trim())) return null;
  try {
    const url = new URL(raw.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    return url;
  } catch {
    return null;
  }
}

function platformFor(url) {
  return url && Object.keys(PLATFORM_HOSTS).find((platform) => PLATFORM_HOSTS[platform].test(url.hostname)) || null;
}

function detectPlatform(raw) {
  return platformFor(parseUrl(raw));
}

function getSocialVideoId(raw) {
  const url = parseUrl(raw);
  const platform = platformFor(url);
  if (!platform || platform === 'youtube') return null;
  const { pathname, hostname, searchParams } = url;
  if (platform === 'x') return pathname.match(X_STATUS)?.[1] || null;
  if (platform === 'instagram') {
    return pathname.match(INSTAGRAM_POST)?.[2] || pathname.match(INSTAGRAM_STORY)?.[1]
      || pathname.match(INSTAGRAM_SHARE)?.[1] || null;
  }
  if (hostname.endsWith('fb.watch')) return pathname.match(SHORT_LINK)?.[1] || null;
  const watchId = searchParams.get('v');
  if (FACEBOOK_WATCH.test(pathname) && /^\d+$/.test(watchId || '')) return watchId;
  return pathname.match(FACEBOOK_VIDEO)?.[1] || pathname.match(FACEBOOK_SHARE)?.[1]
    || pathname.match(FACEBOOK_POST)?.[1] || null;
}

function isSupportedVideoUrl(raw) {
  return Boolean(getSocialVideoId(raw));
}

function isSupportedYouTubeVideoUrl(raw) {
  return Boolean(getYouTubeVideoId(raw));
}

function getYouTubeVideoId(raw) {
  const url = parseUrl(raw);
  if (platformFor(url) !== 'youtube') return null;
  const id = url.hostname === 'youtu.be'
    ? url.pathname.match(SHORT_LINK)?.[1]
    : url.pathname.match(YOUTUBE_VIDEO)?.[1] || (url.pathname === '/watch' ? url.searchParams.get('v') : null);
  return /^[\w-]{11}$/.test(id || '') ? id : null;
}

function isSupportedSourceUrl(raw) {
  if (isSupportedVideoUrl(raw) || isSupportedYouTubeVideoUrl(raw)) return true;
  const url = parseUrl(raw);
  switch (platformFor(url)) {
    case 'x':
      return /^\/[\w]{1,30}(?:\/media)?\/?$/i.test(url.pathname);
    case 'instagram':
      return /^\/(?:explore\/tags\/[\w.-]+|[\w.]+(?:\/(?:reels|videos))?)\/?$/i.test(url.pathname);
    case 'facebook':
      return !url.hostname.endsWith('fb.watch') && /^\/[\w.-]+\/(?:reels|videos)\/?$/i.test(url.pathname);
    case 'youtube':
      return url.hostname !== 'youtu.be' && (/^\/(?:@[^/]+|(?:channel|c|user)\/[^/]+)(?:\/[\w-]+)?\/?$/i.test(url.pathname)
        || (url.pathname === '/playlist' && Boolean(url.searchParams.get('list'))));
    default:
      return false;
  }
}

function normalizeSocialUrl(raw) {
  const url = parseUrl(raw);
  const platform = platformFor(url);
  if (!platform || platform === 'youtube') return String(raw || '').trim();
  url.protocol = 'https:';
  url.hash = '';
  if (platform === 'x') {
    url.hostname = 'x.com';
    url.pathname = url.pathname.replace(/^\/(?:i\/web|_)\/status\//i, '/i/status/');
  } else if (platform === 'instagram') {
    url.hostname = 'www.instagram.com';
    const post = url.pathname.match(INSTAGRAM_POST);
    if (post) url.pathname = `/${post[1].toLowerCase().replace(/^reels$/, 'reel')}/${post[2]}${url.pathname.endsWith('/') ? '/' : ''}`;
  } else if (!url.hostname.endsWith('fb.watch')) {
    url.hostname = 'www.facebook.com';
    const watchId = url.pathname.match(/^\/watch\/(\d+)\/?$/i)?.[1] || url.searchParams.get('v');
    if (/^\/(?:watch(?:\/.*)?|video\.php)$/i.test(url.pathname) && /^\d+$/.test(watchId || '')) {
      url.pathname = '/watch/';
      url.search = `?v=${watchId}`;
      return url.href;
    }
    url.pathname = url.pathname.replace(/^\/reels\/(\d+)\/?$/i, '/reel/$1');
    url.pathname = url.pathname.replace(/^(\/(?:[\w.-]+\/)?videos)\/[\w.-]+\/(\d+)\/?$/i, '$1/$2/');
  }
  for (const param of ['s', 't', 'igsh', 'igshid', 'mibextid', 'ref', 'utm_source', 'utm_medium', 'utm_campaign']) {
    url.searchParams.delete(param);
  }
  return url.href;
}

module.exports = {
  detectPlatform,
  getSocialVideoId,
  getYouTubeVideoId,
  isSupportedVideoUrl,
  isSupportedYouTubeVideoUrl,
  isSupportedSourceUrl,
  normalizeSocialUrl,
};
