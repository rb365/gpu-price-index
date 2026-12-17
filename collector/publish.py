#!/usr/bin/env python3
"""Publish one day's GPU price snapshot to the GitHub repo, following DATA.md.

Reads ``gpu_prices_YYYY-MM-DD.csv`` written by ``gpu_prices.py``, keeps only the
latest fetch of that Pacific day, validates it against the DATA.md rules, and
writes it to ``data/snapshots/YYYY-MM-DD.csv`` with the GitHub Contents API
(through the ``gh`` CLI). It then updates ``data/manifest.json``. The CSV is
always written before the manifest, as DATA.md requires.

Line endings are normalised to LF on the way out, because DATA.md asks for LF
while the collector's CSV uses the ``csv`` module default (CRLF).

No token is stored here: ``gh`` uses its own logged-in credentials, which need
write access to the repository contents.

Usage:
    python collector/publish.py [YYYY-MM-DD] [--in-dir ./out] [--repo OWNER/REPO] [--dry-run]

The date defaults to today in Pacific time. ``--dry-run`` does every read and
check and prints what would be written, but sends no write to GitHub.
"""

from __future__ import annotations

import argparse
import base64
import csv
import datetime as dt
import io
import json
import os
import re
import subprocess
from pathlib import Path
from zoneinfo import ZoneInfo

DEFAULT_REPO = os.environ.get("GPU_PRICES_REPO", "rb365/gpu-price-index")
DEFAULT_IN_DIR = Path(os.environ.get("GPU_PRICES_OUT_DIR", "out"))
ZONE = "America/Los_Angeles"
HDR = [
    "fetched_at_pt",
    "provider",
    "sku",
    "gpu_count",
    "billing",
    "price_usd_per_gpu_hour",
    "price_usd_per_instance_hour",
    "source_url",
    "notes",
]


def gh(args: list[str], inp: str | None = None) -> tuple[int, str, str]:
    r = subprocess.run(["gh", "api", *args], input=inp, capture_output=True, text=True)
    return r.returncode, r.stdout, r.stderr


def get(repo: str, path: str) -> tuple[str | None, str | None]:
    """Return (text, sha) of a file on the default branch, or (None, None) if absent."""
    rc, out, err = gh([f"repos/{repo}/contents/{path}"])
    if rc != 0:
        if "404" in err or "Not Found" in out + err:
            return None, None
        raise SystemExit(f"GET {path} failed: {err}")
    j = json.loads(out)
    return base64.b64decode(j["content"]).decode(), j["sha"]


def put(repo: str, path: str, text: str, msg: str, sha: str | None = None) -> None:
    body = {"message": msg, "content": base64.b64encode(text.encode()).decode()}
    if sha:
        body["sha"] = sha
    rc, out, err = gh(["-X", "PUT", f"repos/{repo}/contents/{path}", "--input", "-"], json.dumps(body))
    if rc != 0:
        raise SystemExit(f"PUT {path} failed: {err or out}")


def stamp_key(s: str) -> tuple[str, str]:
    d, t, _z = s.split()
    return (d, t)


def build_snapshot(src: Path, day: str) -> tuple[str, str, int]:
    """Return (CSV text with LF endings, latest fetched_at_pt, row count) for one day."""
    if not src.exists():
        raise SystemExit(f"not found: {src}")
    with src.open(newline="") as f:
        reader = csv.DictReader(f)
        if reader.fieldnames != HDR:
            raise SystemExit(f"unexpected header in {src}: {reader.fieldnames}")
        rows = list(reader)
    if not rows:
        raise SystemExit(f"no rows in {src}")
    latest = max({r["fetched_at_pt"] for r in rows}, key=stamp_key)
    rows = [r for r in rows if r["fetched_at_pt"] == latest]
    if not latest.startswith(day):
        raise SystemExit(f"latest fetch {latest!r} is not on {day}")
    num = re.compile(r"^\d+(\.\d+)?$")
    for r in rows:
        for c in ("price_usd_per_gpu_hour", "price_usd_per_instance_hour"):
            v = (r.get(c) or "").strip()
            if v and not num.match(v):
                raise SystemExit(f"bad price {c}={v!r}")
        g = (r.get("gpu_count") or "").strip()
        if g and not g.isdigit():
            raise SystemExit(f"bad gpu_count {g!r}")
        if not r["source_url"].startswith("https://"):
            raise SystemExit("bad source_url")
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=HDR, lineterminator="\n", extrasaction="ignore")
    w.writeheader()
    for r in rows:
        w.writerow({k: r.get(k, "") for k in HDR})
    return buf.getvalue(), latest, len(rows)


def build_manifest(mtext: str, day: str, latest: str) -> str:
    m = json.loads(mtext)
    dates = sorted(set(m["dates"]) | {day})
    newest = dates[-1]
    lf = m["latest_fetch_pt"] if newest != day else latest
    new = {
        "schema_version": 1,
        "updated_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "latest_fetch_pt": lf,
        "dates": dates,
    }
    return json.dumps(new, indent=2) + "\n"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Publish one day's GPU snapshot per DATA.md.")
    ap.add_argument("day", nargs="?", help="Pacific date YYYY-MM-DD (default: today, Pacific)")
    ap.add_argument(
        "--in-dir",
        type=Path,
        default=DEFAULT_IN_DIR,
        help="directory holding gpu_prices_YYYY-MM-DD.csv (default: ./out, or $GPU_PRICES_OUT_DIR)",
    )
    ap.add_argument(
        "--repo",
        default=DEFAULT_REPO,
        help="target repository OWNER/REPO (default: rb365/gpu-price-index, or $GPU_PRICES_REPO)",
    )
    ap.add_argument("--dry-run", action="store_true", help="check and show what would be written; write nothing")
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    day = args.day or dt.datetime.now(ZoneInfo(ZONE)).strftime("%Y-%m-%d")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        raise SystemExit(f"bad date {day!r}; expected YYYY-MM-DD")
    repo = args.repo
    text, latest, n = build_snapshot(args.in_dir / f"gpu_prices_{day}.csv", day)

    # 1. The snapshot, first.
    path = f"data/snapshots/{day}.csv"
    old, sha = get(repo, path)
    if old == text:
        print("snapshot unchanged")
    elif args.dry_run:
        print(f"[dry-run] would {'correct' if sha else 'add'} {path} ({n} rows)")
    else:
        put(repo, path, text, f"data: {'correct' if sha else 'add'} snapshot {day}", sha)

    # 2. The manifest, second.
    mtext, msha = get(repo, "data/manifest.json")
    if mtext is None:
        raise SystemExit("data/manifest.json not found")
    out = build_manifest(mtext, day, latest)
    if args.dry_run:
        m = json.loads(out)
        print(
            f"[dry-run] would update data/manifest.json: dates={len(m['dates'])}, "
            f"latest_fetch_pt={m['latest_fetch_pt']!r}; no writes sent"
        )
        print(f"[dry-run] checked {day} ({n} rows, fetch {latest}) for {repo}")
        return 0
    try:
        put(repo, "data/manifest.json", out, "data: update manifest", msha)
    except SystemExit:
        mtext, msha = get(repo, "data/manifest.json")
        put(repo, "data/manifest.json", out, "data: update manifest", msha)
    print(f"published {day} ({n} rows, fetch {latest}); manifest dates={len(json.loads(out)['dates'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
