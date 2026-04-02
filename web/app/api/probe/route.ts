// ============================================================
// app/api/probe/route.ts
// GET /api/probe?url=<encoded_stream_url>
//
// Server-side manifest prober — fetches M3U8/MPD and returns
// total duration + segment count. Runs server-side to avoid
// browser CORS restrictions on CDN URLs.
// ============================================================
export const runtime = 'nodejs';

import { NextRequest, NextResponse } from 'next/server';

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

async function timedFetch(url: string, ms = 10_000, referer?: string): Promise<Response> {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, {
      headers: {
        'User-Agent':      UA,
        'Accept':          '*/*',
        'Accept-Encoding': 'identity',
        ...(referer ? { Referer: referer } : {}),
      },
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Parse ISO 8601 duration: PT1H2M3.5S */
function parseIsoDuration(s: string): number {
  const m = s.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/i);
  if (!m) return 0;
  return (parseFloat(m[1] ?? '0') * 3600)
       + (parseFloat(m[2] ?? '0') * 60)
       +  parseFloat(m[3] ?? '0');
}

// ─── Types ────────────────────────────────────────────────────────────────────
export interface Variant {
  url:        string;
  resolution: string | null;   // '1920x1080'
  width:      number | null;
  height:     number | null;
  bandwidth:  number | null;   // bits/s
  label:      string;          // '1080p', '720p', '4K', …
  codecs:     string | null;
}

interface M3u8Result {
  duration: number;
  segments: number;
  variants: Variant[];         // only from master playlists
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function heightToLabel(h: number): string {
  if (h >= 2160) return '4K';
  if (h >= 1440) return '2K';
  if (h >= 1080) return '1080p';
  if (h >=  720) return '720p';
  if (h >=  480) return '480p';
  if (h >=  360) return '360p';
  if (h >=  240) return '240p';
  return `${h}p`;
}

/** Fallback label when RESOLUTION attribute is absent from EXT-X-STREAM-INF. */
function bandwidthToLabel(bps: number): string {
  if (bps >= 4_000_000) return 'HQ';
  if (bps >= 1_500_000) return 'MQ';
  return 'LQ';
}

function parseAttr(inf: string, key: string): string | null {
  // Handles both quoted and unquoted values, e.g. RESOLUTION=1280x720 or CODECS="avc1…"
  const m = inf.match(new RegExp(`${key}=(?:"([^"]*)"|([^,\r\n]*))`));
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function parseVariant(inf: string, uri: string, baseUrl: string): Variant {
  const res  = parseAttr(inf, 'RESOLUTION');
  const bw   = parseAttr(inf, 'BANDWIDTH');
  const codec = parseAttr(inf, 'CODECS');
  let width: number | null = null, height: number | null = null;
  if (res) {
    const parts = res.split('x');
    width  = parseInt(parts[0], 10) || null;
    height = parseInt(parts[1], 10) || null;
  }
  const url = uri.startsWith('http') ? uri : new URL(uri, baseUrl).href;
  return {
    url,
    resolution: res,
    width,
    height,
    bandwidth:  bw ? parseInt(bw, 10) : null,
    label:      height ? heightToLabel(height) : (bw ? bandwidthToLabel(parseInt(bw, 10)) : 'unknown'),
    codecs:     codec,
  };
}

async function probeM3u8(text: string, baseUrl: string, depth = 0): Promise<M3u8Result> {
  const lines    = text.split('\n').map(l => l.trim()).filter(Boolean);
  const isMaster = lines.some(l => l.startsWith('#EXT-X-STREAM-INF'));

  if (isMaster && depth === 0) {
    // ── Parse ALL variants ────────────────────────────────────────────────
    const variants: Variant[] = [];
    let pendingInf = '';
    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        pendingInf = line;
        continue;
      }
      if (pendingInf && !line.startsWith('#')) {
        variants.push(parseVariant(pendingInf, line, baseUrl));
        pendingInf = '';
      }
    }

    // Sort highest quality first (by bandwidth desc)
    variants.sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0));

    // Probe duration from highest-quality variant
    let duration = 0, segments = 0;
    for (const v of variants) {
      try {
        const res = await timedFetch(v.url, 8_000, new URL(baseUrl).origin);
        if (res.ok) {
          const r = await probeM3u8(await res.text(), v.url, 1);
          duration = r.duration;
          segments = r.segments;
          break;
        }
      } catch { /* try next */ }
    }

    return { duration, segments, variants };
  }

  // ── Media playlist: sum #EXTINF values ───────────────────────────────────
  let total = 0, count = 0;
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      const v = parseFloat(line.slice(8).split(',')[0]);
      if (!isNaN(v)) { total += v; count++; }
    }
  }
  return { duration: total, segments: count, variants: [] };
}

// ─── Route handlers ───────────────────────────────────────────────────────────

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function GET(req: NextRequest) {
  const url = req.nextUrl.searchParams.get('url') ?? '';
  if (!url) {
    return NextResponse.json({ error: 'Missing url' }, { status: 400, headers: CORS });
  }

  let origin: string;
  try { origin = new URL(url).origin; }
  catch {
    return NextResponse.json({ error: 'Invalid URL' }, { status: 400, headers: CORS });
  }

  try {
    const res = await timedFetch(url, 12_000, origin);
    if (!res.ok) {
      return NextResponse.json(
        { error: `Upstream ${res.status}` },
        { status: 502, headers: CORS },
      );
    }

    const ct = (res.headers.get('content-type') ?? '').toLowerCase();

    // ── M3U8 ──────────────────────────────────────────────────────────────────
    if (ct.includes('mpegurl') || /\.m3u8/i.test(url)) {
      const text = await res.text();
      const { duration, segments, variants } = await probeM3u8(text, url);
      return NextResponse.json(
        { ok: true, format: 'm3u8', duration: Math.round(duration), segments, variants },
        { headers: CORS },
      );
    }

    // ── DASH MPD ──────────────────────────────────────────────────────────────
    if (ct.includes('dash+xml') || /\.mpd/i.test(url)) {
      const text = await res.text();
      const m    = text.match(/mediaPresentationDuration="([^"]+)"/);
      return NextResponse.json(
        { ok: true, format: 'mpd', duration: m ? Math.round(parseIsoDuration(m[1])) : null },
        { headers: CORS },
      );
    }

    // ── Direct video (MP4 / WebM / TS) ────────────────────────────────────────
    const cl = res.headers.get('content-length');
    return NextResponse.json(
      { ok: true, format: 'direct', duration: null, size: cl ? parseInt(cl, 10) : null },
      { headers: CORS },
    );

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500, headers: CORS });
  }
}
