/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

'use client';

import { AnimatePresence, motion } from 'motion/react';
import { 
  Activity, 
  CheckCircle2, 
  Clock, 
  Copy, 
  Download, 
  ExternalLink, 
  FileVideo, 
  Filter, 
  Globe, 
  LayoutGrid, 
  List, 
  Loader2, 
  MonitorPlay, 
  RefreshCw, 
  Search, 
  Trash2, 
  XCircle,
  PlayCircle,
  ChevronDown
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

// ─── Types ────────────────────────────────────────────────────────────────────
interface VideoEntry {
  id:            string;
  url:           string;
  type:          string;
  mimeType:      string;
  tabId:         number;
  domain:        string;
  contentLength: number | null;
  timestamp:     string;
  capturedAt:    string;
  pageTitle?:    string;
  pageUrl?:      string;
  requestHeaders?: Record<string, string>;
}

interface StreamVariant {
  url:        string;
  label:      string;
  resolution: string | null;
  width:      number | null;
  height:     number | null;
  bandwidth:  number | null;
  codecs:     string | null;
}

interface ProbeData {
  duration: number | null;
  segments?: number;
  variants: StreamVariant[];
  format?: string;
  size?: number | null;
  probeUnavailable?: boolean;
  upstreamStatus?: number | null;
}

type GroupedVideos = Record<string, VideoEntry[]>;
type ViewMode      = 'grid' | 'list';
type FilterType    = 'all' | 'mp4' | 'webm' | 'm3u8' | 'mpd';
type DlState       = 'idle' | 'pending' | 'done' | 'error';

// ─── Helpers ──────────────────────────────────────────────────────────────────
const TYPE_COLORS: Record<string, { bg: string, text: string, border: string }> = {
  m3u8:  { bg: 'bg-rose-500/10',    text: 'text-rose-400',    border: 'border-rose-500/20' },
  mpd:   { bg: 'bg-amber-500/10',   text: 'text-amber-400',   border: 'border-amber-500/20' },
  mp4:   { bg: 'bg-emerald-500/10', text: 'text-emerald-400', border: 'border-emerald-500/20' },
  webm:  { bg: 'bg-sky-500/10',     text: 'text-sky-400',     border: 'border-sky-500/20' },
  ts:    { bg: 'bg-yellow-500/10',  text: 'text-yellow-400',  border: 'border-yellow-500/20' },
  video: { bg: 'bg-indigo-500/10',  text: 'text-indigo-400',  border: 'border-indigo-500/20' },
};

function getBadgeStyles(type: string) {
  return TYPE_COLORS[type.toLowerCase()] ?? TYPE_COLORS.video;
}

function fmtSize(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '—';
  const mb = bytes / 1_048_576;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`;
}

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch { return iso; }
}

function fmtDuration(secs: number): string {
  if (!secs || secs <= 0) return '0s';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_').slice(0, 60);
}

function getGroupKey(entry: VideoEntry): string {
  const sourceUrl = entry.pageUrl || entry.url;
  try {
    return new URL(sourceUrl).hostname || entry.domain || sourceUrl;
  } catch {
    return entry.domain || sourceUrl;
  }
}

function fmtEta(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return 'Calculating...';
  const total = Math.max(1, Math.round(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return mins > 0 ? `${mins}m ${secs}s left` : `${secs}s left`;
}

// ─── Components ───────────────────────────────────────────────────────────────

function StatCard({ label, value, icon: Icon, colorClass, delay }: any) {
  return (
    <motion.div 
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay }}
      className="bg-neutral-900/50 border border-neutral-800 rounded-2xl p-5 flex items-center gap-4 hover:bg-neutral-800/50 transition-colors"
    >
      <div className={`w-12 h-12 rounded-xl bg-neutral-950 border border-neutral-800 flex items-center justify-center ${colorClass}`}>
        <Icon className="w-5 h-5" />
      </div>
      <div>
        <p className="text-xs font-semibold text-neutral-500 uppercase tracking-wider">{label}</p>
        <p className="text-2xl font-semibold text-neutral-100">{value}</p>
      </div>
    </motion.div>
  );
}

function VideoCard({ entry, viewMode }: { entry: VideoEntry, viewMode: ViewMode }) {
  const [dlState, setDlState] = useState<DlState>('idle');
  const [dlProgress, setDlProgress] = useState<number | null>(null);
  const [dlEta, setDlEta] = useState<string | null>(null);
  const [probeData, setProbeData] = useState<ProbeData | null>(null);
  const [probeState, setProbeState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [selectedVariantUrl, setSelectedVariantUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [renameValue, setRenameValue] = useState<string | null>(null);
  const progressTimerRef = useRef<number | null>(null);

  const ext = entry.type === 'm3u8' ? 'ts' : entry.type;
  const filename = entry.pageTitle 
    ? `${sanitizeFilename(entry.pageTitle)}.${ext}` 
    : `stream_${entry.id.slice(0, 6)}.${ext}`;

  useEffect(() => {
    if (entry.type !== 'm3u8' && entry.type !== 'mpd') return;
    setProbeState('loading');
    const qs = new URLSearchParams({ url: entry.url });
    const probeReferer = entry.requestHeaders?.referer || entry.pageUrl;
    if (probeReferer) qs.set('referer', probeReferer);
    fetch(`/api/probe?${qs.toString()}`)
      .then(r => r.json())
      .then(d => {
        if (d.ok) {
          setProbeData(d);
          if (d.variants?.length > 0) setSelectedVariantUrl(d.variants[0].url);
          setProbeState('done');
        } else {
          setProbeState('error');
        }
      })
      .catch(() => setProbeState('error'));
  }, [entry.url, entry.type]);

  const needsProbe  = entry.type === 'm3u8' || entry.type === 'mpd';
  const directType  = ['mp4', 'webm', 'ts', 'mov'].includes(entry.type);
  const isReady =
    directType ||
    (entry.contentLength ?? 0) > 0 ||
    (needsProbe && probeState === 'done' && ((probeData?.duration ?? 0) > 0 || (probeData?.segments ?? 0) > 0));
  const isProbing = needsProbe && probeState === 'loading';

  const triggerDirectFallback = (url: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noreferrer';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleDownload = async (finalFilename = filename) => {
    if (dlState === 'pending') return;
    setRenameValue(null);
    setDlState('pending'); setDlProgress(0); setDlEta('Connecting...');
    let targetPct = 5;
    let displayPct = 0;
    if (progressTimerRef.current) window.clearInterval(progressTimerRef.current);
    progressTimerRef.current = window.setInterval(() => {
      displayPct = Math.min(targetPct, displayPct + Math.max(0.4, (targetPct - displayPct) * 0.1));
      setDlProgress(Math.round(displayPct));
    }, 120);

    try {
      const res = await fetch('/api/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: selectedVariantUrl || entry.url,
          type: entry.type,
          pageUrl: entry.pageUrl,
          referer: entry.requestHeaders?.referer || entry.pageUrl,
          requestHeaders: entry.requestHeaders,
        }),
      });
      if (!res.ok) {
        const errPayload = await res.json().catch(() => ({}));
        const detail = String(errPayload?.detail || errPayload?.error || `HTTP ${res.status}`);

        // Some hosts reject Node fetch (403) but succeed via direct browser/IDM flow.
        if (res.status === 403) {
          if (progressTimerRef.current) { window.clearInterval(progressTimerRef.current); progressTimerRef.current = null; }
          triggerDirectFallback(selectedVariantUrl || entry.url);
          setDlState('done');
          setDlProgress(100);
          setDlEta('Direct fallback opened (IDM/browser)');
          setTimeout(() => { setDlState('idle'); setDlProgress(null); setDlEta(null); }, 3500);
          return;
        }

        throw new Error(detail);
      }

      const total        = parseInt(res.headers.get('content-length')  ?? '0', 10);
      const totalBatches = parseInt(res.headers.get('x-total-batches') ?? '0', 10);
      const reader       = res.body!.getReader();
      const chunks: ArrayBuffer[] = [];
      let received  = 0;
      let batchesIn = 0;
      const startedAt = performance.now();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        chunks.push(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
        received  += value.byteLength;
        batchesIn += 1;
        const elapsedSec     = Math.max(0.25, (performance.now() - startedAt) / 1000);
        const completedUnits = totalBatches > 0 ? batchesIn : received;
        const totalUnits     = totalBatches > 0 ? totalBatches : total;
        if (completedUnits > 0 && totalUnits > 0) {
          const rate = completedUnits / elapsedSec;
          setDlEta(fmtEta((totalUnits - completedUnits) / Math.max(rate, 0.001)));
        }
        const realPct =
          totalBatches > 0 ? Math.min(96, Math.round(batchesIn / totalBatches * 100)) :
          total        > 0 ? Math.min(96, Math.round(received  / total        * 100)) :
          Math.min(96, targetPct + 8);
        targetPct = Math.max(targetPct, realPct);
      }

      if (progressTimerRef.current) { window.clearInterval(progressTimerRef.current); progressTimerRef.current = null; }
      const blob   = new Blob(chunks);
      const objUrl = URL.createObjectURL(blob);
      const a      = document.createElement('a');
      a.href = objUrl; a.download = finalFilename; a.click();
      URL.revokeObjectURL(objUrl);
      setDlProgress(100); setDlState('done'); setDlEta('Completed');
      setTimeout(() => { setDlState('idle'); setDlProgress(null); setDlEta(null); }, 3000);
    } catch {
      if (progressTimerRef.current) { window.clearInterval(progressTimerRef.current); progressTimerRef.current = null; }
      setDlState('error'); setDlEta('Failed');
      setTimeout(() => { setDlState('idle'); setDlProgress(null); setDlEta(null); }, 3000);
    }
  };

  const badge = getBadgeStyles(entry.type);

  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.98 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.95 }}
      className={`border rounded-2xl p-4 flex flex-col gap-4 transition-all duration-300
        ${isReady
          ? 'bg-neutral-900 border-neutral-800 hover:border-neutral-700'
          : 'bg-neutral-950 border-neutral-800/20 opacity-20 grayscale hover:opacity-35 hover:border-neutral-800/30'}
        ${viewMode === 'list' ? 'md:flex-row md:items-start md:justify-between md:gap-5' : ''}`}
    >
      <div className={`flex-1 min-w-0 ${viewMode === 'list' ? 'flex items-start gap-4' : ''}`}>
        <div className={`w-12 h-12 rounded-xl border flex items-center justify-center shrink-0 ${
          isReady ? `${badge.bg} ${badge.border}` : 'bg-neutral-800/40 border-neutral-700/40'
        }`}>
          <PlayCircle className={`w-6 h-6 ${isReady ? badge.text : 'text-neutral-600'}`} />
        </div>
        
        <div className={`flex-1 min-w-0 ${viewMode === 'list' ? '' : 'mt-3 md:mt-0'}`}>
          <div className="flex items-center gap-2 mb-1.5 flex-wrap">
            <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded border ${
              isReady ? `${badge.bg} ${badge.text} ${badge.border}` : 'bg-neutral-800/30 text-neutral-600 border-neutral-700/30'
            }`}>
              {entry.type}
            </span>
            <span className="text-xs text-neutral-500 font-medium flex items-center gap-1.5 truncate">
              <Globe className="w-3.5 h-3.5" /> {entry.domain}
            </span>
            {isProbing && (
              <span className="flex items-center gap-1 text-[10px] font-medium text-amber-400/80 shrink-0">
                <Loader2 className="w-3 h-3 animate-spin" /> Probing
              </span>
            )}
            {!isReady && !isProbing && (
              <span className="shrink-0 text-[10px] font-medium text-neutral-600">● unverified</span>
            )}
          </div>
          <h3 className="text-sm font-medium text-neutral-200 truncate" title={entry.pageTitle || entry.url}>
            {entry.pageTitle || entry.url}
          </h3>
          {viewMode === 'list' && (
            <p className="mt-1 truncate text-[11px] text-neutral-600" title={entry.url}>
              {entry.url}
            </p>
          )}
          <div className="flex items-center gap-3 mt-2 text-xs text-neutral-500">
            <span className="flex items-center gap-1.5"><Clock className="w-3.5 h-3.5" /> {fmtTime(entry.capturedAt)}</span>
            {entry.contentLength && <span>• {fmtSize(entry.contentLength)}</span>}
            {probeData?.duration && <span className="text-neutral-400">• {fmtDuration(probeData.duration)}</span>}
          </div>
        </div>
      </div>

      {probeData?.variants && probeData.variants.length > 1 && viewMode === 'grid' && (
        <div className="flex flex-wrap gap-1.5">
          {probeData.variants.slice(0, 4).map((v, i) => (
            <button
              key={i}
              onClick={() => setSelectedVariantUrl(v.url)}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-medium transition-all ${
                (selectedVariantUrl || probeData.variants[0].url) === v.url
                ? 'bg-white text-black'
                : 'bg-neutral-800 text-neutral-400 hover:bg-neutral-700'
              }`}
            >
              {v.label}
            </button>
          ))}
        </div>
      )}

      <div className={viewMode === 'list' ? 'shrink-0 w-full md:w-72 flex flex-col gap-2' : 'flex items-center gap-2'}>
        <button
          onClick={() => { if (dlState !== 'pending') setRenameValue(prev => prev === null ? filename : null); }}
          disabled={dlState === 'pending'}
          className={`h-10 rounded-xl text-xs font-medium flex items-center justify-center gap-2 transition-all ${
            viewMode === 'list' ? 'w-full' : 'flex-1'
          } ${
            dlState === 'pending' ? 'bg-neutral-800 text-neutral-300 cursor-wait' :
            dlState === 'done' ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' :
            dlState === 'error' ? 'bg-rose-500/10 text-rose-400 border border-rose-500/20' :
            'bg-neutral-100 hover:bg-white text-neutral-950'
          }`}
        >
          {dlState === 'pending' ? (
            <><Loader2 className="w-4 h-4 animate-spin" /> {dlProgress !== null ? `${dlProgress}%` : 'Connecting'}</>
          ) : dlState === 'done' ? (
            <><CheckCircle2 className="w-4 h-4" /> Saved</>
          ) : dlState === 'error' ? (
            <><XCircle className="w-4 h-4" /> Failed</>
          ) : (
            <><Download className="w-4 h-4" /> Download</>
          )}
        </button>

        <div className={viewMode === 'list' ? 'grid grid-cols-2 gap-2' : 'contents'}>
          <button
            onClick={() => { navigator.clipboard.writeText(entry.url); setCopied(true); setTimeout(() => setCopied(false), 2000); }}
            className={`${viewMode === 'list' ? 'h-10 w-full' : 'w-10 h-10'} rounded-xl bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 flex items-center justify-center transition-colors text-neutral-400`}
          >
            {copied ? <CheckCircle2 className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
          </button>
          <a
            href={entry.url}
            target="_blank"
            rel="noreferrer"
            className={`${viewMode === 'list' ? 'h-10 w-full' : 'w-10 h-10'} rounded-xl bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 flex items-center justify-center transition-colors text-neutral-400`}
          >
            <ExternalLink className="w-4 h-4" />
          </a>
        </div>
      </div>

      {renameValue !== null && dlState !== 'pending' && (
        <div className="rounded-xl border border-neutral-700 bg-neutral-800/50 p-3 flex flex-col gap-2">
          <label className="text-[10px] font-semibold uppercase tracking-wider text-neutral-500">Save as</label>
          <input
            autoFocus
            type="text"
            value={renameValue ?? ''}
            onChange={e => setRenameValue(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') handleDownload(renameValue!);
              if (e.key === 'Escape') setRenameValue(null);
            }}
            className="w-full rounded-lg border border-neutral-700 bg-neutral-900 px-3 py-2 text-xs text-neutral-200 outline-none transition-colors focus:border-neutral-500"
          />
          <div className="flex gap-2">
            <button
              onClick={() => handleDownload(renameValue!)}
              className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-neutral-100 text-xs font-semibold text-neutral-950 transition-colors hover:bg-white"
            >
              <Download className="w-3.5 h-3.5" /> Download
            </button>
            <button
              onClick={() => setRenameValue(null)}
              className="h-8 rounded-lg bg-neutral-800 px-3 text-xs font-medium text-neutral-400 transition-colors hover:bg-neutral-700"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {dlProgress !== null && (
        <div className="space-y-2 mt-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-neutral-800">
            <div
              className={`h-full rounded-full transition-all duration-300 ${dlState === 'error' ? 'bg-rose-500' : 'bg-neutral-200'}`}
              style={{ width: `${Math.max(0, Math.min(100, dlProgress))}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wider">
            <span className="text-neutral-500">{dlState === 'pending' ? 'Downloading...' : dlState}</span>
            <span className="text-neutral-400">{dlState === 'pending' ? dlEta : ''}</span>
          </div>
        </div>
      )}
    </motion.div>
  );
}

// ─── Main Application ─────────────────────────────────────────────────────────

export default function StreamFlowDashboard() {
  const [videos, setVideos] = useState<VideoEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [groupBySource, setGroupBySource] = useState(true);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [filterType, setFilterType] = useState<FilterType>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isRefreshing, setIsRefreshing] = useState(false);

  const toggleGroup = (key: string) =>
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });

  const fetchVideos = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setIsRefreshing(true);
    try {
      const res = await fetch('/api/videos');
      const data = await res.json();
      setVideos(data.data ||[]);
    } catch (err) {
      console.error('Failed to fetch videos:', err);
    } finally {
      setLoading(false);
      setIsRefreshing(false);
    }
  },[]);

  useEffect(() => {
    fetchVideos();
    const interval = setInterval(() => fetchVideos(true), 5000);
    return () => clearInterval(interval);
  }, [fetchVideos]);

  const filteredVideos = videos.filter(v => {
    const matchesType = filterType === 'all' || v.type === filterType;
    const matchesSearch = v.url.toLowerCase().includes(searchQuery.toLowerCase()) || 
                          v.domain.toLowerCase().includes(searchQuery.toLowerCase()) ||
                          v.pageTitle?.toLowerCase().includes(searchQuery.toLowerCase());
    return matchesType && matchesSearch;
  });

  const groupedEntries = Object.entries(
    filteredVideos.reduce<GroupedVideos>((acc, video) => {
      const key = getGroupKey(video);
      if (!acc[key]) acc[key] = [];
      acc[key].push(video);
      return acc;
    }, {})
  ).sort((a, b) => {
    const aTs = Math.max(...a[1].map(v => new Date(v.capturedAt).getTime() || 0));
    const bTs = Math.max(...b[1].map(v => new Date(v.capturedAt).getTime() || 0));
    return bTs - aTs;
  });

  return (
    <div className="min-h-screen bg-neutral-950 text-neutral-200 font-sans selection:bg-neutral-800">
      {/* Top Navigation */}
      <header className="sticky top-0 z-50 bg-neutral-950/80 backdrop-blur-xl border-b border-neutral-800 px-6 py-4">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-center justify-between gap-4">
          <div className="flex items-center gap-3 w-full md:w-auto">
            <div className="w-10 h-10 bg-white rounded-xl flex items-center justify-center">
              <MonitorPlay className="w-5 h-5 text-neutral-950" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white">StreamFlow</h1>
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                <span className="text-[10px] font-semibold text-neutral-500 uppercase tracking-widest">Active Capture</span>
              </div>
            </div>
          </div>

          <div className="flex-1 w-full max-w-xl relative group">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-neutral-500" />
            <input 
              type="text"
              placeholder="Search by domain, title, or URL..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-neutral-900 border border-neutral-800 rounded-xl pl-10 pr-4 py-2 text-sm outline-none focus:border-neutral-600 transition-colors placeholder:text-neutral-600"
            />
          </div>

          <div className="flex items-center gap-2 w-full md:w-auto justify-end">
            <button onClick={() => fetchVideos()} className={`p-2.5 rounded-xl bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 transition-all ${isRefreshing ? 'animate-spin' : ''}`}>
              <RefreshCw className="w-4 h-4 text-neutral-400" />
            </button>
            <button onClick={async () => { if (confirm('Clear all?')) { await fetch('/api/videos?clear=true'); fetchVideos(); } }} className="p-2.5 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/20 text-rose-400 transition-all">
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl w-full mx-auto p-6 flex flex-col gap-8 pb-20">
        {/* Statistics Widgets */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <StatCard label="Total Captured" value={videos.length} icon={Activity} colorClass="text-white" delay={0} />
          <StatCard label="MP4 Streams" value={videos.filter(v => v.type === 'mp4').length} icon={FileVideo} colorClass="text-emerald-400" delay={0.1} />
          <StatCard label="HLS (M3U8)" value={videos.filter(v => v.type === 'm3u8').length} icon={RefreshCw} colorClass="text-rose-400" delay={0.2} />
          <StatCard label="MPEG-DASH" value={videos.filter(v => v.type === 'mpd').length} icon={MonitorPlay} colorClass="text-amber-400" delay={0.3} />
        </div>

        {/* Filters Toolbar */}
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 bg-neutral-900/30 p-2 border border-neutral-800/50 rounded-2xl">
          <div className="flex items-center gap-1 overflow-x-auto w-full md:w-auto scrollbar-hide px-2">
            <Filter className="w-4 h-4 text-neutral-500 mr-3 shrink-0" />
            {(['all', 'mp4', 'm3u8', 'mpd', 'webm'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setFilterType(t)}
                className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${
                  filterType === t ? 'bg-white text-neutral-950' : 'text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200'
                }`}
              >
                {t.toUpperCase()}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-3 px-2">
            <label className="flex items-center gap-2 cursor-pointer group">
              <input type="checkbox" checked={groupBySource} onChange={() => setGroupBySource(!groupBySource)} className="hidden" />
              <div className={`w-8 h-5 rounded-full p-1 transition-colors ${groupBySource ? 'bg-emerald-500' : 'bg-neutral-700'}`}>
                <div className={`w-3 h-3 bg-white rounded-full shadow-sm transition-transform ${groupBySource ? 'translate-x-3' : 'translate-x-0'}`} />
              </div>
              <span className="text-xs font-semibold text-neutral-400 group-hover:text-neutral-300">Group by Source</span>
            </label>

            <div className="h-4 w-px bg-neutral-800 mx-1" />

            <div className="flex items-center bg-neutral-900 border border-neutral-800 p-1 rounded-xl">
              <button onClick={() => setViewMode('grid')} className={`p-1.5 rounded-lg transition-all ${viewMode === 'grid' ? 'bg-neutral-800 text-white' : 'text-neutral-500 hover:text-neutral-300'}`}>
                <LayoutGrid className="w-4 h-4" />
              </button>
              <button onClick={() => setViewMode('list')} className={`p-1.5 rounded-lg transition-all ${viewMode === 'list' ? 'bg-neutral-800 text-white' : 'text-neutral-500 hover:text-neutral-300'}`}>
                <List className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Video Entries */}
        {loading ? (
          <div className="flex-1 flex flex-col items-center justify-center py-32 gap-6">
            <Loader2 className="w-8 h-8 text-neutral-500 animate-spin" />
            <p className="text-neutral-500 text-sm font-medium tracking-wide">Syncing capture engine...</p>
          </div>
        ) : filteredVideos.length > 0 ? (
          groupBySource ? (
            <div className="flex flex-col gap-8">
              {groupedEntries.map(([groupKey, items]) => (
                <section key={groupKey} className="flex flex-col gap-4">
                  <button
                    onClick={() => toggleGroup(groupKey)}
                    className="flex w-full items-center gap-4 text-left select-none"
                  >
                    <h2 className="text-sm font-bold text-neutral-300 shrink-0">{groupKey}</h2>
                    <div className="h-px bg-neutral-800 flex-1" />
                    <span className="text-[10px] font-bold text-neutral-500 bg-neutral-900 border border-neutral-800 px-2 py-1 rounded-md shrink-0">
                      {items.length} ITEM{items.length !== 1 && 'S'}
                    </span>
                    <ChevronDown
                      className={`w-4 h-4 text-neutral-600 shrink-0 transition-transform duration-200 ${collapsedGroups.has(groupKey) ? '-rotate-90' : ''}`}
                    />
                  </button>

                  {!collapsedGroups.has(groupKey) && (
                    <div className={viewMode === 'grid' ? 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4' : 'flex flex-col gap-3'}>
                      <AnimatePresence mode="popLayout">
                        {items.map(video => <VideoCard key={video.id} entry={video} viewMode={viewMode} />)}
                      </AnimatePresence>
                    </div>
                  )}
                </section>
              ))}
            </div>
          ) : (
            <div className={viewMode === 'grid' ? 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4' : 'flex flex-col gap-3'}>
              <AnimatePresence mode="popLayout">
                {filteredVideos.map(video => <VideoCard key={video.id} entry={video} viewMode={viewMode} />)}
              </AnimatePresence>
            </div>
          )
        ) : (
          <div className="flex flex-col items-center justify-center py-32 text-center border border-neutral-800 border-dashed rounded-3xl bg-neutral-900/20">
            <div className="w-16 h-16 bg-neutral-900 border border-neutral-800 rounded-2xl flex items-center justify-center mb-6">
              <Activity className="w-8 h-8 text-neutral-600" />
            </div>
            <h2 className="text-lg font-semibold text-neutral-300 mb-2">No Streams Detected</h2>
            <p className="text-sm text-neutral-500 max-w-sm">
              {searchQuery || filterType !== 'all' 
                ? "Your filters or search query yielded no results."
                : "Play a supported video on a monitored tab, and it will appear here instantly."}
            </p>
          </div>
        )}
      </main>
    </div>
  );
}