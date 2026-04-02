// ============================================================
// app/api/logs/route.ts
// GET  /api/logs          — return server-side log ring-buffer
// GET  /api/logs?clear=true — wipe logs
// ============================================================
import { NextResponse }      from 'next/server';
import { getLogs, clearLogs } from '@/lib/logger';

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

  if (searchParams.get('clear') === 'true') {
    clearLogs();
    return NextResponse.json({ ok: true }, { headers: CORS });
  }

  return NextResponse.json({ logs: getLogs() }, { headers: CORS });
}
