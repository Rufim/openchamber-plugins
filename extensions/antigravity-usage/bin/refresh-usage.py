#!/usr/bin/env python3
"""Refresh Antigravity quota JSON for the OpenChamber usage panel."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

AGY = Path.home() / ".local/bin/agy"
OUT = Path(os.environ.get(
    "ANTIGRAVITY_USAGE_OUT",
    str(Path(__file__).resolve().parent.parent / "panel/usage.json"),
))
WEEKLY = 7 * 24 * 3600
FIVE_HOURS = 5 * 3600


def write(data: dict) -> None:
    OUT.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".usage.", dir=str(OUT.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.chmod(tmp, 0o644)
        os.replace(tmp, OUT)
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def fail(message: str) -> int:
    """Report a failed refresh without throwing away the last good snapshot."""
    previous = None
    try:
        previous = json.loads(OUT.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        previous = None
    if isinstance(previous, dict) and previous.get("ok"):
        print(f"refresh-usage: {message}; keeping the previous snapshot", file=sys.stderr)
        return 1
    write({"ok": False, "error": message, "updatedAt": int(time.time() * 1000), "groups": []})
    return 1


def main() -> int:
    run = subprocess.run(
        [str(AGY), "-p", "/usage", "--output-format", "json"],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=25,
        env={**os.environ, "NO_COLOR": "1"},
    )
    if run.returncode != 0:
        detail = (run.stderr or f"agy exited {run.returncode}").strip()[:400]
        return fail(f"agy failed: {detail}")
    try:
        parsed = json.loads(run.stdout)
        raw_groups = parsed["command"]["data"]["groups"]
    except (ValueError, KeyError, TypeError):
        return fail("agy returned an unexpected response")
    groups = []
    for group in raw_groups:
        buckets = []
        for bucket in group.get("buckets", []):
            remaining = bucket.get("remaining_fraction")
            remaining = remaining if isinstance(remaining, (int, float)) else None
            reset = bucket.get("reset_time")
            try:
                reset_at = int(datetime.strptime(reset, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp() * 1000) if reset else None
            except (ValueError, TypeError):
                reset_at = None
            buckets.append({
                "id": str(bucket.get("id") or ""),
                "name": str(bucket.get("name") or bucket.get("id") or "Usage"),
                "window": str(bucket.get("window") or ""),
                "remainingPercent": None if remaining is None else max(0, min(100, remaining * 100)),
                "usedPercent": None if remaining is None else max(0, min(100, (1 - remaining) * 100)),
                "windowSeconds": FIVE_HOURS if bucket.get("window") == "5h" else WEEKLY,
                "resetAt": reset_at,
            })
        groups.append({
            "name": str(group.get("name") or "Antigravity"),
            "description": str(group.get("description") or ""),
            "buckets": buckets,
        })
    updated = int(time.time() * 1000)
    write({
        "ok": True,
        "planLabel": "Antigravity",
        "updatedAt": updated,
        "groups": groups,
    })
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
