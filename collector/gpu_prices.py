#!/usr/bin/env python3
"""Fetch public GPU cloud rental list prices and write a dated CSV.

Each run fetches five public, unauthenticated sources and writes one CSV per
Pacific calendar day, ``gpu_prices_YYYY-MM-DD.csv``, in the 9-column format
described in the repository's DATA.md. Every run is also appended to
``gpu_prices_history.csv`` in the same output directory (duplicate rows are
skipped). A same-day file from an earlier fetch is copied into the history
before it is overwritten.

Sources:
  Lambda      https://lambda.com/instances          (HTML pricing table)
  Nebius      https://nebius.com/prices             (HTML pricing table)
  CoreWeave   https://www.coreweave.com/pricing     (HTML pricing table)
  Azure       https://prices.azure.com/api/retail/prices (Retail Prices API)
  AWS         https://instances.vantage.sh/instances.json (Vantage's public
              compilation of AWS prices), plus AWS's public spot advisor feed
              https://spot-bid-advisor.s3.amazonaws.com/spot-advisor-data.json
              for the interruption-risk note.

If a source fails or its page no longer parses, it contributes no rows and the
error is printed to stderr; nothing is filled in from earlier runs and nothing
is interpolated. Exit status: 0 = all sources ok, 2 = some source failed but a
CSV was written, 1 = no rows at all.

No credentials are needed or used.

Usage:
    python collector/gpu_prices.py [--out-dir ./out]
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import os
import json
import re
import sys
import html as htmlmod
from pathlib import Path

import requests
from bs4 import BeautifulSoup

DEFAULT_OUT_DIR = Path(os.environ.get("GPU_PRICES_OUT_DIR", "out"))
# Identifying User-Agent for a once-a-day fetch of public pages.
UA = os.environ.get(
    "GPU_PRICES_USER_AGENT",
    "gpu-price-index-collector/1.0 (+https://github.com/rb365/gpu-price-index)",
)
TIMEOUT = 30  # seconds, per request (90 s for the large Vantage file)
VANTAGE_TIMEOUT = 90
ZONE = "America/Los_Angeles"


def now_pt() -> dt.datetime:
    try:
        from zoneinfo import ZoneInfo

        return dt.datetime.now(ZoneInfo(ZONE))
    except Exception:
        return dt.datetime.now()


def get(url: str) -> requests.Response:
    r = requests.get(
        url,
        headers={
            "User-Agent": UA,
            "Accept": "text/html,application/json,application/xhtml+xml;q=0.9,*/*;q=0.8",
        },
        timeout=TIMEOUT,
        allow_redirects=True,
    )
    r.raise_for_status()
    return r


def row(**kwargs) -> dict:
    base = {
        "fetched_at_pt": "",
        "provider": "",
        "sku": "",
        "gpu_count": "",
        "billing": "",
        "price_usd_per_gpu_hour": "",
        "price_usd_per_instance_hour": "",
        "source_url": "",
        "notes": "",
    }
    base.update(kwargs)
    return base


def parse_money(text: str):
    if not text:
        return None
    m = re.search(r"\$?\s*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)", text.replace(",", ""))
    if not m:
        return None
    try:
        return float(m.group(1))
    except ValueError:
        return None


def fetch_lambda(fetched: str) -> list[dict]:
    url = "https://lambda.com/instances"
    html = get(url).text
    soup = BeautifulSoup(html, "html.parser")
    rows = []
    for tr in soup.select("tr"):
        plan = tr.get("data-plan") or ""
        cells = {}
        for cell in tr.find_all(["td", "th"]):
            label = cell.get("data-label") or ""
            val = re.sub(r"\s+", " ", cell.get_text(" ", strip=True))
            if label:
                cells[label] = val
            elif not plan:
                plan = val
        price = parse_money(cells.get("PRICE/GPU/HR*") or cells.get("PRICE/GPU/HR") or "")
        if price is None:
            continue
        sku = plan or cells.get("Plan") or ""
        if not re.search(r"H100|H200|B200|B300|A100|GH200|A6000|A10|V100|RTX", sku, re.I):
            continue
        vcpus = cells.get("vCPUs") or ""
        # Heuristic GPU count from vCPU, matching Lambda's published configs.
        gpu_count = ""
        try:
            vc = int(vcpus)
            if "GH200" in sku:
                gpu_count = "1"
            elif vc >= 200:
                gpu_count = "8"
            elif vc >= 100:
                gpu_count = "4"
            elif vc >= 50:
                gpu_count = "2"
            elif vc:
                gpu_count = "1"
        except ValueError:
            pass
        inst = None
        if gpu_count:
            inst = round(price * int(gpu_count), 4)
        rows.append(
            row(
                fetched_at_pt=fetched,
                provider="Lambda",
                sku=sku,
                gpu_count=gpu_count,
                billing="on-demand list, per GPU-hour",
                price_usd_per_gpu_hour=f"{price:.2f}",
                price_usd_per_instance_hour="" if inst is None else f"{inst:.2f}",
                source_url=url,
                notes=f"vCPUs={vcpus}; RAM={cells.get('RAM','')}; VRAM/GPU={cells.get('VRAM/GPU','')}",
            )
        )
    if not rows:
        raise RuntimeError("Lambda: no pricing rows parsed from " + url)
    return rows


def fetch_nebius(fetched: str) -> list[dict]:
    url = "https://nebius.com/prices"
    html = get(url).text
    soup = BeautifulSoup(html, "html.parser")
    rows = []
    # Highlight table: Item, vCPUs, RAM, Preemptible, On-demand
    cells = [
        c.get_text(" ", strip=True)
        for c in soup.select(".pc-highlight-table-block__cell")
    ]
    # Fallback: raw <p> in those cells already included
    start = None
    for i, c in enumerate(cells):
        if c.startswith("NVIDIA") and start is None:
            # detect if previous cells are the header
            start = i
            break
    if start is None:
        # regex fallback on raw HTML
        texts = re.findall(
            r'pc-highlight-table-block__cell"[^>]*>\s*<div>\s*<p>(.*?)</p>',
            html,
            re.S,
        )
        cells = [re.sub(r"<[^>]+>", "", htmlmod.unescape(t)).strip() for t in texts]
        for i, c in enumerate(cells):
            if c.startswith("NVIDIA"):
                start = i
                break
    if start is None:
        raise RuntimeError("Nebius: GPU table not found on " + url)
    i = start
    while i + 4 < len(cells) and cells[i].startswith("NVIDIA"):
        sku, vcpu, ram, preempt, ondemand = cells[i : i + 5]
        price = parse_money(ondemand) if "contact" not in ondemand.lower() else None
        rows.append(
            row(
                fetched_at_pt=fetched,
                provider="Nebius",
                sku=sku,
                gpu_count="",
                billing="on-demand list, per GPU-hour",
                price_usd_per_gpu_hour="" if price is None else f"{price:.2f}",
                price_usd_per_instance_hour="",
                source_url=url,
                notes=f"vCPUs={vcpu}; RAM_GB={ram}; preemptible={preempt}; ondemand_raw={ondemand}",
            )
        )
        i += 5
    if not rows:
        raise RuntimeError("Nebius: no NVIDIA rows parsed from " + url)
    return rows


def fetch_coreweave(fetched: str) -> list[dict]:
    url = "https://www.coreweave.com/pricing"
    html = get(url).text
    # Visible table is repeated as "On-Demand Price: $X / Hour" after the SKU name.
    text = re.sub(r"<script[^>]*>.*?</script>", " ", html, flags=re.S | re.I)
    text = re.sub(r"<style[^>]*>.*?</style>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", "\n", text)
    text = htmlmod.unescape(text)
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines()]
    lines = [ln for ln in lines if ln]

    rows = []
    seen = set()
    i = 0
    while i < len(lines):
        ln = lines[i]
        if ln.startswith("NVIDIA ") and "On-Demand Price:" in lines[i : i + 15]:
            sku = ln
            # prefer the block that includes the dollar amount, skip "Contact sales" duplicates later
            block = lines[i : i + 20]
            od = sp = unit = gpu_count = None
            for j, b in enumerate(block):
                if b == "On-Demand Price:" and j + 1 < len(block):
                    od = parse_money(block[j + 1]) if block[j + 1].startswith("$") else None
                if b == "Spot Price:" and j + 1 < len(block):
                    if block[j + 1].startswith("$"):
                        sp = parse_money(block[j + 1])
                if b.startswith("Inference Single") and j + 1 < len(block) and block[j + 1].startswith("$"):
                    unit = parse_money(block[j + 1])
            # GPU count often appears as a lone integer just after the name in the compact table,
            # or as "N GPU Count" later. Use unit/od if both present.
            if od and unit and unit > 0:
                approx = round(od / unit)
                if approx in (1, 2, 4, 8):
                    gpu_count = str(approx)
            key = (sku, od, "US-first-table")
            if key in seen:
                i += 1
                continue
            # Only keep the first (typically US) occurrence of each SKU+price
            if any(r["sku"] == sku and r["billing"].startswith("on-demand") for r in rows):
                i += 1
                continue
            seen.add(key)
            notes = f"spot_instance_hour={sp if sp is not None else 'N/A'}"
            if unit is not None:
                notes += f"; listed_per_gpu={unit:.2f}"
            rows.append(
                row(
                    fetched_at_pt=fetched,
                    provider="CoreWeave",
                    sku=sku,
                    gpu_count=gpu_count or "",
                    billing="on-demand list, instance-hour (US table, first occurrence)",
                    price_usd_per_gpu_hour="" if unit is None else f"{unit:.2f}",
                    price_usd_per_instance_hour="" if od is None else f"{od:.2f}",
                    source_url=url,
                    notes=notes,
                )
            )
        i += 1
    if not rows:
        raise RuntimeError("CoreWeave: no on-demand GPU prices parsed from " + url)
    return rows


def fetch_azure_h100(fetched: str) -> list[dict]:
    # Public, unauthenticated Retail Prices API.
    url = (
        "https://prices.azure.com/api/retail/prices"
        "?$filter=armSkuName eq 'Standard_ND96isr_H100_v5'"
        " and armRegionName eq 'eastus'"
        " and priceType eq 'Consumption'"
    )
    data = get(url).json()
    rows = []
    for it in data.get("Items") or []:
        if "Windows" in (it.get("productName") or ""):
            continue
        sku_name = it.get("skuName") or ""
        price = it.get("retailPrice")
        if price is None:
            continue
        billing = "pay-as-you-go Consumption"
        if "Spot" in sku_name:
            billing = "spot Consumption"
        elif "Low Priority" in sku_name:
            billing = "low-priority Consumption"
        gpu_count = 8  # ND96isr_H100_v5 is an 8x H100 InfiniBand VM
        rows.append(
            row(
                fetched_at_pt=fetched,
                provider="Azure",
                sku=f"{it.get('armSkuName')} ({sku_name})",
                gpu_count=str(gpu_count),
                billing=billing + ", East US, Linux",
                price_usd_per_gpu_hour=f"{float(price)/gpu_count:.4f}",
                price_usd_per_instance_hour=f"{float(price):.6f}".rstrip("0").rstrip("."),
                source_url=url,
                notes=f"effectiveStartDate={it.get('effectiveStartDate')}; product={it.get('productName')}",
            )
        )
    if not rows:
        raise RuntimeError("Azure: no East US ND96isr_H100_v5 Consumption rows")
    return rows



def fetch_aws_vantage(fetched: str) -> list[dict]:
    """Current AWS on-demand and spot averages from Vantage; advisor risk in notes.

    Official historical spot ($/hr) needs AWS credentials we do not have.
    Vantage compiles public AWS prices. We record us-east-1 Linux for the
    8-GPU Hopper/Blackwell SKUs, per GPU-hour (instance price / 8).
    """
    url = "https://instances.vantage.sh/instances.json"
    wanted = {
        "p5.48xlarge": ("NVIDIA H100", 8),
        "p5en.48xlarge": ("NVIDIA H200", 8),
        "p6-b200.48xlarge": ("NVIDIA B200", 8),
        "p6-b300.48xlarge": ("NVIDIA B300", 8),
    }
    region = "us-east-1"
    r = requests.get(
        url,
        headers={"User-Agent": UA, "Accept": "application/json"},
        timeout=VANTAGE_TIMEOUT,
        allow_redirects=True,
    )
    r.raise_for_status()
    data = r.json()
    if not isinstance(data, list):
        raise RuntimeError("AWS/Vantage: unexpected instances.json shape")

    advisor: dict = {}
    advisor_url = "https://spot-bid-advisor.s3.amazonaws.com/spot-advisor-data.json"
    try:
        adv = requests.get(
            advisor_url,
            headers={"User-Agent": UA, "Accept": "application/json"},
            timeout=TIMEOUT,
            allow_redirects=True,
        )
        adv.raise_for_status()
        advisor = adv.json()
    except Exception as e:
        advisor = {"_error": str(e)}

    def advisor_note(instance_type: str) -> str:
        if advisor.get("_error"):
            return f"spot_advisor_error={advisor['_error']}"
        sa = advisor.get("spot_advisor") or advisor.get("spotAdvisor") or advisor
        node = None
        if isinstance(sa, dict):
            for key in (region, "US East (N. Virginia)", "us-east-1"):
                if key in sa and isinstance(sa[key], dict):
                    linux = sa[key].get("Linux") or sa[key].get("linux") or sa[key]
                    if isinstance(linux, dict) and instance_type in linux:
                        node = linux[instance_type]
                        break
            if node is None:
                linux = sa.get("Linux") or sa.get("linux")
                if isinstance(linux, dict):
                    if instance_type in linux:
                        node = linux[instance_type]
                    elif isinstance(linux.get(region), dict) and instance_type in linux[region]:
                        node = linux[region][instance_type]
        if not node:
            return "spot_advisor=not found for us-east-1 Linux"
        return f"spot_advisor={node}"

    found = {}
    for inst in data:
        itype = inst.get("instance_type") or inst.get("instanceType") or ""
        if itype in wanted:
            found[itype] = inst

    missing = [k for k in wanted if k not in found]
    rows = []
    for itype, (model, gpus) in wanted.items():
        inst = found.get(itype)
        if not inst:
            continue
        pricing = (inst.get("pricing") or {}).get(region) or {}
        linux = pricing.get("linux") or pricing.get("Linux") or {}
        od = linux.get("ondemand")
        spot_avg = linux.get("spot_avg")
        spot_min = linux.get("spot_min")
        spot_max = linux.get("spot_max")

        def per_gpu(val):
            if val in (None, ""):
                return ""
            try:
                return f"{float(val) / gpus:.4f}"
            except (TypeError, ValueError):
                return ""

        def money(val):
            if val in (None, ""):
                return ""
            try:
                return f"{float(val):.6f}".rstrip("0").rstrip(".")
            except (TypeError, ValueError):
                return str(val)

        notes_base = (
            f"GPU={inst.get('GPU', gpus)}; model={model}; "
            f"us-east-1 linux spot_min={spot_min} spot_max={spot_max}; "
            f"{advisor_note(itype)}"
        )
        if od not in (None, ""):
            rows.append(
                row(
                    fetched_at_pt=fetched,
                    provider="AWS",
                    sku=f"{itype} ({model})",
                    gpu_count=str(gpus),
                    billing="on-demand list, us-east-1 Linux (Vantage)",
                    price_usd_per_gpu_hour=per_gpu(od),
                    price_usd_per_instance_hour=money(od),
                    source_url=url,
                    notes=notes_base,
                )
            )
        if spot_avg not in (None, ""):
            rows.append(
                row(
                    fetched_at_pt=fetched,
                    provider="AWS",
                    sku=f"{itype} ({model})",
                    gpu_count=str(gpus),
                    billing="spot average, us-east-1 Linux (Vantage)",
                    price_usd_per_gpu_hour=per_gpu(spot_avg),
                    price_usd_per_instance_hour=money(spot_avg),
                    source_url=url,
                    notes=notes_base,
                )
            )

    if not rows:
        raise RuntimeError(
            "AWS/Vantage: no us-east-1 Linux prices for "
            + ", ".join(wanted)
            + (f"; missing types: {missing}" if missing else "")
        )
    if missing:
        for itype in missing:
            rows.append(
                row(
                    fetched_at_pt=fetched,
                    provider="AWS",
                    sku=itype,
                    gpu_count=str(wanted[itype][1]),
                    billing="missing from Vantage snapshot",
                    price_usd_per_gpu_hour="",
                    price_usd_per_instance_hour="",
                    source_url=url,
                    notes=f"instance type not in instances.json; model={wanted[itype][0]}",
                )
            )
    return rows


def ingest_csv_into_history(csv_path: Path, hist_path: Path) -> int:
    """Append rows from a dated CSV into the running history, skipping dupes."""
    if not csv_path.exists():
        return 0
    fields = [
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
    existing = set()
    hist_rows = []
    if hist_path.exists():
        with hist_path.open(newline="") as f:
            for rec in csv.DictReader(f):
                hist_rows.append(rec)
                existing.add(
                    (
                        rec.get("fetched_at_pt"),
                        rec.get("provider"),
                        rec.get("sku"),
                        rec.get("gpu_count"),
                        rec.get("billing"),
                    )
                )
    added = 0
    with csv_path.open(newline="") as f:
        for rec in csv.DictReader(f):
            key = (
                rec.get("fetched_at_pt"),
                rec.get("provider"),
                rec.get("sku"),
                rec.get("gpu_count"),
                rec.get("billing"),
            )
            if key in existing:
                continue
            hist_rows.append({k: rec.get(k, "") for k in fields})
            existing.add(key)
            added += 1
    if added:
        with hist_path.open("w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=fields)
            w.writeheader()
            w.writerows(hist_rows)
    return added


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(
        description="Fetch public GPU cloud rental prices into a dated CSV."
    )
    ap.add_argument(
        "--out-dir",
        type=Path,
        default=DEFAULT_OUT_DIR,
        help="directory for gpu_prices_YYYY-MM-DD.csv and gpu_prices_history.csv "
        "(default: ./out, or $GPU_PRICES_OUT_DIR)",
    )
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    out_dir = parse_args(argv).out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    ts = now_pt()
    fetched = ts.strftime("%Y-%m-%d %H:%M %Z") or ts.strftime("%Y-%m-%d %H:%M")
    day = ts.strftime("%Y-%m-%d")
    out_csv = out_dir / f"gpu_prices_{day}.csv"

    hist_csv = out_dir / "gpu_prices_history.csv"
    # Keep a prior same-day snapshot in history before we overwrite today's file.
    prior_added = ingest_csv_into_history(out_csv, hist_csv)
    if prior_added:
        print(f"Archived {prior_added} prior-row(s) from {out_csv.name} into history")

    all_rows: list[dict] = []
    errors = []
    for name, fn in [
        ("Lambda", fetch_lambda),
        ("Nebius", fetch_nebius),
        ("CoreWeave", fetch_coreweave),
        ("Azure", fetch_azure_h100),
        ("AWS", fetch_aws_vantage),
    ]:
        try:
            part = fn(fetched)
            print(f"{name}: {len(part)} rows")
            all_rows.extend(part)
        except Exception as e:
            errors.append(f"{name}: {e}")
            print(f"{name}: ERROR {e}", file=sys.stderr)

    if not all_rows:
        print("No rows fetched.", file=sys.stderr)
        return 1

    fields = list(all_rows[0].keys())
    with out_csv.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        w.writerows(all_rows)
    print(f"Wrote {len(all_rows)} rows to {out_csv}")
    hist_added = ingest_csv_into_history(out_csv, hist_csv)
    print(f"Appended {hist_added} row(s) to {hist_csv}")
    if errors:
        print("Errors:\n  " + "\n  ".join(errors), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
