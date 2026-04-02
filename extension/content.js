// ============================================================
// Content Script — Video Stream Detector
// Injected into every page. Detects <video> elements and
// renders a floating "Download Video" overlay button.
// ============================================================
'use strict';

if (true) {
  const IS_TOP_FRAME = (window === window.top);

  function notifyReady() {
    chrome.runtime.sendMessage({ type: 'CONTENT_READY' }, () => {
      void chrome.runtime.lastError;
    });
  }

  function clearPageStreams() {
    if (!IS_TOP_FRAME) return;
    chrome.runtime.sendMessage({ type: 'CLEAR_TAB_STREAMS', tabId: null }, () => {
      void chrome.runtime.lastError;
    });
  }

  function hookSpaNavigation() {
    if (!IS_TOP_FRAME) return;

    const push = history.pushState.bind(history);
    const replace = history.replaceState.bind(history);

    history.pushState = (...args) => {
      push(...args);
      clearPageStreams();
    };

    history.replaceState = (...args) => {
      replace(...args);
      clearPageStreams();
    };

    window.addEventListener('popstate', clearPageStreams);
  }

  function initBridge() {
    notifyReady();
    hookSpaNavigation();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initBridge);
  } else {
    initBridge();
  }
} else {

// ─── State ────────────────────────────────────────────────────────────────────
const injectedElements = new WeakSet(); // tracks <video> and <iframe> elements already processed
const detectedStreams  = []; // populated by messages from background
const IS_TOP_FRAME    = (window === window.top);
let   floatingPanel   = null;   // the IDM-style floating widget
let   floatingCollapsed = false;
let   floatingDismissed = false; // user dismissed for this page session

// ─── CSS injected once into the page ─────────────────────────────────────────
const STYLES = `
  .vsd-btn {
    position: absolute;
    top: 10px;
    right: 10px;
    z-index: 2147483647;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 13px;
    background: rgba(0,0,0,.72);
    color: #fff;
    border: 1.5px solid rgba(255,255,255,.35);
    border-radius: 8px;
    font: 600 13px/-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    pointer-events: all;
    backdrop-filter: blur(6px);
    box-shadow: 0 2px 14px rgba(0,0,0,.5);
    transition: background .18s, border-color .18s, transform .1s;
    user-select: none;
  }
  .vsd-btn:hover  { background: rgba(37,99,235,.85); border-color: rgba(255,255,255,.7); }
  .vsd-btn:active { transform: scale(.97); }

  .vsd-popup {
    position: absolute;
    top: 46px;
    right: 10px;
    z-index: 2147483647;
    width: 340px;
    max-width: calc(100vw - 24px);
    background: #1e1e2e;
    border: 1px solid rgba(255,255,255,.12);
    border-radius: 12px;
    padding: 12px;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-size: 13px;
    color: #cdd6f4;
    box-shadow: 0 10px 40px rgba(0,0,0,.65);
    pointer-events: all;
    animation: vsd-fade-in .15s ease;
  }
  @keyframes vsd-fade-in { from { opacity:0; transform:translateY(-4px); } to { opacity:1; transform:none; } }

  .vsd-popup-head {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-bottom: 10px;
    font-weight: 700;
    font-size: 13px;
    color: #89b4fa;
  }
  .vsd-popup-head button {
    margin-left: auto;
    background: none;
    border: none;
    color: #585b70;
    cursor: pointer;
    font-size: 16px;
    line-height: 1;
    padding: 0 2px;
    transition: color .15s;
  }
  .vsd-popup-head button:hover { color: #f38ba8; }

  .vsd-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 9px;
    margin-bottom: 6px;
    background: rgba(255,255,255,.05);
    border: 1px solid rgba(255,255,255,.07);
    border-radius: 7px;
    cursor: default;
    transition: background .15s;
  }
  .vsd-item:hover { background: rgba(137,180,250,.12); border-color: rgba(137,180,250,.3); }

  .vsd-badge {
    flex-shrink: 0;
    padding: 2px 7px;
    border-radius: 4px;
    background: #313244;
    font-size: 10px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: .04em;
  }
  .vsd-badge.m3u8  { color: #f38ba8; }
  .vsd-badge.mpd   { color: #fab387; }
  .vsd-badge.mp4   { color: #a6e3a1; }
  .vsd-badge.webm  { color: #89dceb; }
  .vsd-badge.ts    { color: #f9e2af; }
  .vsd-badge.video { color: #cba6f7; }

  .vsd-url {
    flex: 1;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: 11px;
    color: rgba(205,214,244,.65);
  }
  .vsd-send {
    flex-shrink: 0;
    padding: 3px 9px;
    background: #89b4fa;
    color: #1e1e2e;
    border: none;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    transition: background .15s;
  }
  .vsd-send:hover    { background: #b4d0fa; }
  .vsd-send.sent     { background: #a6e3a1; cursor: default; }
  .vsd-send.err      { background: #f38ba8; cursor: default; }

  .vsd-empty {
    text-align: center;
    padding: 18px 12px;
    color: rgba(205,214,244,.35);
    font-size: 12px;
    line-height: 1.6;
  }

  /* ── IDM-style floating download panel ───────────────────────────────── */
  #vsd-float {
    position: fixed;
    top: 72px;
    right: 16px;
    z-index: 2147483647;
    width: 300px;
    background: #1e1e2e;
    border: 1px solid rgba(255,255,255,.14);
    border-radius: 12px;
    box-shadow: 0 8px 32px rgba(0,0,0,.7);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-size: 13px;
    color: #cdd6f4;
    pointer-events: all;
    animation: vsd-fade-in .2s ease;
  }
  .vsd-fhdr {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 9px 12px 9px 11px;
    cursor: grab;
    border-bottom: 1px solid rgba(255,255,255,.08);
    border-radius: 12px 12px 0 0;
  }
  .vsd-fhdr.vsd-collapsed {
    border-bottom: none;
    border-radius: 12px;
  }
  .vsd-fhdr:active { cursor: grabbing; }
  .vsd-ftitle {
    font-size: 12px;
    font-weight: 800;
    color: #89b4fa;
    letter-spacing: .06em;
    text-transform: uppercase;
  }
  .vsd-fcount {
    background: #89b4fa;
    color: #1e1e2e;
    font-size: 10px;
    font-weight: 800;
    border-radius: 99px;
    padding: 1px 7px;
    min-width: 20px;
    text-align: center;
  }
  .vsd-fcount.vsd-new {
    background: #f38ba8;
    animation: vsd-pop .35s ease;
  }
  @keyframes vsd-pop {
    0%   { transform: scale(1); }
    45%  { transform: scale(1.4); }
    100% { transform: scale(1); }
  }
  .vsd-fsp { flex: 1; }
  .vsd-fctrl {
    background: none;
    border: none;
    color: #585b70;
    cursor: pointer;
    font-size: 14px;
    line-height: 1;
    padding: 2px 5px;
    border-radius: 4px;
    transition: color .15s, background .15s;
  }
  .vsd-fctrl:hover { color: #cdd6f4; background: rgba(255,255,255,.07); }
  .vsd-fctrl.vsd-close:hover { color: #f38ba8; }
  .vsd-fbody {
    padding: 8px 10px 10px;
    max-height: 280px;
    overflow-y: auto;
  }
  .vsd-fbody::-webkit-scrollbar { width: 4px; }
  .vsd-fbody::-webkit-scrollbar-track { background: transparent; }
  .vsd-fbody::-webkit-scrollbar-thumb { background: rgba(255,255,255,.15); border-radius: 4px; }
`;

const ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0">
  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
  <polyline points="7 10 12 15 17 10"/>
  <line x1="12" y1="15" x2="12" y2="3"/>
</svg>`;

// ─── Style injection ──────────────────────────────────────────────────────────
function injectStyles() {
  if (document.getElementById('_vsd_styles')) return;
  const el = document.createElement('style');
  el.id = '_vsd_styles';
  el.textContent = STYLES;
  (document.head || document.documentElement).appendChild(el);
}

// ─── Overlay injection ────────────────────────────────────────────────────────
// Works for both <video> elements (top frame) and <iframe> elements (top frame,
// wrapping a child frame that contains a video).
function injectOverlay(video) {
  if (injectedElements.has(video)) return;
  injectedElements.add(video);

  const parent = video.parentElement;
  if (!parent) return;

  // Ensure the parent establishes a stacking context
  if (getComputedStyle(parent).position === 'static') {
    parent.style.position = 'relative';
  }

  // Wrapper (pointer-events:none so it doesn't block clicks on the video)
  const wrapper = document.createElement('div');
  wrapper.style.cssText =
    'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:2147483646;';

  // Button
  const btn = document.createElement('button');
  btn.className = 'vsd-btn';
  btn.innerHTML = `${ICON_SVG} Download Video`;

  let popup = null;

  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();

    if (popup) { popup.remove(); popup = null; return; }

    // Ask background for the latest streams for this tab
    let streams = [...detectedStreams];
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_STREAMS_FOR_TAB', tabId: null });
      if (res?.streams?.length) streams = res.streams;
    } catch { /* background unavailable */ }

    popup = buildPopup(streams, () => { popup?.remove(); popup = null; });
    wrapper.appendChild(popup);
  });

  // Close popup when user clicks outside the wrapper
  document.addEventListener('click', (e) => {
    if (popup && !wrapper.contains(e.target)) {
      popup.remove();
      popup = null;
    }
  }, true);

  wrapper.appendChild(btn);
  parent.appendChild(wrapper);
}

// ─── Popup builder ────────────────────────────────────────────────────────────
function buildPopup(streams, onClose) {
  const pop = document.createElement('div');
  pop.className = 'vsd-popup';

  // Header
  const head = document.createElement('div');
  head.className = 'vsd-popup-head';
  head.innerHTML = `${ICON_SVG} Detected Streams ${streams.length ? `(${streams.length})` : ''}`;
  const closeBtn = document.createElement('button');
  closeBtn.textContent = '✕';
  closeBtn.onclick = onClose;
  head.appendChild(closeBtn);
  pop.appendChild(head);

  if (!streams.length) {
    const empty = document.createElement('div');
    empty.className = 'vsd-empty';
    empty.innerHTML = 'No streams detected yet.<br>Play the video first, then re-open.';
    pop.appendChild(empty);
    return pop;
  }

  streams.forEach(stream => {
    const item = document.createElement('div');
    item.className = 'vsd-item';

    const badge = document.createElement('span');
    badge.className = `vsd-badge ${stream.type}`;
    badge.textContent = stream.type.toUpperCase();

    const urlSpan = document.createElement('span');
    urlSpan.className = 'vsd-url';
    urlSpan.textContent = stream.url;
    urlSpan.title = stream.url;

    const sendBtn = document.createElement('button');
    sendBtn.className = 'vsd-send';
    sendBtn.textContent = '↗ Send';
    sendBtn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await chrome.runtime.sendMessage({ type: 'SEND_TO_BACKEND', payload: stream });
        sendBtn.textContent = '✓ Sent';
        sendBtn.classList.add('sent');
        setTimeout(() => { sendBtn.textContent = '↗ Send'; sendBtn.classList.remove('sent'); }, 2500);
      } catch {
        sendBtn.textContent = '✗ Error';
        sendBtn.classList.add('err');
        setTimeout(() => { sendBtn.textContent = '↗ Send'; sendBtn.classList.remove('err'); }, 2500);
      }
    };

    item.appendChild(badge);
    item.appendChild(urlSpan);
    item.appendChild(sendBtn);
    pop.appendChild(item);
  });

  return pop;
}

// ─── IDM-style Floating Download Panel ───────────────────────────────────────
// Only lives in the top-level frame. Appears automatically when a stream is
// captured — no <video> element required.

function buildFloatingPanel() {
  if (floatingPanel || !IS_TOP_FRAME) return;

  const panel = document.createElement('div');
  panel.id = 'vsd-float';

  // ── Header (drag handle) ──
  const hdr = document.createElement('div');
  hdr.className = 'vsd-fhdr';

  const hdrIcon = document.createElement('span');
  hdrIcon.innerHTML = ICON_SVG;
  hdrIcon.style.cssText = 'display:flex;flex-shrink:0';

  const title = document.createElement('span');
  title.className = 'vsd-ftitle';
  title.textContent = 'DDM';

  const countEl = document.createElement('span');
  countEl.className = 'vsd-fcount';
  countEl.textContent = '0';

  const spacer = document.createElement('span');
  spacer.className = 'vsd-fsp';

  const toggleBtn = document.createElement('button');
  toggleBtn.className = 'vsd-fctrl';
  toggleBtn.title = 'Collapse / Expand';
  toggleBtn.textContent = '▲';

  const closeBtn = document.createElement('button');
  closeBtn.className = 'vsd-fctrl vsd-close';
  closeBtn.title = 'Dismiss';
  closeBtn.textContent = '✕';

  hdr.appendChild(hdrIcon);
  hdr.appendChild(title);
  hdr.appendChild(countEl);
  hdr.appendChild(spacer);
  hdr.appendChild(toggleBtn);
  hdr.appendChild(closeBtn);

  // ── Body ──
  const body = document.createElement('div');
  body.className = 'vsd-fbody';

  panel.appendChild(hdr);
  panel.appendChild(body);

  // ── Collapse / Expand ──
  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    floatingCollapsed = !floatingCollapsed;
    body.style.display = floatingCollapsed ? 'none' : '';
    toggleBtn.textContent = floatingCollapsed ? '▼' : '▲';
    hdr.classList.toggle('vsd-collapsed', floatingCollapsed);
  });

  // ── Dismiss ──
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    floatingDismissed = true;
    panel.remove();
    floatingPanel = null;
  });

  // ── Drag ──
  let dragging = false, ox = 0, oy = 0;
  hdr.addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) return;
    dragging = true;
    panel.style.right = 'auto'; // switch to left-based positioning
    const r = panel.getBoundingClientRect();
    ox = e.clientX - r.left;
    oy = e.clientY - r.top;
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    let nx = e.clientX - ox;
    let ny = e.clientY - oy;
    nx = Math.max(0, Math.min(window.innerWidth  - panel.offsetWidth,  nx));
    ny = Math.max(0, Math.min(window.innerHeight - panel.offsetHeight, ny));
    panel.style.left = nx + 'px';
    panel.style.top  = ny + 'px';
  });
  document.addEventListener('mouseup', () => { dragging = false; });

  (document.body || document.documentElement).appendChild(panel);
  floatingPanel = panel;
  renderFloatingStreams();
}

function renderFloatingStreams() {
  if (!floatingPanel) return;
  const body    = floatingPanel.querySelector('.vsd-fbody');
  const countEl = floatingPanel.querySelector('.vsd-fcount');
  if (!body || !countEl) return;

  countEl.textContent = detectedStreams.length;
  body.innerHTML = '';

  if (!detectedStreams.length) {
    const empty = document.createElement('div');
    empty.className = 'vsd-empty';
    empty.textContent = 'Waiting for streams…';
    body.appendChild(empty);
    return;
  }

  detectedStreams.forEach(stream => {
    const item = document.createElement('div');
    item.className = 'vsd-item';

    const badge = document.createElement('span');
    badge.className = `vsd-badge ${stream.type}`;
    badge.textContent = stream.type.toUpperCase();

    const urlSpan = document.createElement('span');
    urlSpan.className = 'vsd-url';
    urlSpan.textContent = stream.url;
    urlSpan.title = stream.url;

    const sendBtn = document.createElement('button');
    sendBtn.className = 'vsd-send';
    sendBtn.textContent = '\u2197 Send';
    sendBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await chrome.runtime.sendMessage({ type: 'SEND_TO_BACKEND', payload: stream });
        sendBtn.textContent = '\u2713 Sent';
        sendBtn.classList.add('sent');
        setTimeout(() => { sendBtn.textContent = '\u2197 Send'; sendBtn.classList.remove('sent'); }, 2500);
      } catch {
        sendBtn.textContent = '\u2717 Error';
        sendBtn.classList.add('err');
        setTimeout(() => { sendBtn.textContent = '\u2197 Send'; sendBtn.classList.remove('err'); }, 2500);
      }
    });

    item.appendChild(badge);
    item.appendChild(urlSpan);
    item.appendChild(sendBtn);
    body.appendChild(item);
  });
}

function notifyFloatingPanel(isNew) {
  if (!IS_TOP_FRAME || floatingDismissed) return;
  if (!floatingPanel) {
    buildFloatingPanel();
    return;
  }
  // Flash the badge on a newly detected stream
  if (isNew) {
    const countEl = floatingPanel.querySelector('.vsd-fcount');
    if (countEl) {
      countEl.classList.remove('vsd-new');
      void countEl.offsetWidth; // force reflow to restart animation
      countEl.classList.add('vsd-new');
      setTimeout(() => countEl.classList.remove('vsd-new'), 400);
    }
  }
  renderFloatingStreams();
}

// ─── Navigation: clear per-page state on URL change (handles SPAs) ───────────
function onNavigate() {
  if (!IS_TOP_FRAME) return;
  detectedStreams.length = 0;
  chrome.runtime.sendMessage({ type: 'CLEAR_TAB_STREAMS', tabId: null }).catch(() => {});
  if (floatingPanel) { floatingPanel.remove(); floatingPanel = null; }
  floatingDismissed = false;
  floatingCollapsed = false;
}

function hookHistory() {
  const _push    = history.pushState.bind(history);
  const _replace = history.replaceState.bind(history);
  history.pushState    = (...a) => { _push(...a);    onNavigate(); };
  history.replaceState = (...a) => { _replace(...a); onNavigate(); };
  window.addEventListener('popstate', onNavigate);
}

// ─── Handle <video> detected inside a child <iframe> ─────────────────────────
// The child frame's content script sends window.parent.postMessage with
// __DDM__:'VIDEO_IN_FRAME'. We find the matching <iframe> element in the top
// document and inject the overlay button onto it (outside the iframe sandbox).
function handleFrameVideoMessage(e) {
  if (e.data?.__DDM__ !== 'VIDEO_IN_FRAME') return;
  const iframe = Array.from(document.querySelectorAll('iframe')).find(f => {
    try { return f.contentWindow === e.source; } catch { return false; }
  });
  if (iframe) injectOverlay(iframe);
}

// ─── Scan existing <video> elements ──────────────────────────────────────────
function scan() {
  if (IS_TOP_FRAME) {
    // Top frame: inject overlay button directly on <video> elements
    document.querySelectorAll('video').forEach(v => injectOverlay(v));
  } else {
    // Inside an iframe: notify parent frame to inject overlay on our <iframe>
    // element (so the button lives in the parent document, outside our sandbox)
    document.querySelectorAll('video').forEach(v => {
      if (injectedElements.has(v)) return;
      injectedElements.add(v);
      window.parent.postMessage({ __DDM__: 'VIDEO_IN_FRAME' }, '*');
    });
  }
}

// ─── MutationObserver — handle dynamically injected videos ───────────────────
const observer = new MutationObserver((mutations) => {
  for (const mut of mutations) {
    for (const node of mut.addedNodes) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      if (IS_TOP_FRAME) {
        if (node.tagName === 'VIDEO') { injectOverlay(node); continue; }
        node.querySelectorAll?.('video').forEach(v => injectOverlay(v));
      } else {
        // In iframe: report new videos to parent instead of injecting UI
        const vids = node.tagName === 'VIDEO'
          ? [node]
          : [...(node.querySelectorAll?.('video') ?? [])];
        vids.forEach(v => {
          if (injectedElements.has(v)) return;
          injectedElements.add(v);
          window.parent.postMessage({ __DDM__: 'VIDEO_IN_FRAME' }, '*');
        });
      }
    }
  }
});

// ─── Message listener (from background) ──────────────────────────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'STREAM_DETECTED') {
    const entry = msg.payload;
    const isNew = !detectedStreams.some(s => s.url === entry.url);
    if (isNew) detectedStreams.push(entry);
    scan(); // re-scan in case new video elements appeared
    notifyFloatingPanel(isNew);
  }
});

// ─── Bootstrap ───────────────────────────────────────────────────────────────
function init() {
  injectStyles();
  scan();
  observer.observe(document.documentElement, { childList: true, subtree: true });

  if (!IS_TOP_FRAME) {
    // Non-top frames: relay VIDEO_IN_FRAME messages upward so deeply-nested
    // iframes (page > iframeA > iframeB > video) still reach the top frame.
    window.addEventListener('message', (e) => {
      if (e.data?.__DDM__ === 'VIDEO_IN_FRAME') window.parent.postMessage(e.data, '*');
    });
    return;
  }

  // Top frame only ─────────────────────────────────────────────────────────
  window.addEventListener('message', handleFrameVideoMessage);
  hookHistory();

  // Tell background we're ready — receive any streams captured before CS loaded
  chrome.runtime.sendMessage({ type: 'CONTENT_READY' }, (resp) => {
    if (chrome.runtime.lastError) return;
    const streams = resp?.streams ?? [];
    let hasNew = false;
    streams.forEach(s => {
      if (!detectedStreams.some(x => x.url === s.url)) {
        detectedStreams.push(s);
        hasNew = true;
      }
    });
    if (hasNew && !floatingDismissed) buildFloatingPanel();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

}
