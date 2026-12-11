"""Timezone utilities for consistent IST (Asia/Kolkata, UTC+05:30) formatting."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

IST = timezone(timedelta(hours=5, minutes=30), name="IST")


def now_ist_hms() -> str:
    """Return current Indian Standard Time formatted as 'HH:MM:SS IST'."""
    return datetime.now(IST).strftime("%H:%M:%S IST")


def now_ist_iso() -> str:
    """Return current Indian Standard Time in ISO-8601 format (+05:30)."""
    return datetime.now(IST).isoformat(timespec="seconds")
