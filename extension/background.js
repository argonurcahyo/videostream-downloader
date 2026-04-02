// ============================================================
// Background Service Worker — Video Stream Detector
// Manifest V3  |  v2 — onResponseStarted + onBeforeRequest
//
// KEY CHANGE vs v1:
//   onCompleted  → fires AFTER full download  (too late for streams)
//   onResponseStarted → fires on HEADER RECEIPT (same timing as IDM)
//   onBeforeRequest   → fires BEFORE request sent (catches manifests early)
// ============================================================
'use strict';

// ─── Configuration ───────────────────────────────────────────────────────────
const BACKEND_URL = 'http://localhost:3000/api/capture';

const VIDEO_MIME_PATTERNS = [
  'video/',
  'application/x-mpegurl',
  'application/vnd.apple.mpegurl',
  'application/dash+xml',
  'application/f4m+xml',
  'application/x-f4m',
  'audio/mpegurl',            // some HLS served as audio/*
  // 'application/octet-stream' intentionally excluded — too broad, handled via URL match
];

const VIDEO_EXTENSIONS = [
  '.mp4', '.webm', '.m3u8', '.mpd', '.ts', '.m4v',
  '.m4s', '.f4v', '.flv', '.mov', '.mkv', '.avi',
];

// URL patterns — covers obfuscated/dynamic streaming URLs (Dailymotion, etc.)
const VIDEO_URL_PATTERNS = [
  /\.m3u8(\?|$)/i,
  /\.mpd(\?|$)/i,
  /\.mp4(\?|$)/i,
  /\.webm(\?|$)/i,
  /\/manifest(\?|$)/i,
  /\/playlist(\?|$)/i,
  /\/master(\?|$)/i,
  /\/index\.m3u8/i,
  /fragment\.mp4/i,
  /\/sec\(.*\)\/video\//i,
  // Dailymotion VIDEO delivery CDN only — excludes static image CDNs (s1/s2.dmcdn.net)
  /(?:vod[a-z0-9]*(?:\.cf)?|geo[a-z0-9]*|proxy)\.dmcdn\.net/i,
  // dailymotion.com — only match known video/stream paths, NOT the JSON API
  /dailymotion\.com\/cdn\//i,
  /dailymotion\.com\/video\/.*\.(m3u8|mpd|mp4|webm)/i,
  /dmxleo\.dailymotion\.com/i,
  // Generic CDN streaming patterns
  /\/hls\//i,
  /\/dash\//i,
  /\/stream\//i,
  /\/chunklist/i,
  /bitrate=[0-9]+/i,
  /quality=[0-9]+/i,
];

// Strong URL patterns — intercept at request time (before headers arrive)
const EARLY_CAPTURE_PATTERNS = [
  /\.m3u8(\?|$)/i,
  /\.mpd(\?|$)/i,
  /\/manifest(\?|$)/i,
  // Dailymotion VIDEO delivery CDN only — excludes static asset CDNs (s1/s2.dmcdn.net)
  /(?:vod[a-z0-9]*(?:\.cf)?|geo[a-z0-9]*|proxy)\.dmcdn\.net/i,
];

// Ad-network patterns — skip these entirely
const AD_PATTERNS = [
  'doubleclick.net', 'googlesyndication.com', 'googletagmanager.com',
  'googletagservices.com', 'imasdk.googleapis.com', 'adserver', 'ad-cdn',
  'advertising', 'adsystem', '/pagead/', 'adnxs.com', 'rubiconproject.com',
  'openx.net', 'pubmatic.com', 'moatads.com', 'scorecardresearch.com',
  'quantserve.com', 'criteo.com', 'amazon-adsystem.com',
  'ads.youtube.com', 'tracker', 'analytics', 'telemetry',
];

// Static-asset CDN hostnames — thumbnails, images, fonts. Blocked even if the
// URL accidentally pattern-matches a video pattern (e.g. s2.dmcdn.net).
const STATIC_ASSET_HOSTNAMES = [
  /^s\d+\.dmcdn\.net$/i,     // Dailymotion thumbnail CDN: s1.*, s2.*, s3.*
  /^static\./i,
  /^assets\./i,
  /^img\d*\./i,
  /^images?\d*\./i,
  /^thumbs?\./i,
  /^thumbnails?\./i,
];

// Request types to skip regardless of MIME/URL
const IGNORED_REQUEST_TYPES = new Set([
  'image', 'stylesheet', 'script', 'font', 'ping',
]);

// MIME types that are definitively NOT video — reject even if URL looks like video
const NON_VIDEO_MIME_BLOCKLIST = [
  'application/json',
  'application/javascript',
  'application/x-javascript',
  'application/xml',
  'application/xhtml',
  'application/wasm',
  'application/zip',
  'application/pdf',
  'application/font',
  'text/',
  'font/',
  'image/',
];

// File extensions that are definitively NOT video (checked on path, before query string)
const NON_VIDEO_EXT_BLOCKLIST = [
  '.json', '.jsonp', '.js', '.mjs', '.cjs',
  '.css',
  '.html', '.htm', '.xhtml', '.xml',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico',
  '.webp', '.avif', '.bmp', '.tiff',
  '.pdf', '.zip', '.gz', '.br', '.zst',
  '.map', '.txt', '.md',
];

// ─── HLS/DASH segment patterns ────────────────────────────────────────────────
// These are INDIVIDUAL chunk/fragment files, not the playlist/manifest.
// Capturing them would flood the dashboard with thousands of 2-second clips.
// The M3U8 manifest itself does NOT match any of these patterns.
const HLS_SEGMENT_PATTERNS = [
  /\/frag\(\d+\)\//i,         // Dailymotion: /frag(36)/video/…
  /\/seg[-_]?\d+[-./?]/i,      // Apple HLS:   /seg-001.ts
  /\/segment[-_]?\d+/i,        // Generic:     /segment001.ts
  /\/chunk[-_]?\d+/i,          // Twitch/CDN:  /chunk-000.ts
  /\/\d{4,}\.ts(\?|$)/i,      // Sequential:  /000001.ts, /00036.ts
  /\/sq\/\d+/i,               // YouTube MSE: /sq/36
  /[?&]segment=\d+/i,          // Query-param segments
  /\/init-\d+\.mp4/i,         // DASH init segments
  /\/media-\d+\.m4s/i,        // DASH media segments
];

function isHlsSegment(url) {
  return HLS_SEGMENT_PATTERNS.some(p => p.test(url));
}

// ─── Ring-buffer logger ───────────────────────────────────────────────────────
const LOG_BUFFER   = [];
const MAX_LOG_SIZE = 500;

function log(level, message, data) {
  const entry = { level, message, data, timestamp: new Date().toISOString() };
  LOG_BUFFER.push(entry);
  if (LOG_BUFFER.length > MAX_LOG_SIZE) LOG_BUFFER.shift();
  const prefix = `[DDM][${level.toUpperCase()}]`;
  if      (level === 'error') console.error(prefix, message, data ?? '');
  else if (level === 'warn')  console.warn (prefix, message, data ?? '');
  else                        console.log  (prefix, message, data ?? '');
}

// ─── Per-tab stream store  tabId → Map<url, metadata> ────────────────────────
/** @type {Map<number, Map<string, Object>>} */
const tabStreams = new Map();

function storeStream(tabId, metadata) {
  if (!tabStreams.has(tabId)) tabStreams.set(tabId, new Map());
  const streams = tabStreams.get(tabId);
  const existing = streams.get(metadata.url);

  if (!existing) {
    streams.set(metadata.url, metadata);
    return { action: 'new', entry: metadata };
  }

  const merged = mergeMetadata(existing, metadata);
  const changed = JSON.stringify(merged) !== JSON.stringify(existing);
  if (changed) {
    streams.set(metadata.url, merged);
    return { action: 'updated', entry: merged };
  }

  return { action: 'duplicate', entry: existing };
}

// ─── Pending delivery queue (streams captured before CS was ready) ───────────
/** @type {Map<number, Object[]>} */
const pendingQueue = new Map();

// Request header hints captured from the browser request path.
// Needed for anti-hotlink/CDN sources that require cookie+referer/origin.
/** @type {Map<string, Object>} */
const requestHeaderHints = new Map();
/** @type {Map<string, Object>} */
const requestHeaderHintsByReqId = new Map();

function mergeMetadata(existing, incoming) {
  const keepExisting = (v) => v !== undefined && v !== null && v !== '';
  const pick = (a, b) => (keepExisting(a) ? a : b);

  return {
    ...existing,
    ...incoming,
    type:          pick(incoming.type, existing.type),
    mimeType:      pick(incoming.mimeType, existing.mimeType),
    domain:        pick(incoming.domain, existing.domain),
    contentLength: keepExisting(incoming.contentLength) ? incoming.contentLength : existing.contentLength,
    pageTitle:     pick(incoming.pageTitle, existing.pageTitle),
    pageUrl:       pick(incoming.pageUrl, existing.pageUrl),
    requestHeaders: {
      ...(existing.requestHeaders || {}),
      ...(incoming.requestHeaders || {}),
    },
  };
}

function updateTabBadge(tabId) {
  const count = tabStreams.has(tabId) ? tabStreams.get(tabId).size : 0;
  chrome.action.setBadgeBackgroundColor({ color: '#89b4fa', tabId }).catch(() => {});
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : '', tabId }).catch(() => {});
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabStreams.delete(tabId);
  pendingQueue.delete(tabId);
  log('info', `Tab ${tabId} closed — streams cleared`);
});

// Clear streams when the tab navigates to a new URL (hard navigation)
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && changeInfo.url !== undefined) {
    tabStreams.delete(tabId);
    pendingQueue.delete(tabId);
    updateTabBadge(tabId);
    log('info', `Tab ${tabId} navigated — streams cleared`);
  }
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function isAdUrl(url) {
  try {
    const { hostname, pathname } = new URL(url);
    const combined = (hostname + pathname).toLowerCase();
    return AD_PATTERNS.some(p => combined.includes(p));
  } catch {
    return false;
  }
}

/** Skip requests originating from / going to the local dashboard itself. */
function isLocalhost(url) {
  try {
    const { hostname } = new URL(url);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  } catch { return false; }
}

/** True when the hostname is a known static-asset / image CDN. */
function isStaticAsset(url) {
  try {
    const { hostname } = new URL(url);
    return STATIC_ASSET_HOSTNAMES.some(p => p.test(hostname));
  } catch { return false; }
}

/** True when the confirmed MIME type is clearly a non-video asset. */
function isNonVideoMime(mimeType) {
  if (!mimeType) return false;
  return NON_VIDEO_MIME_BLOCKLIST.some(prefix => mimeType.startsWith(prefix));
}

/** True when the URL path extension (before query string) is a known non-video type. */
function isNonVideoExt(url) {
  try {
    const path = new URL(url).pathname.toLowerCase();
    return NON_VIDEO_EXT_BLOCKLIST.some(ext => path.endsWith(ext));
  } catch { return false; }
}

function getHeader(headers, name) {
  return headers?.find(h => h.name.toLowerCase() === name)?.value ?? null;
}

function parseMime(raw) {
  return (raw || '').toLowerCase().split(';')[0].trim();
}

function isVideoMime(mimeType) {
  if (!mimeType) return false;
  return VIDEO_MIME_PATTERNS.some(p => mimeType.includes(p));
}

function isVideoUrl(url) {
  const u = url.toLowerCase();
  return (
    VIDEO_EXTENSIONS.some(e => u.includes(e)) ||
    VIDEO_URL_PATTERNS.some(p => p.test(url))
  );
}

function detectType(url, mimeType) {
  const u = url.toLowerCase();
  if (mimeType.includes('mpegurl') || /\.m3u8/i.test(u))         return 'm3u8';
  if (mimeType.includes('dash+xml') || /\.mpd/i.test(u))         return 'mpd';
  if (mimeType.startsWith('video/mp4') || /fragment\.mp4|\.mp4/i.test(u)) return 'mp4';
  if (mimeType.startsWith('video/webm') || /\.webm/i.test(u))    return 'webm';
  if (mimeType.includes('mp2t') || /\.ts(\?|\/|$)/i.test(u))     return 'ts';
  if (mimeType.startsWith('video/'))                              return 'video';
  if (/manifest|mpd/i.test(u))                                   return 'mpd';
  if (/m3u8|hls|playlist|chunklist/i.test(u))                    return 'm3u8';
  return 'mp4'; // best-guess for CDN video URL matches
}

function getDomain(url) {
  try { return new URL(url).hostname; }
  catch { return 'unknown'; }
}

function pickForwardHeaders(requestHeaders) {
  if (!Array.isArray(requestHeaders)) return null;
  const allowed = new Set([
    'cookie',
    'referer',
    'origin',
    'user-agent',
    'accept',
    'accept-language',
    'sec-fetch-site',
    'sec-fetch-mode',
    'sec-fetch-dest',
  ]);

  const out = {};
  for (const h of requestHeaders) {
    const key = (h?.name || '').toLowerCase();
    if (!allowed.has(key)) continue;
    if (typeof h?.value !== 'string' || !h.value) continue;
    out[key] = h.value;
  }
  return Object.keys(out).length ? out : null;
}

function buildMetadata(url, mimeType, tabId, contentLength, source, requestId) {
  const headerHints = requestHeaderHints.get(url) ?? (requestId ? requestHeaderHintsByReqId.get(requestId) : null) ?? null;
  return {
    url,
    type:          detectType(url, mimeType),
    mimeType:      mimeType || 'unknown',
    tabId,
    domain:        getDomain(url),
    contentLength: contentLength ?? null,
    timestamp:     new Date().toISOString(),
    source,
    requestHeaders: headerHints,
  };
}

// ─── Dispatch: store → notify content script → POST to backend ────────────────
async function dispatch(metadata) {
  const result = storeStream(metadata.tabId, metadata);
  if (result.action === 'duplicate') return;

  const payload = result.entry;
  updateTabBadge(metadata.tabId);

  // Enrich with the source page title so the dashboard can show it
  try {
    const tab = await chrome.tabs.get(metadata.tabId);
    if (tab?.title && !payload.pageTitle) payload.pageTitle = tab.title;
    if (tab?.url && !payload.pageUrl) payload.pageUrl = tab.url;
  } catch { /* tab may have been closed */ }

  log('info', `[CAPTURED] ${payload.type.toUpperCase()} (${payload.source}${result.action === 'updated' ? ' +merged' : ''}) | ${payload.domain}`, {
    url: payload.url.slice(0, 100),
  });

  chrome.tabs.sendMessage(metadata.tabId, {
    type:    'STREAM_DETECTED',
    payload,
  }).catch(() => {
    // Content script not yet ready — queue for delivery on CONTENT_READY
    if (!pendingQueue.has(metadata.tabId)) pendingQueue.set(metadata.tabId, []);
    pendingQueue.get(metadata.tabId).push(payload);
  });

  sendToBackend(payload);
}

// ─── onResponseStarted ────────────────────────────────────────────────────────
// Fires as soon as response HEADERS arrive — no need to wait for body.
// This is the primary capture hook (same timing as IDM).
chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    const { url, tabId, type: reqType, responseHeaders, statusCode, requestId } = details;

    if (tabId < 0)                            return;
    if (statusCode < 200 || statusCode >= 400) return;
    if (IGNORED_REQUEST_TYPES.has(reqType))    return;
    if (isLocalhost(url))                      return;
    if (isStaticAsset(url))                    return; // skip thumbnail/image CDNs
    if (isAdUrl(url))                          return;
    if (isHlsSegment(url))                     return; // skip individual chunk files
    if (isNonVideoExt(url))                    return; // skip .json/.woff/fonts/images…

    const mimeType      = parseMime(getHeader(responseHeaders, 'content-type'));
    const rawLength     = getHeader(responseHeaders, 'content-length');
    const contentLength = rawLength ? parseInt(rawLength, 10) : null;

    // If the server confirms a non-video MIME, reject regardless of URL match
    if (isNonVideoMime(mimeType)) return;

    const videoByMime   = isVideoMime(mimeType);
    const videoByUrl    = isVideoUrl(url);
    // Allow octet-stream only when the URL also pattern-matches a video
    const octetStream   = mimeType === 'application/octet-stream' && videoByUrl;

    if (!videoByMime && !videoByUrl && !octetStream) return;

    // Skip only when Content-Length is known and < 1 MB
    // null = streaming / chunked = always allow
    if (contentLength !== null && contentLength < 1_000_000) {
      log('debug', `Skipped (${contentLength} B): ${url.slice(0, 80)}`);
      return;
    }

    dispatch(buildMetadata(url, mimeType, tabId, contentLength, 'onResponseStarted', requestId));
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders', 'extraHeaders'] // extraHeaders needed for some CDN servers
);

// ─── onBeforeRequest ──────────────────────────────────────────────────────────
// Fires BEFORE the request is sent — catches manifest/playlist URLs
// at the earliest possible moment, even before the server responds.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    const { url, tabId, requestId } = details;

    if (tabId < 0)          return;
    if (isLocalhost(url))   return;
    if (isStaticAsset(url)) return; // skip thumbnail/image CDNs
    if (isAdUrl(url))       return;
    if (isHlsSegment(url))  return; // skip individual chunk files
    if (isNonVideoExt(url)) return; // skip .json/.woff/etc.

    // Only act on strong URL-pattern matches (no headers available yet)
    if (!EARLY_CAPTURE_PATTERNS.some(p => p.test(url))) return;

    dispatch(buildMetadata(url, '', tabId, null, 'onBeforeRequest', requestId));
  },
  { urls: ['<all_urls>'] },
  ['requestBody']
);

// Capture original browser request headers for stream URLs.
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const { url, tabId, type: reqType, requestHeaders, requestId } = details;
    if (tabId < 0) return;
    if (IGNORED_REQUEST_TYPES.has(reqType)) return;
    if (isLocalhost(url) || isStaticAsset(url) || isAdUrl(url)) return;
    if (isHlsSegment(url) || isNonVideoExt(url)) return;
    if (reqType !== 'media' && !isVideoUrl(url) && !EARLY_CAPTURE_PATTERNS.some(p => p.test(url))) return;

    const hints = pickForwardHeaders(requestHeaders);
    if (hints) {
      requestHeaderHints.set(url, hints);
      if (requestId) requestHeaderHintsByReqId.set(requestId, hints);
    }
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders']
);

// ─── Send to local Next.js backend ────────────────────────────────────────────
async function sendToBackend(metadata) {
  try {
    const res = await fetch(BACKEND_URL, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(metadata),
    });
    if (!res.ok) log('warn', `Backend ${res.status}`, { url: metadata.url.slice(0, 60) });
  } catch (err) {
    log('warn', 'Backend unavailable', { error: err.message });
  }
}

// ─── Runtime messages (popup + content script) ────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab?.id ?? message.tabId ?? -1;

  switch (message.type) {

    case 'GET_STREAMS_FOR_TAB': {
      const id      = message.tabId ?? tabId;
      const streams = tabStreams.has(id)
        ? Array.from(tabStreams.get(id).values())
        : [];
      sendResponse({ streams });
      break;
    }

    case 'GET_ALL_STREAMS': {
      const all = [];
      tabStreams.forEach(m => m.forEach(e => all.push(e)));
      sendResponse({ streams: all });
      break;
    }

    case 'CLEAR_TAB_STREAMS': {
      const id = message.tabId ?? tabId;
      tabStreams.delete(id);
      pendingQueue.delete(id);
      updateTabBadge(id);
      sendResponse({ ok: true });
      break;
    }

    case 'GET_LOGS': {
      sendResponse({ logs: LOG_BUFFER });
      break;
    }

    case 'CONTENT_READY': {
      // Content script is live — return all known streams for this tab
      // and flush any messages we failed to deliver earlier
      const id = tabId;
      const streams = tabStreams.has(id)
        ? Array.from(tabStreams.get(id).values())
        : [];
      const queue = pendingQueue.get(id) ?? [];
      pendingQueue.delete(id);
      for (const m of queue) {
        chrome.tabs.sendMessage(id, { type: 'STREAM_DETECTED', payload: m }).catch(() => {});
      }
      sendResponse({ streams });
      break;
    }

    case 'SEND_TO_BACKEND': {
      sendToBackend(message.payload).then(() => sendResponse({ ok: true }));
      return true; // keep channel open for async response
    }

    default:
      sendResponse({ error: `Unknown message type: ${message.type}` });
  }

  return true;
});

log('info', 'Background service worker (v2 — onResponseStarted) initialised');
