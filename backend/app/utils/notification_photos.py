"""Where ad-hoc notification snapshots live on disk.

Most events (first layer complete, plate not empty, printer errors, ...) hand
their captured camera frame straight to providers as raw bytes. Home Assistant
and Bark need an HTTP URL instead, since they fetch it themselves, so those
bytes have to land somewhere servable first.

These aren't tied to a PrintArchive (plate-not-empty runs before one exists)
and shouldn't show up in an archive's photo gallery, so they get their own
flat directory instead of reusing archive_paths.py. Nothing links to them
beyond the notification that triggered the capture, so they're just pruned by
age on write rather than tracked in the database.

The filename is the credential. HA, Bark and Slack fetch the URL with no
session, and it ends up in chat channels and on Bark's relay, so it must not
carry anything that opens more than this one photo -- a camera stream token
would open every printer's live stream for an hour. Instead each name embeds
``secrets.token_urlsafe(24)`` (192 bits), the route serves only names of that
exact shape, and a photo older than ``_MAX_AGE_SECONDS`` is refused even if a
prune hasn't removed it yet, so the age limit is the URL's expiry.
"""

from __future__ import annotations

import io
import logging
import os
import re
import secrets
import time
from datetime import datetime
from pathlib import Path

from backend.app.core.config import settings
from backend.app.utils.safe_path import PathTraversalError, safe_join_under

logger = logging.getLogger(__name__)

# These only need to survive long enough for a provider to fetch them once
# after the notification goes out, so a few days of slack is plenty.
_MAX_AGE_SECONDS = 3 * 24 * 60 * 60  # 3 days

# {event}_{YYYYmmdd}_{HHMMSS}_{token_urlsafe(24)}.jpg -- 24 random bytes encode
# to exactly 32 URL-safe base64 characters.
_TOKEN_BYTES = 24
_FILENAME_RE = re.compile(r"[a-z0-9_]+_\d{8}_\d{6}_[A-Za-z0-9_-]{32}\.jpg")
_LIVE_ACTIVITY_TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{32}")
_LIVE_ACTIVITY_FILENAME_RE = re.compile(r"la_[A-Za-z0-9_-]{32}\.jpg")
_LIVE_ACTIVITY_MAX_BYTES = 900_000


def notification_photos_dir() -> Path:
    return settings.base_dir / "notification_photos"  # SEC-PATH-OK: constant subdirectory


def _prune_old_photos(directory: Path) -> None:
    """Best-effort deletion of files older than ``_MAX_AGE_SECONDS``.

    Failures here must never block a notification from sending, so every
    error is swallowed after a debug log.
    """
    try:
        cutoff = time.time() - _MAX_AGE_SECONDS
        for entry in directory.iterdir():
            try:
                if entry.is_file() and entry.stat().st_mtime < cutoff:
                    entry.unlink()
            except OSError:
                continue
    except OSError as e:
        logger.debug("Failed to prune notification photos: %s", e)


def save_notification_photo(image_data: bytes, event_type: str) -> str:
    """Write *image_data* to the notification photos dir and return its filename.

    Runs synchronously — callers on the async path should wrap this in
    ``asyncio.to_thread``.
    """
    directory = notification_photos_dir()
    directory.mkdir(parents=True, exist_ok=True)
    _prune_old_photos(directory)

    safe_event = re.sub(r"[^a-z0-9_]", "", event_type.lower()) or "event"
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"{safe_event}_{timestamp}_{secrets.token_urlsafe(_TOKEN_BYTES)}.jpg"
    path = directory / filename  # SEC-PATH-OK: filename generated above, not user input
    path.write_bytes(image_data)
    return filename


def normalize_live_activity_jpeg(image_data: bytes, max_bytes: int = _LIVE_ACTIVITY_MAX_BYTES) -> bytes:
    """Ensure a Live Activity camera snapshot fits within Notify!'s 1 MB photo ceiling."""
    if len(image_data) <= max_bytes:
        return image_data
    from PIL import Image

    with Image.open(io.BytesIO(image_data)) as img:
        rgb = img.convert("RGB")
        rgb.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
        for quality in (82, 72, 60, 48):
            buf = io.BytesIO()
            rgb.save(buf, format="JPEG", quality=quality, optimize=True)
            data = buf.getvalue()
            if len(data) <= max_bytes:
                return data
        rgb.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        rgb.save(buf, format="JPEG", quality=50, optimize=True)
        return buf.getvalue()


def save_live_activity_photo(image_data: bytes, token: str) -> str:
    """Atomically write/refresh a Live Activity snapshot at ``la_<token>.jpg``.

    Runs synchronously — callers on the async path should wrap this in
    ``asyncio.to_thread``. Atomic ``os.replace`` prevents concurrent iOS
    fetches from reading a partially written JPEG.
    """
    if not _LIVE_ACTIVITY_TOKEN_RE.fullmatch(token):
        raise ValueError("Invalid Live Activity photo token")
    normalized = normalize_live_activity_jpeg(image_data)
    directory = notification_photos_dir()
    directory.mkdir(parents=True, exist_ok=True)
    _prune_old_photos(directory)

    filename = f"la_{token}.jpg"
    target = directory / filename  # SEC-PATH-OK: token validated by strict regex above
    tmp_path = directory / f".la_{token}_{secrets.token_hex(4)}.tmp"  # SEC-PATH-OK
    try:
        tmp_path.write_bytes(normalized)
        os.replace(tmp_path, target)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
    return filename


def has_live_activity_photo(token: str) -> bool:
    """Return True when ``la_<token>.jpg`` exists and is still within expiry."""
    if not _LIVE_ACTIVITY_TOKEN_RE.fullmatch(token):
        return False
    return find_notification_photo(f"la_{token}.jpg") is not None


def find_notification_photo(filename: str) -> Path | None:
    """Resolve *filename* under the notification photos dir.

    None unless it has the exact shape ``save_notification_photo`` or
    ``save_live_activity_photo`` produces, exists, and is younger than
    ``_MAX_AGE_SECONDS``.
    """
    if not (_FILENAME_RE.fullmatch(filename) or _LIVE_ACTIVITY_FILENAME_RE.fullmatch(filename)):
        return None
    try:
        candidate = safe_join_under(notification_photos_dir(), filename, http=False)
    except PathTraversalError:
        return None
    try:
        if not candidate.is_file() or candidate.stat().st_mtime < time.time() - _MAX_AGE_SECONDS:
            return None
    except OSError:
        return None
    return candidate
