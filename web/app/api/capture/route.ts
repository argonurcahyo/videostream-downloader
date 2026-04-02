// ============================================================
// app/api/capture/route.ts
// POST /api/capture  — receive a detected stream from the extension
// ============================================================
import { NextRequest, NextResponse } from 'next/server';
import { addOrUpdateEntry }          from '@/lib/store';
import { log }                       from '@/lib/logger';
import type { VideoType }            from '@/lib/store';

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const VALID_TYPES = new Set<string>(['mp4', 'webm', 'm3u8', 'mpd', 'ts', 'video']);

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: CORS });
    }

    const {
      url,
      type,
      tabId,
      mimeType,
      domain,
      contentLength,
      timestamp,
      pageTitle,
      pageUrl,
      requestHeaders,
    } = body;

    // ── Validation ──────────────────────────────────────────
    if (!url || typeof url !== 'string') {
      return NextResponse.json({ error: 'Missing or invalid "url"' }, { status: 400, headers: CORS });
    }
    let parsedUrl: URL;
    try { parsedUrl = new URL(url); }
    catch {
      return NextResponse.json({ error: 'Malformed URL' }, { status: 400, headers: CORS });
    }

    // Reject self-referential / localhost URLs — prevents feedback loops.
    const lh = parsedUrl.hostname;
    if (lh === 'localhost' || lh === '127.0.0.1' || lh === '[::1]') {
      return NextResponse.json({ ok: true, rejected: 'localhost' }, { headers: CORS });
    }

    // Reject known static-asset CDN hostnames (thumbnails, images, fonts).
    // e.g. s1.dmcdn.net, s2.dmcdn.net serve Dailymotion thumbnail images, not video.
    const STATIC_HOSTNAME_RE = [
      /^s\d+\.dmcdn\.net$/i,
      /^static\./i,
      /^assets\./i,
      /^img\d*\./i,
      /^images?\d*\./i,
      /^thumbs?\./i,
    ];
    if (STATIC_HOSTNAME_RE.some(r => r.test(parsedUrl.hostname))) {
      return NextResponse.json({ ok: true, rejected: 'static-asset-cdn' }, { headers: CORS });
    }

    // Reject URLs whose path clearly ends with a non-video file extension.
    // This is the server-side backstop for cases where the extension is not
    // yet reloaded after a fix (e.g. geo.dailymotion.com/video/x8p3iyy.json).
    const urlPath = parsedUrl.pathname.toLowerCase();
    const NON_VIDEO_EXTS = [
      '.json', '.jsonp', '.js', '.mjs', '.cjs',
      '.css', '.html', '.htm', '.xml', '.xhtml',
      '.woff', '.woff2', '.ttf', '.otf', '.eot',
      '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico',
      '.webp', '.avif', '.bmp', '.tiff',
      '.pdf', '.zip', '.gz', '.br', '.map', '.txt',
    ];
    if (NON_VIDEO_EXTS.some(ext => urlPath.endsWith(ext))) {
      return NextResponse.json({ ok: true, rejected: 'non-video-ext' }, { headers: CORS });
    }

    const resolvedType: VideoType = VALID_TYPES.has(type) ? (type as VideoType) : 'video';

    // ── Store ────────────────────────────────────────────────
    const { entry, isNew } = addOrUpdateEntry({
      url,
      type:          resolvedType,
      mimeType:      typeof mimeType === 'string'      ? mimeType      : 'unknown',
      tabId:         typeof tabId    === 'number'      ? tabId         : -1,
      domain:        typeof domain   === 'string'      ? domain        : parsedUrl.hostname,
      contentLength: typeof contentLength === 'number' ? contentLength : null,
      timestamp:     typeof timestamp === 'string'     ? timestamp     : new Date().toISOString(),
      pageTitle:     typeof pageTitle  === 'string'     ? pageTitle     : undefined,
      pageUrl:       typeof pageUrl    === 'string'     ? pageUrl       : undefined,
      requestHeaders:
        requestHeaders && typeof requestHeaders === 'object'
          ? (requestHeaders as Record<string, string>)
          : undefined,
    });

    if (!isNew) {
      log('info', 'Duplicate URL — merged metadata', { url: url.slice(0, 90) });
      return NextResponse.json({ ok: true, duplicate: true, merged: true, id: entry.id }, { headers: CORS });
    }

    log('info', `Captured ${resolvedType}`, { url: url.slice(0, 90), tabId });
    return NextResponse.json({ ok: true, id: entry.id }, { status: 201, headers: CORS });

  } catch (err) {
    log('error', 'POST /api/capture threw', { error: String(err) });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: CORS });
  }
}
