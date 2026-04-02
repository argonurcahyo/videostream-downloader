// ============================================================
// app/api/download/route.ts
// POST /api/download  — download a captured video stream
//
// • mp4 / webm / direct URL  → proxy-stream back to browser
// • m3u8 (HLS)               → parse playlist, fetch all .ts
//   segments, concatenate, return merged .ts file
//   (no ffmpeg required)
// ============================================================

// Must run on Node.js runtime — uses Buffer, streaming fetch body
export const runtime = 'nodejs';

import { NextRequest, NextResponse } from 'next/server';
import { log }                       from '@/lib/logger';

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// ─── Types ────────────────────────────────────────────────────────────────────
interface M3U8Segment { uri: string; duration: number; }
interface ParsedPlaylist {
  isMaster: boolean;
  variants?: Array<{ bandwidth: number; uri: string }>;
  segments?: M3U8Segment[];
  baseUrl:   string;
}

// ─── M3U8 parser (no external library needed) ─────────────────────────────────
function parseM3U8(content: string, baseUrl: string): ParsedPlaylist {
  const lines = content.split('\n').map(l => l.trim()).filter(Boolean);
  const isMaster = lines.some(l => l.includes('#EXT-X-STREAM-INF'));

  if (isMaster) {
    const variants: Array<{ bandwidth: number; uri: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
        const bw  = parseInt(lines[i].match(/BANDWIDTH=(\d+)/)?.[1] ?? '0', 10);
        const uri = lines[i + 1];
        if (uri && !uri.startsWith('#')) {
          variants.push({ bandwidth: bw, uri: resolveUri(uri, baseUrl) });
          i++;
        }
      }
    }
    return { isMaster: true, variants, baseUrl };
  }

  // Media playlist
  const segments: M3U8Segment[] = [];
  let pendingDuration = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(lines[i].slice(8).split(',')[0]) || 0;
      const uri = lines[i + 1];
      if (uri && !uri.startsWith('#')) {
        segments.push({ uri: resolveUri(uri, baseUrl), duration: pendingDuration });
        i++;
      }
    }
  }
  return { isMaster: false, segments, baseUrl };
}

function resolveUri(uri: string, base: string): string {
  if (/^https?:\/\//.test(uri)) return uri;
  try { return new URL(uri, base).href; }
  catch { return uri; }
}

// ─── Fetch with abort timeout ─────────────────────────────────────────────────
// Includes browser-like headers so CDN/streaming servers don't reject us with 403.
const FETCH_HEADERS = {
  'User-Agent':      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept':          '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'identity', // avoid compressed responses we'd need to decompress
};

function buildFetchContext(targetUrl: string, rawReferer?: string | null): Record<string, string> {
  const fallbackOrigin = (() => {
    try { return new URL(targetUrl).origin; }
    catch { return ''; }
  })();

  if (!rawReferer) {
    return fallbackOrigin ? { Referer: fallbackOrigin, Origin: fallbackOrigin } : {};
  }

  try {
    const referer = new URL(rawReferer).href;
    const origin  = new URL(rawReferer).origin;
    return { Referer: referer, Origin: origin };
  } catch {
    return fallbackOrigin ? { Referer: fallbackOrigin, Origin: fallbackOrigin } : {};
  }
}

function sanitizeForwardHeaders(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  const src = input as Record<string, unknown>;
  const allow = new Set([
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
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    const key = k.toLowerCase();
    if (!allow.has(key)) continue;
    if (typeof v !== 'string' || !v) continue;
    if (key === 'cookie' && v.length > 8192) continue;
    out[key === 'user-agent' ? 'User-Agent'
      : key === 'accept' ? 'Accept'
      : key === 'accept-language' ? 'Accept-Language'
      : key === 'referer' ? 'Referer'
      : key === 'origin' ? 'Origin'
      : key === 'sec-fetch-site' ? 'Sec-Fetch-Site'
      : key === 'sec-fetch-mode' ? 'Sec-Fetch-Mode'
      : key === 'sec-fetch-dest' ? 'Sec-Fetch-Dest'
      : 'Cookie'] = v;
  }
  return out;
}

async function timedFetch(url: string, ms = 30_000, extraHeaders?: Record<string, string>): Promise<Response> {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, {
      signal:  controller.signal,
      headers: { ...FETCH_HEADERS, ...extraHeaders },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} — ${url.slice(0, 80)}`);
    return res;
  } finally {
    clearTimeout(tid);
  }
}

// ─── HLS downloader ───────────────────────────────────────────────────────────
const SEGMENT_BATCH = 8; // concurrent segment fetches

async function downloadHLS(playlistUrl: string, contextHeaders: Record<string, string>): Promise<{ buffer: Buffer; filename: string }> {
  log('info', 'HLS download started', { url: playlistUrl.slice(0, 90) });

  // Fetch playlist
  let playlist = parseM3U8(await (await timedFetch(playlistUrl, 30_000, contextHeaders)).text(), playlistUrl);

  // Resolve master → highest-bandwidth variant
  if (playlist.isMaster && playlist.variants?.length) {
    const best = [...playlist.variants].sort((a, b) => b.bandwidth - a.bandwidth)[0];
    log('info', `Master: selected ${best.bandwidth} bps variant`);
    playlist = parseM3U8(await (await timedFetch(best.uri, 30_000, contextHeaders)).text(), best.uri);
  }

  const segments = playlist.segments ?? [];
  if (!segments.length) throw new Error('Playlist contains no segments');

  log('info', `Fetching ${segments.length} segments…`);

  // Download in batches
  const buffers: ArrayBuffer[] = [];
  for (let i = 0; i < segments.length; i += SEGMENT_BATCH) {
    const batch = segments.slice(i, i + SEGMENT_BATCH);
    const results = await Promise.all(
      batch.map(s => timedFetch(s.uri, 20_000, contextHeaders).then(r => r.arrayBuffer()))
    );
    buffers.push(...results);
    log('debug', `Segments ${i + 1}–${Math.min(i + SEGMENT_BATCH, segments.length)}/${segments.length}`);
  }

  // Concatenate all .ts chunks into one buffer
  const totalBytes = buffers.reduce((s, b) => s + b.byteLength, 0);
  const merged     = new Uint8Array(totalBytes);
  let   offset     = 0;
  for (const buf of buffers) { merged.set(new Uint8Array(buf), offset); offset += buf.byteLength; }

  const hostname = new URL(playlistUrl).hostname.replace(/\./g, '_');
  const filename = `hls_${hostname}_${Date.now()}.ts`;

  log('info', `HLS merge done: ${(totalBytes / 1024 / 1024).toFixed(2)} MB → ${filename}`);
  return { buffer: Buffer.from(merged), filename };
}

// ─── Direct / proxy download ──────────────────────────────────────────────────
async function proxyDownload(url: string, contextHeaders: Record<string, string>): Promise<NextResponse> {
  const upstream = await timedFetch(url, 60_000, contextHeaders);

  const contentType = upstream.headers.get('content-type') ?? 'video/mp4';
  const rawName     = new URL(url).pathname.split('/').pop() ?? `video_${Date.now()}.mp4`;
  const filename    = decodeURIComponent(rawName.split('?')[0]) || `video_${Date.now()}.mp4`;

  // Do NOT set Transfer-Encoding manually — Next.js handles it.
  // Setting it causes HTTP/2 conflicts and response corruption.
  return new NextResponse(upstream.body, {
    status:  200,
    headers: {
      ...CORS,
      'Content-Type':        contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}

// ─── Route handlers ───────────────────────────────────────────────────────────
export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body?.url || typeof body.url !== 'string') {
      return NextResponse.json({ error: 'Missing "url"' }, { status: 400, headers: CORS });
    }

    const { url } = body;
    try { new URL(url); }
    catch { return NextResponse.json({ error: 'Invalid URL' }, { status: 400, headers: CORS }); }

    const contextHeaders = {
      ...buildFetchContext(url, body.referer || body.pageUrl),
      ...sanitizeForwardHeaders(body.requestHeaders),
    };

    // Detect type: explicit override > URL sniff
    const type: string = body.type || (url.toLowerCase().includes('.m3u8') ? 'm3u8' : 'mp4');

    log('info', `Download requested: ${type}`, { url: url.slice(0, 90) });

    if (type === 'm3u8') {
      // Parse playlist first so we know the segment list before streaming begins
      let playlist = parseM3U8(await (await timedFetch(url, 30_000, contextHeaders)).text(), url);
      if (playlist.isMaster && playlist.variants?.length) {
        const best = [...playlist.variants].sort((a, b) => b.bandwidth - a.bandwidth)[0];
        log('info', `Master: selected ${best.bandwidth} bps variant`);
        playlist = parseM3U8(await (await timedFetch(best.uri, 30_000, contextHeaders)).text(), best.uri);
      }
      const segs = playlist.segments ?? [];
      if (!segs.length) throw new Error('Playlist contains no segments');

      const hostname     = new URL(url).hostname.replace(/\./g, '_');
      const filename     = `hls_${hostname}_${Date.now()}.ts`;
      const totalBatches = Math.ceil(segs.length / SEGMENT_BATCH);
      log('info', `Streaming ${segs.length} segs / ${totalBatches} batches → ${filename}`);

      // Stream segments batch-by-batch so the client gets progress updates
      // while segments are downloading, not just at the very end.
      let batchIdx = 0;
      const stream = new ReadableStream({
        async pull(controller) {
          if (batchIdx >= segs.length) { controller.close(); return; }
          const batch  = segs.slice(batchIdx, batchIdx + SEGMENT_BATCH);
          batchIdx    += batch.length;
          try {
            const bufs = await Promise.all(
              batch.map(s =>
                timedFetch(s.uri, 20_000, contextHeaders)
                  .then(r => r.arrayBuffer())
                  // Skip individual bad segments rather than crashing the stream
                  .catch(e => { log('warn', `Skipping segment: ${e.message}`); return new ArrayBuffer(0); })
              )
            );
            // Merge batch into one enqueue so each client read() == one batch
            const batchBytes = bufs.reduce((acc, b) => acc + b.byteLength, 0);
            const chunk      = new Uint8Array(batchBytes);
            let   off        = 0;
            for (const b of bufs) { chunk.set(new Uint8Array(b), off); off += b.byteLength; }
            controller.enqueue(chunk);
            log('debug', `Streamed segs ${batchIdx - batch.length + 1}–${batchIdx}/${segs.length}`);
          } catch (err) {
            controller.error(err);
          }
        },
      });

      return new NextResponse(stream, {
        status:  200,
        headers: {
          ...CORS,
          'Content-Type':        'video/MP2T',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'X-Total-Batches':     String(totalBatches),
          'Cache-Control':       'no-store',
        },
      });
    }

    // mp4, webm, mpd, or anything else → proxy-stream
    return proxyDownload(url, contextHeaders);

  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log('error', 'POST /api/download threw', { error: detail });
    return NextResponse.json(
      { error: 'Download failed', detail },
      { status: 500, headers: CORS }
    );
  }
}
