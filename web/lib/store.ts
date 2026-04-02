// ============================================================
// lib/store.ts
// In-memory store for captured video stream entries.
// Uses globalThis to survive Next.js hot-reloads in dev.
// Production upgrade: swap the Map for lowdb / SQLite / Redis.
// ============================================================

export type VideoType = 'mp4' | 'webm' | 'm3u8' | 'mpd' | 'ts' | 'video';

export interface VideoEntry {
  /** Server-assigned UUID */
  id: string;
  /** Full stream URL */
  url: string;
  /** Detected format */
  type: VideoType;
  /** Content-Type header value from the network response */
  mimeType: string;
  /** Chrome tab that triggered the request */
  tabId: number;
  /** Hostname of the stream server */
  domain: string;
  /** Content-Length header value (bytes), null if unknown */
  contentLength: number | null;
  /** Timestamp reported by the extension (browser-side) */
  timestamp: string;
  /** Timestamp when the server received and stored the entry */
  capturedAt: string;
  /** Page title of the source tab at capture time */
  pageTitle?: string;
}

// ─── Singleton store ──────────────────────────────────────────────────────────
type StoreMap = Map<string, VideoEntry>;

declare global {
  // eslint-disable-next-line no-var
  var __vsdStore: StoreMap | undefined;
}

function getStore(): StoreMap {
  if (!globalThis.__vsdStore) globalThis.__vsdStore = new Map();
  return globalThis.__vsdStore;
}

// ─── Write ────────────────────────────────────────────────────────────────────
/**
 * Add a new entry. Returns null if the URL is a duplicate.
 */
export function addEntry(
  data: Omit<VideoEntry, 'id' | 'capturedAt'>
): VideoEntry | null {
  const store = getStore();
  if (store.has(data.url)) return null; // deduplicate

  const entry: VideoEntry = {
    ...data,
    id:         crypto.randomUUID(),
    capturedAt: new Date().toISOString(),
  };

  store.set(data.url, entry);
  return entry;
}

// ─── Read ─────────────────────────────────────────────────────────────────────
/** All entries, newest first. */
export function getAllEntries(): VideoEntry[] {
  return Array.from(getStore().values()).sort(
    (a, b) => new Date(b.capturedAt).getTime() - new Date(a.capturedAt).getTime()
  );
}

/** Entries grouped by domain, newest-first within each group. */
export function getEntriesByDomain(): Record<string, VideoEntry[]> {
  return getAllEntries().reduce<Record<string, VideoEntry[]>>((acc, entry) => {
    const key = entry.domain || 'unknown';
    if (!acc[key]) acc[key] = [];
    acc[key].push(entry);
    return acc;
  }, {});
}

export function getCount(): number {
  return getStore().size;
}

// ─── Mutations ────────────────────────────────────────────────────────────────
export function clearAll(): void {
  getStore().clear();
}

export function deleteEntry(id: string): boolean {
  const store = getStore();
  for (const [url, entry] of store.entries()) {
    if (entry.id === id) { store.delete(url); return true; }
  }
  return false;
}
