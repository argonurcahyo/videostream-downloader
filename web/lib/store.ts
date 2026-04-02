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
  /** Page URL of the source tab at capture time */
  pageUrl?: string;
  /** Request headers captured by extension for this stream URL */
  requestHeaders?: Record<string, string>;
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
 * Insert or merge an entry by URL.
 * Returns the resulting entry and whether this URL was newly inserted.
 */
export function addOrUpdateEntry(
  data: Omit<VideoEntry, 'id' | 'capturedAt'>
): { entry: VideoEntry; isNew: boolean } {
  const store = getStore();
  const existing = store.get(data.url);

  if (!existing) {
    const entry: VideoEntry = {
      ...data,
      id:         crypto.randomUUID(),
      capturedAt: new Date().toISOString(),
    };
    store.set(data.url, entry);
    return { entry, isNew: true };
  }

  const merged: VideoEntry = {
    ...existing,
    ...data,
    id: existing.id,
    capturedAt: existing.capturedAt,
    type: data.type || existing.type,
    mimeType: data.mimeType !== 'unknown' ? data.mimeType : existing.mimeType,
    domain: data.domain || existing.domain,
    contentLength: data.contentLength ?? existing.contentLength,
    pageTitle: data.pageTitle || existing.pageTitle,
    pageUrl: data.pageUrl || existing.pageUrl,
    requestHeaders: {
      ...(existing.requestHeaders || {}),
      ...(data.requestHeaders || {}),
    },
  };

  store.set(data.url, merged);
  return { entry: merged, isNew: false };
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
