// ============================================================
// Popup Script — Video Stream Detector
// ============================================================
'use strict';

const DASHBOARD_URL = 'http://localhost:3000';
const PROBE_ENDPOINT = `${DASHBOARD_URL}/api/probe`;
const DOWNLOAD_ENDPOINT = `${DASHBOARD_URL}/api/download`;
const PROBE_CONCURRENCY = 4;
const CACHE_PREFIX = 'popup-cache:v1';

let streams      = []; // only probe-qualified streams for current page
let currentTabId = null;
let currentTabUrl = '';
let lastCapturedCount = 0;

// ─── Bootstrap ────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id ?? null;
  currentTabUrl = tab?.url ?? '';

  await hydrateFromCache();
  await Promise.all([loadStreams(), checkBackend()]);

  document.getElementById('btn-refresh').addEventListener('click', loadStreams);
  document.getElementById('btn-clear').addEventListener('click', clearStreams);
  document.getElementById('btn-send-all').addEventListener('click', sendAll);
  document.getElementById('open-dashboard').addEventListener('click', openDashboard);
  document.getElementById('btn-start-server').addEventListener('click', toggleServerPanel);
  document.getElementById('btn-copy-cmd').addEventListener('click', copyServerCmd);
});

// ─── Load streams from background ─────────────────────────────────────────────
async function loadStreams() {
  try {
    setBusy('Probing streams...');

    const res = await chrome.runtime.sendMessage({
      type:  'GET_STREAMS_FOR_TAB',
      tabId: currentTabId,
    });

    const scoped = (res?.streams ?? []).filter(s => isSamePage(s.pageUrl, currentTabUrl));
    lastCapturedCount = scoped.length;
    setHeaderCount(lastCapturedCount);

    const enriched = await probeEligibleStreams(scoped);
    streams = enriched.filter(isLikelyDownloadable);

    render(streams, scoped.length - streams.length);
    document.getElementById('stream-count').textContent =
      `${scoped.length} captured on this page • ${streams.length} ready`;

    await saveCache({ capturedCount: scoped.length, readyStreams: streams });
  } catch (err) {
    console.error('[VSD Popup] loadStreams:', err);
    toast('Failed to load streams', true);
  } finally {
    clearBusy();
  }
}

// ─── Render ───────────────────────────────────────────────────────────────────
function render(list, hiddenCount = 0) {
  const el = document.getElementById('stream-list');

  if (!list.length) {
    el.innerHTML = `
      <div class="empty-state">
        <svg width="30" height="30" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"/>
          <line x1="12" y1="8"  x2="12" y2="12"/>
          <line x1="12" y1="16" x2="12.01" y2="16"/>
        </svg>
        <p>No downloadable stream metadata yet.<br/>Play video longer, then refresh.</p>
      </div>`;
    return;
  }

  const hiddenHint = hiddenCount > 0
    ? `<div style="font-size:10px;color:#6c7086;padding:0 2px 8px;">${hiddenCount} captured link(s) still not ready (no duration/size yet).</div>`
    : '';

  el.innerHTML = hiddenHint + list.map((s, i) => `
    <div class="stream-card">
      <div class="card-header">
        <span class="badge ${s.type}">${s.type.toUpperCase()}</span>
        <span class="card-domain" title="${esc(s.domain)}">${esc(s.domain)}</span>
        <span class="card-time">${fmtTime(s.timestamp)}</span>
      </div>
      <div class="card-url" title="${esc(s.url)}">${esc(s.url)}</div>
      <div class="meta-row">
        ${s.probe?.duration ? `<span class="meta-pill">&#x23F1; ${fmtDuration(s.probe.duration)}</span>` : ''}
        ${(s.probe?.size || s.contentLength) ? `<span class="meta-pill">&#x1F4E6; ${fmtBytes(s.probe?.size || s.contentLength)}</span>` : ''}
      </div>
      <div class="dl-progress-wrap" id="dl-prog-${i}">
        <div class="dl-progress-bar" id="dl-prog-bar-${i}"></div>
      </div>
      <div class="card-actions">
        <button class="act-btn"          data-action="copy"     data-idx="${i}">⊕ Copy URL</button>
        <button class="act-btn download" data-action="download" data-idx="${i}" id="dl-btn-${i}">⬇ Download</button>
        <button class="act-btn primary"  data-action="send"     data-idx="${i}">↗ Send Dashboard</button>
      </div>
    </div>
  `).join('');
}

// ─── Actions ──────────────────────────────────────────────────────────────────
// Single delegated listener — no inline handlers needed (MV3 CSP compliant)
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const idx = parseInt(btn.dataset.idx, 10);
  switch (btn.dataset.action) {
    case 'copy':     copyUrl(idx);     break;
    case 'download': downloadOne(idx); break;
    case 'send':     sendOne(idx);     break;
  }
});

function copyUrl(i) {
  const s = streams[i];
  if (s) navigator.clipboard.writeText(s.url).then(() => toast('Copied!')).catch(() => {});
}

async function sendOne(i) {
  const s = streams[i];
  if (!s) return;
  try {
    await chrome.runtime.sendMessage({ type: 'SEND_TO_BACKEND', payload: s });
    toast('Sent to dashboard!');
  } catch {
    toast('Error — is the dashboard running?', true);
  }
}

async function downloadOne(i) {
  const s = streams[i];
  if (!s) return;

  const btn = document.getElementById(`dl-btn-${i}`);
  if (btn) btn.disabled = true;

  try {
    toast('Starting download…');
    showDlProgress(i, 2);

    const res = await fetch(DOWNLOAD_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: s.url,
        type: s.type,
        pageUrl: s.pageUrl,
        referer: s.requestHeaders?.referer || s.pageUrl,
        requestHeaders: s.requestHeaders,
      }),
    });

    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j?.detail || j?.error || `HTTP ${res.status}`);
    }

    // Stream response chunk-by-chunk so we can show real progress
    const total        = parseInt(res.headers.get('content-length')   ?? '0', 10);
    const totalBatches = parseInt(res.headers.get('x-total-batches')  ?? '0', 10);
    const reader       = res.body.getReader();
    const chunks       = [];
    let received       = 0;
    let batchesIn      = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received   += value.byteLength;
        batchesIn  += 1;
        const pct =
          totalBatches > 0 ? Math.min(96, Math.round(batchesIn / totalBatches * 100)) :
          total        > 0 ? Math.min(96, Math.round(received  / total        * 100)) :
          Math.min(96, batchesIn * 8);
        showDlProgress(i, pct);
      }
    }

    // Build blob + trigger save via <a> — preserves filename in popup context
    // (chrome.downloads.download uses the blob UUID as name in MV3 popups)
    const blob      = new Blob(chunks);
    const file      = buildFilename(s);
    const objectUrl = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href     = objectUrl;
    a.download = file;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);

    showDlProgress(i, 100);
    toast('Download complete!');
    setTimeout(() => hideDlProgress(i), 3_000);

  } catch (err) {
    toast(`Download failed: ${err?.message || 'Unknown error'}`, true);
    hideDlProgress(i);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ─── Per-card download progress helpers ──────────────────────────────────────
function showDlProgress(i, pct) {
  const wrap = document.getElementById(`dl-prog-${i}`);
  const bar  = document.getElementById(`dl-prog-bar-${i}`);
  if (wrap) wrap.style.display = 'block';
  if (bar)  bar.style.width    = `${Math.max(0, Math.min(100, pct))}%`;
}

function hideDlProgress(i) {
  const wrap = document.getElementById(`dl-prog-${i}`);
  if (wrap) wrap.style.display = 'none';
}

async function clearStreams() {
  if (!currentTabId) return;
  await chrome.runtime.sendMessage({ type: 'CLEAR_TAB_STREAMS', tabId: currentTabId });
  streams = [];
  lastCapturedCount = 0;
  render([]);
  setHeaderCount(0);
  document.getElementById('stream-count').textContent = '0 captured on this page • 0 ready';
  await saveCache({ capturedCount: 0, readyStreams: [] });
}

async function sendAll() {
  if (!streams.length) { toast('No streams to send', true); return; }
  let n = 0;
  for (const s of streams) {
    try {
      await chrome.runtime.sendMessage({ type: 'SEND_TO_BACKEND', payload: s });
      n++;
    } catch { /* skip */ }
  }
  toast(`Sent ${n} stream${n !== 1 ? 's' : ''}`);
}

function openDashboard() {
  chrome.tabs.create({ url: DASHBOARD_URL });
}

// ─── Probe pipeline (retry until duration/size available) ───────────────────
async function probeEligibleStreams(list) {
  if (!list.length) return [];

  const out = new Array(list.length);
  let nextIndex = 0;
  let completed = 0;

  const workerCount = Math.min(PROBE_CONCURRENCY, list.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= list.length) return;

      const s = list[idx];
      const probe = await probeWithRetry(s.url, 3, 700);
      out[idx] = { ...s, probe };

      completed += 1;
      setBusy(`Probing streams... ${completed}/${list.length}`);
    }
  });

  await Promise.all(workers);
  return out;
}

async function probeWithRetry(url, tries = 3, delayMs = 700) {
  const stream = streams.find(s => s.url === url);
  const referer = stream?.requestHeaders?.referer || stream?.pageUrl;
  const qs = new URLSearchParams({ url });
  if (referer) qs.set('referer', referer);

  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${PROBE_ENDPOINT}?${qs.toString()}`, {
        signal: AbortSignal.timeout(12_000),
      });
      if (r.ok) {
        const j = await r.json();
        if ((j?.duration && j.duration > 0) || (j?.size && j.size > 0)) return j;
      }
    } catch {
      // try again
    }
    if (i < tries - 1) await sleep(delayMs);
  }
  return null;
}

function isLikelyDownloadable(s) {
  const t = String(s?.type || '').toLowerCase();
  if (t === 'm3u8' || t === 'mpd') return true;
  const d = Number(s?.probe?.duration ?? 0);
  const z = Number(s?.probe?.size ?? s?.contentLength ?? 0);
  return d > 0 || z > 0;
}

function isSamePage(streamPageUrl, activePageUrl) {
  if (!activePageUrl) return true;
  if (!streamPageUrl) return true;
  try {
    const a = new URL(activePageUrl);
    const b = new URL(streamPageUrl);

    // SPA and embedded players often change pathname while staying on the same
    // playback origin, so keep matching at host/origin level.
    if (a.origin === b.origin) return true;
    if (a.hostname === b.hostname) return true;

    // Fallback for subdomain player hosts (e.g. www.site.com vs player.site.com).
    const baseA = a.hostname.split('.').slice(-2).join('.');
    const baseB = b.hostname.split('.').slice(-2).join('.');
    return baseA && baseA === baseB;
  } catch {
    return true;
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ─── Backend health check ─────────────────────────────────────────────────────
async function checkBackend() {
  const el  = document.getElementById('backend-status');
  const btn = document.getElementById('btn-start-server');
  try {
    const res = await fetch(`${DASHBOARD_URL}/api/videos`, {
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) {
      el.textContent  = '✓ Backend: connected';
      el.style.color  = '#a6e3a1';
      btn.textContent = '✓ Server Online';
      btn.classList.add('server-online');
      btn.classList.remove('server-offline');
      // auto-hide panel when server is up
      document.getElementById('server-cmd-panel').classList.remove('visible');
    } else {
      el.textContent  = '✗ Backend: error';
      el.style.color  = '#f38ba8';
      btn.textContent = '⚡ Start Server';
      btn.classList.add('server-offline');
      btn.classList.remove('server-online');
    }
  } catch {
    el.textContent  = '✗ Backend: offline';
    el.style.color  = '#f38ba8';
    btn.textContent = '⚡ Start Server';
    btn.classList.add('server-offline');
    btn.classList.remove('server-online');
  }
}

// ─── Server command panel ─────────────────────────────────────────────────────
function toggleServerPanel() {
  const panel = document.getElementById('server-cmd-panel');
  panel.classList.toggle('visible');
}

function copyServerCmd() {
  const cmd = document.getElementById('server-cmd-text').textContent;
  navigator.clipboard.writeText(cmd)
    .then(() => toast('Command copied! Paste in terminal.'))
    .catch(() => toast('Copy failed', true));
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function esc(str = '') {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(iso) {
  try { return new Date(iso).toLocaleTimeString(); }
  catch { return ''; }
}

function fmtDuration(sec) {
  const n = Math.max(0, Number(sec) || 0);
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = Math.floor(n % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtBytes(v) {
  const n = Number(v) || 0;
  if (n <= 0) return '-';
  const u = ['B', 'KB', 'MB', 'GB'];
  let x = n, i = 0;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return `${x.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

// Same rules as the dashboard VideoCard:
//   - ext  : m3u8 → .ts, everything else → stream.type
//   - name : pageTitle (sanitized) › domain › video_<timestamp>
function buildFilename(stream) {
  const ext = stream.type === 'm3u8' ? 'ts'
            : stream.type === 'mpd'  ? 'mp4'
            : (stream.type || 'mp4');

  const sanitize = (s) =>
    s.replace(/[\\/:*?"<>|]/g, '_')
     .replace(/\s+/g, '_')
     .replace(/_{2,}/g, '_')
     .slice(0, 80);

  if (stream.pageTitle) {
    return `${sanitize(stream.pageTitle)}.${ext}`;
  }
  if (stream.domain && stream.domain !== 'unknown') {
    const d = stream.domain.replace(/^www\./, '');
    return `${sanitize(d)}_${Date.now()}.${ext}`;
  }
  return `video_${Date.now()}.${ext}`;
}

function setBusy(text) {
  const bar = document.getElementById('backend-status');
  bar.textContent = text;
  bar.style.color = '#f9e2af';
}

function clearBusy() {
  checkBackend();
}

function setHeaderCount(n) {
  const el = document.getElementById('header-count');
  if (!el) return;
  el.textContent = String(Math.max(0, Number(n) || 0));
}

function pageKey(url) {
  try {
    const u = new URL(url || '');
    return `${u.origin}${u.pathname}`;
  } catch {
    return url || 'unknown';
  }
}

function getCacheKey() {
  return `${CACHE_PREFIX}:${currentTabId ?? 'no-tab'}:${pageKey(currentTabUrl)}`;
}

async function hydrateFromCache() {
  try {
    const key = getCacheKey();
    const data = await chrome.storage.local.get(key);
    const cached = data?.[key];
    if (!cached) {
      setHeaderCount(0);
      document.getElementById('stream-count').textContent = '0 captured on this page • 0 ready';
      return;
    }
    streams = Array.isArray(cached.readyStreams) ? cached.readyStreams : [];
    lastCapturedCount = Number(cached.capturedCount || 0);
    setHeaderCount(lastCapturedCount);
    render(streams, Math.max(0, lastCapturedCount - streams.length));
    document.getElementById('stream-count').textContent =
      `${lastCapturedCount} captured on this page • ${streams.length} ready`;
  } catch {
    // ignore cache failures
  }
}

async function saveCache(payload) {
  try {
    const key = getCacheKey();
    await chrome.storage.local.set({
      [key]: {
        capturedCount: Number(payload?.capturedCount || 0),
        readyStreams: Array.isArray(payload?.readyStreams) ? payload.readyStreams : [],
        savedAt: Date.now(),
      },
    });
  } catch {
    // ignore cache failures
  }
}

function toast(msg, isErr = false) {
  document.querySelectorAll('.toast').forEach(el => el.remove());
  const t = document.createElement('div');
  t.className = `toast ${isErr ? 'err' : 'ok'}`;
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}
