// ============================================================
// lib/logger.ts
// Simple server-side ring-buffer logger.
// Persists across Next.js hot-reloads via globalThis.
// ============================================================

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id:        string;
  level:     LogLevel;
  message:   string;
  data?:     unknown;
  timestamp: string;
}

const MAX_ENTRIES = 500;

declare global {
  // eslint-disable-next-line no-var
  var __vsdLogBuffer: LogEntry[] | undefined;
}

function getBuffer(): LogEntry[] {
  if (!globalThis.__vsdLogBuffer) globalThis.__vsdLogBuffer = [];
  return globalThis.__vsdLogBuffer;
}

// ─── Public API ───────────────────────────────────────────────────────────────
export function log(level: LogLevel, message: string, data?: unknown): void {
  const buf = getBuffer();
  const entry: LogEntry = {
    id:        crypto.randomUUID(),
    level,
    message,
    data,
    timestamp: new Date().toISOString(),
  };

  buf.push(entry);
  if (buf.length > MAX_ENTRIES) buf.shift();

  const prefix = `[VSD][${level.toUpperCase()}]`;
  if      (level === 'error') console.error(prefix, message, data ?? '');
  else if (level === 'warn')  console.warn (prefix, message, data ?? '');
  else                        console.log  (prefix, message, data ?? '');
}

/** Returns entries in reverse-chronological order (newest first). */
export function getLogs(): LogEntry[] {
  return [...getBuffer()].reverse();
}

export function clearLogs(): void {
  getBuffer().length = 0;
}
