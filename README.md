# Video Stream Detector + Downloader

A local-first system to capture video stream URLs from browser network traffic and download them via a web dashboard — no native desktop apps, no DRM.

---

## Architecture

```
DDM/
├── extension/          Chrome Manifest V3 extension
│   ├── manifest.json
│   ├── background.js   Service worker — intercepts network requests
│   ├── content.js      Injects overlay button into pages with <video>
│   ├── popup.html/js   Extension popup — lists detected streams
│   └── icons/          (add 16 / 48 / 128 px PNG icons)
│
├── web/                Next.js 15 dashboard + API
│   ├── app/
│   │   ├── page.tsx              Dashboard UI
│   │   └── api/
│   │       ├── capture/route.ts  POST — receive streams from extension
│   │       ├── videos/route.ts   GET  — list / group captured streams
│   │       ├── download/route.ts POST — download HLS or direct video
│   │       └── logs/route.ts     GET  — server-side log ring buffer
│   └── lib/
│       ├── store.ts    In-memory video entry store
│       └── logger.ts   Ring-buffer logger
│
└── notebook/           Python / Jupyter alternative
    ├── hls_downloader.py   Standalone downloader with CLI
    ├── downloader.ipynb    Jupyter notebook wrapper
    └── requirements.txt
```

---

## Quick start

### 1 — Browser Extension

1. Add 16 × 16, 48 × 48, and 128 × 128 PNG files to `extension/icons/`.
2. Open Chrome → `chrome://extensions` → enable **Developer mode**.
3. Click **Load unpacked** → select the `extension/` folder.

### 2 — Web Dashboard

```bash
cd web
npm install
npm run dev          # starts on http://localhost:3000
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

### 3 — Use it

1. Navigate to any website with a video and press **Play**.
2. The extension background script intercepts the stream URL and POSTs it to `http://localhost:3000/api/capture`.
3. The dashboard auto-refreshes every 3 seconds — the stream appears immediately.
4. Click **↓ Download** to save the file. HLS streams are fetched segment-by-segment and merged into a `.ts` file server-side (no ffmpeg needed).

---

## API Reference

| Method | Endpoint | Description |
|--------|----------|-------------|

| `POST` | `/api/capture` | Receive a detected stream from the extension |
| `GET`  | `/api/videos` | List all captured streams (newest first) |
| `GET`  | `/api/videos?groupBy=domain` | Streams grouped by hostname |
| `GET`  | `/api/videos?clear=true` | Wipe the in-memory store |
| `POST` | `/api/download` | Download a stream (`{ url, type }`) |
| `GET`  | `/api/logs` | Server-side log ring buffer |

### POST /api/capture payload

```json
{
  "url":           "https://cdn.example.com/video/index.m3u8",
  "type":          "m3u8",
  "tabId":         42,
  "mimeType":      "application/x-mpegURL",
  "domain":        "cdn.example.com",
  "contentLength": null,
  "timestamp":     "2026-04-02T10:00:00.000Z"
}
```

---

## Python / Notebook downloader

```bash
cd notebook
pip install -r requirements.txt

# CLI
python hls_downloader.py https://example.com/stream.m3u8
python hls_downloader.py https://example.com/video.mp4 -o clip.mp4

# Jupyter
jupyter notebook downloader.ipynb
```

---

## Extension permissions

| Permission | Reason |
|---|---|
| `webRequest` | Read completed network responses to detect video URLs |
| `scripting` | Inject the overlay button into pages |
| `activeTab` | Query the current tab ID |
| `storage` | (Reserved for future persistent settings) |
| `tabs` | Listen for tab close to clean up the stream store |
| `<all_urls>` | Intercept requests on any domain |

---

## Notes

- The in-memory store resets on server restart. Swap `lib/store.ts` for `lowdb` or SQLite for persistence.
- DRM-protected streams (Widevine, FairPlay) are explicitly **not** handled.
- The extension skips files smaller than 1 MB and URLs matching common ad-network patterns.
