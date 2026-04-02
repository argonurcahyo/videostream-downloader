#!/usr/bin/env python3
"""
hls_downloader.py
=================
HLS (.m3u8) and direct-video downloader.

Features
--------
• Parses both master and media playlists
• Selects highest-bandwidth variant from master playlists
• Downloads segments concurrently in configurable batches
• Merges segments into a single concatenated .ts file (no ffmpeg needed)
• Ad / short-segment heuristic filter
• Retry logic with exponential back-off
• CLI and importable Python API

Dependencies
------------
    pip install requests m3u8 tqdm

Usage (CLI)
-----------
    python hls_downloader.py https://example.com/stream.m3u8
    python hls_downloader.py https://example.com/video.mp4 -o my_video.mp4
    python hls_downloader.py https://example.com/stream.m3u8 --lowest-quality

Usage (API)
-----------
    from hls_downloader import download, download_hls, download_direct

    path = download("https://example.com/stream.m3u8")          # auto-detect
    path = download_hls("https://example.com/stream.m3u8", "out.ts")
    path = download_direct("https://example.com/video.mp4")
"""

from __future__ import annotations

import argparse
import logging
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Optional
from urllib.parse import urljoin, urlparse

import m3u8
import requests
from requests.adapters import HTTPAdapter
from tqdm import tqdm
from urllib3.util.retry import Retry

# ─── Logging ──────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-5s  %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger("hls_downloader")


# ─── HTTP session factory ─────────────────────────────────────────────────────
def create_session(
    *,
    retries: int = 3,
    timeout: int = 30,
    headers: Optional[dict] = None,
) -> requests.Session:
    """Return a Session with retry logic, sane headers, and a bound timeout."""
    session = requests.Session()
    retry = Retry(
        total=retries,
        backoff_factor=0.6,
        status_forcelist=[429, 500, 502, 503, 504],
        allowed_methods=["GET", "HEAD"],
    )
    adapter = HTTPAdapter(max_retries=retry)
    session.mount("https://", adapter)
    session.mount("http://",  adapter)

    default_headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/124.0.0.0 Safari/537.36"
        ),
        "Accept":          "*/*",
        "Accept-Language": "en-US,en;q=0.9",
    }
    if headers:
        default_headers.update(headers)
    session.headers.update(default_headers)

    # Attach timeout as a session-level default (requests doesn't support it
    # natively; we apply it at call sites via the helper below)
    session._default_timeout = timeout  # type: ignore[attr-defined]
    return session


def _get(session: requests.Session, url: str, **kwargs) -> requests.Response:
    """GET with the session's default timeout unless overridden."""
    timeout = kwargs.pop("timeout", getattr(session, "_default_timeout", 30))
    resp = session.get(url, timeout=timeout, **kwargs)
    resp.raise_for_status()
    return resp


# ─── HLS downloader ───────────────────────────────────────────────────────────
def download_hls(
    url: str,
    output: Optional[str] = None,
    *,
    prefer_highest: bool = True,
    timeout:        int  = 30,
    max_retries:    int  = 3,
    workers:        int  = 6,
    session: Optional[requests.Session] = None,
) -> Path:
    """
    Download an HLS stream and write a merged .ts file.

    Parameters
    ----------
    url            : Playlist URL (master or media).
    output         : Destination file path. Auto-generated if omitted.
    prefer_highest : Choose highest-bandwidth variant (default True).
    timeout        : Per-request timeout in seconds.
    max_retries    : Retry attempts per segment.
    workers        : Max concurrent segment downloads.
    session        : Reuse an existing Session.

    Returns
    -------
    Path to the merged output file.
    """
    sess = session or create_session(retries=max_retries, timeout=timeout)

    # ── Resolve output path ───────────────────────────────────
    hostname = urlparse(url).hostname or "stream"
    if output is None:
        output = f"{hostname}_{int(time.time())}.ts"
    out = Path(output)
    out.parent.mkdir(parents=True, exist_ok=True)

    logger.info("Fetching playlist: %s", url)
    playlist = m3u8.loads(_get(sess, url).text)

    # ── Select variant from master playlist ───────────────────
    playlist_url = url
    if playlist.is_variant:
        variants = sorted(
            playlist.playlists,
            key=lambda p: p.stream_info.bandwidth or 0,
            reverse=prefer_highest,
        )
        chosen = variants[0]
        playlist_url = urljoin(url, chosen.uri)
        bw = chosen.stream_info.bandwidth or 0
        logger.info("Master playlist → variant @ %s bps: %s", f"{bw:,}", playlist_url)
        playlist = m3u8.loads(_get(sess, playlist_url).text)

    segments = playlist.segments
    if not segments:
        raise ValueError("No segments found in playlist")

    # ── Ad / short-segment heuristic filter ───────────────────
    durations = [s.duration for s in segments if s.duration]
    avg_dur   = sum(durations) / len(durations) if durations else 0
    if avg_dur > 1.5:
        before   = len(segments)
        segments = [s for s in segments if not s.duration or s.duration >= 0.5]
        if len(segments) < before:
            logger.info("Heuristic filter removed %d short segments", before - len(segments))

    total = len(segments)
    logger.info("Downloading %d segments with %d workers…", total, workers)

    # ── Concurrent segment download ───────────────────────────
    buffers: dict[int, bytes] = {}

    def fetch_segment(idx: int, seg_url: str) -> tuple[int, bytes]:
        for attempt in range(max_retries + 1):
            try:
                return idx, _get(sess, seg_url, timeout=timeout).content
            except Exception as exc:
                if attempt == max_retries:
                    raise RuntimeError(f"Segment {idx} failed after {max_retries} retries: {exc}") from exc
                wait = 2 ** attempt
                logger.warning("Segment %d attempt %d failed, retrying in %ss…", idx, attempt + 1, wait)
                time.sleep(wait)
        raise RuntimeError("Unreachable")  # pragma: no cover

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(
                fetch_segment,
                i,
                urljoin(playlist_url, seg.uri),
            ): i
            for i, seg in enumerate(segments)
        }

        with tqdm(total=total, unit="seg", desc="Segments", ncols=72) as pbar:
            for future in as_completed(futures):
                idx, data = future.result()   # raises on failure
                buffers[idx] = data
                pbar.update(1)

    # ── Write in order ────────────────────────────────────────
    total_bytes = sum(len(b) for b in buffers.values())
    with open(out, "wb") as f:
        for i in range(total):
            f.write(buffers[i])

    size_mb = total_bytes / 1_048_576
    logger.info("✓ Done: %s  (%.2f MB)", out.resolve(), size_mb)
    return out


# ─── Direct (MP4 / WEBM) downloader ──────────────────────────────────────────
def download_direct(
    url: str,
    output: Optional[str] = None,
    *,
    timeout:    int = 60,
    chunk_size: int = 1_048_576,   # 1 MB
    session: Optional[requests.Session] = None,
) -> Path:
    """
    Stream-download a direct video file (mp4, webm, …).

    Parameters
    ----------
    url        : Direct file URL.
    output     : Destination path. Auto-detected from URL if omitted.
    timeout    : HTTP timeout in seconds.
    chunk_size : Write chunk size in bytes.
    session    : Reuse an existing Session.

    Returns
    -------
    Path to the downloaded file.
    """
    sess = session or create_session(timeout=timeout)

    if output is None:
        raw  = urlparse(url).path.split("/")[-1]
        output = raw.split("?")[0] or f"video_{int(time.time())}.mp4"
    out = Path(output)
    out.parent.mkdir(parents=True, exist_ok=True)

    logger.info("Downloading: %s", url)
    with sess.get(url, stream=True, timeout=timeout) as resp:
        resp.raise_for_status()
        total = int(resp.headers.get("content-length", 0))
        with (
            open(out, "wb") as f,
            tqdm(total=total, unit="B", unit_scale=True, unit_divisor=1024,
                 desc=out.name, ncols=72) as pbar,
        ):
            for chunk in resp.iter_content(chunk_size=chunk_size):
                if chunk:
                    f.write(chunk)
                    pbar.update(len(chunk))

    size_mb = out.stat().st_size / 1_048_576
    logger.info("✓ Done: %s  (%.2f MB)", out.resolve(), size_mb)
    return out


# ─── Auto-detect entry point ──────────────────────────────────────────────────
def download(
    url: str,
    output: Optional[str] = None,
    **kwargs,
) -> Path:
    """
    Detect stream type from URL and call the appropriate downloader.

    Handles .m3u8 / HLS → download_hls()
    Handles everything else → download_direct()
    """
    if ".m3u8" in url.split("?")[0].lower():
        return download_hls(url, output, **kwargs)
    return download_direct(url, output, **kwargs)


# ─── CLI ──────────────────────────────────────────────────────────────────────
def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="hls_downloader",
        description="HLS / video stream downloader",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  python hls_downloader.py https://example.com/stream.m3u8
  python hls_downloader.py https://example.com/video.mp4 -o clip.mp4
  python hls_downloader.py https://example.com/live.m3u8 --lowest-quality
        """,
    )
    p.add_argument("url",              help="Stream URL (.m3u8 or direct video)")
    p.add_argument("-o", "--output",   help="Output file path", default=None)
    p.add_argument("--lowest-quality", action="store_true",
                   help="Select lowest-bandwidth variant (default: highest)")
    p.add_argument("--timeout",        type=int, default=30,
                   help="HTTP timeout per request (seconds, default: 30)")
    p.add_argument("--retries",        type=int, default=3,
                   help="Max retries per segment (default: 3)")
    p.add_argument("--workers",        type=int, default=6,
                   help="Concurrent segment download workers (default: 6)")
    p.add_argument("--chunk-size",     type=int, default=1_048_576,
                   help="Write chunk size for direct downloads in bytes (default: 1 MB)")
    return p


def main() -> None:
    args = _build_parser().parse_args()
    try:
        out = download(
            args.url,
            args.output,
            prefer_highest=not args.lowest_quality,
            timeout=args.timeout,
            max_retries=args.retries,
            workers=args.workers,
            chunk_size=args.chunk_size,
        )
        print(f"\n✓  Saved to: {out.resolve()}")
    except Exception as exc:
        logger.error("Download failed: %s", exc)
        sys.exit(1)


if __name__ == "__main__":
    main()
