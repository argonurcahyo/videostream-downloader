// ============================================================
// app/api/videos/route.ts
// GET /api/videos           — list all captured streams
// GET /api/videos?groupBy=domain — grouped by domain
// GET /api/videos?clear=true     — wipe all stored entries
// ============================================================
import { NextResponse }                              from 'next/server';
import { getAllEntries, getEntriesByDomain, clearAll, getCount } from '@/lib/store';

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);

  // Clear shortcut
  if (searchParams.get('clear') === 'true') {
    clearAll();
    return NextResponse.json({ ok: true, message: 'Store cleared' }, { headers: CORS });
  }

  const data = searchParams.get('groupBy') === 'domain'
    ? getEntriesByDomain()
    : getAllEntries();

  return NextResponse.json(
    { count: getCount(), data },
    { headers: CORS }
  );
}
