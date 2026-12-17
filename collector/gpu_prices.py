#!/usr/bin/env python3
"""Fetch public GPU cloud rental list prices and write a dated CSV.

Each run fetches nine public, unauthenticated sources and writes one CSV per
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
  Oracle      https://apexapps.oracle.com/pls/apex/cetools/api/v1/products/ (JSON price list)
  RunPod      https://api.runpod.io/graphql           (Secure Cloud, JSON)
  Crusoe      https://www.crusoe.ai/cloud/pricing     (HTML pricing block)
  Vast.ai     https://console.vast.ai/api/v0/bundles/ (marketplace median, JSON)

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
import statistics
import urllib.parse
import sys
import html as htmlmod
from decimal import Decimal, InvalidOperation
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


# ---------------------------------------------------------------------------
# Additional sources (added Dec 2026): Oracle Cloud, RunPod Secure Cloud,
# Crusoe, Vast.ai. All public and unauthenticated. Each request uses TIMEOUT.
# To add another source, write a fetch_<name>(fetched) -> list[dict] function
# that raises on failure, and add ("Name", fetch_<name>) to SOURCES.
# ---------------------------------------------------------------------------


class PartialSourceError(RuntimeError):
    """A source loaded some rows, but something was missing or failed.

    main() keeps ``rows`` and exits with status 2.
    """

    def __init__(self, message: str, rows: list):
        super().__init__(message)
        self.rows = rows


def _fmt_price(value) -> str:
    """Format a published price without dropping decimals, with at least 2 places."""
    d = Decimal(str(value))
    text = format(d, "f")
    if "." not in text:
        return text + ".00"
    whole, frac = text.split(".", 1)
    frac = frac.rstrip("0")
    if len(frac) < 2:
        frac = frac.ljust(2, "0")
    return f"{whole}.{frac}"


def _missing_targets(source: str, rows: list[dict], expected: list[str], present: set) -> list[dict]:
    """Raise when a target SKU is absent: PartialSourceError if some rows exist."""
    missing = [s for s in expected if s not in present]
    if not missing:
        return rows
    msg = f"{source}: target SKU(s) missing: " + ", ".join(missing)
    if not rows:
        raise RuntimeError(msg)
    raise PartialSourceError(msg, rows)


def fetch_oracle(fetched: str) -> list[dict]:
    """Oracle Cloud (OCI) public price list API, USD pay-as-you-go, per GPU-hour."""
    url = "https://apexapps.oracle.com/pls/apex/cetools/api/v1/products/?currencyCode=USD"
    data = get(url).json()
    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise RuntimeError("Oracle: unexpected price list shape")
    # Exact display names. Excludes "H100T" and the "NVIDIA AI Enterprise" software SKUs.
    wanted = [
        ("H100", "Oracle Cloud Infrastructure - Compute - GPU - H100"),
        ("H200", "OCI - Compute - GPU - H200"),
        ("B200", "OCI - Compute - GPU - B200"),
        ("B300", "Oracle Cloud Infrastructure - Compute - GPU - B300"),
        ("GB200", "OCI - Compute - GPU - GB200"),
        ("GB300", "OCI - Compute - GPU - GB300"),
    ]
    by_name: dict = {}
    for it in items:
        if isinstance(it, dict):
            by_name.setdefault((it.get("displayName") or "").strip(), []).append(it)
    rows = []
    present = set()
    for gpu, name in wanted:
        found = []  # (partNumber, Decimal price)
        for it in by_name.get(name) or []:
            if (it.get("metricName") or "") != "GPU Per Hour":
                continue
            for loc in it.get("currencyCodeLocalizations") or []:
                if not isinstance(loc, dict) or loc.get("currencyCode") != "USD":
                    continue
                for p in loc.get("prices") or []:
                    if isinstance(p, dict) and p.get("model") == "PAY_AS_YOU_GO" and p.get("value") is not None:
                        try:
                            found.append((it.get("partNumber") or "", Decimal(str(p["value"]))))
                        except InvalidOperation:
                            raise RuntimeError(f"Oracle: unparseable price for {name}: {p['value']!r}")
        sku = f"Oracle Cloud {gpu}"
        if not found:
            continue  # not listed: gap (reported as a missing target below)
        if len({price for _, price in found}) > 1:
            raise RuntimeError(
                f"Oracle: conflicting duplicate entries for {name!r}: "
                + ", ".join(f"{part}={price}" for part, price in found)
            )
        part, price = found[0]
        if price <= 0:
            continue
        present.add(sku)
        rows.append(
            row(
                fetched_at_pt=fetched,
                provider="Oracle",
                sku=sku,
                gpu_count="",
                billing="pay-as-you-go list, per GPU-hour",
                price_usd_per_gpu_hour=_fmt_price(price),
                price_usd_per_instance_hour="",
                source_url=url,
                notes=f"partNumber={part}; displayName={name}; api_lastUpdated={data.get('lastUpdated')}",
            )
        )
    return _missing_targets("Oracle", rows, [f"Oracle Cloud {g}" for g, _ in wanted], present)


RUNPOD_GQL = "https://api.runpod.io/graphql"
RUNPOD_QUERY = "query { gpuTypes { id memoryInGb secureCloud securePrice } }"


def fetch_runpod(fetched: str) -> list[dict]:
    """RunPod Secure Cloud on-demand list price per GPU-hour (public GraphQL, no key)."""
    r = requests.post(
        RUNPOD_GQL,
        json={"query": RUNPOD_QUERY},
        headers={"User-Agent": UA, "Content-Type": "application/json", "Accept": "application/json"},
        timeout=TIMEOUT,
    )
    r.raise_for_status()
    data = r.json()
    if not isinstance(data, dict):
        raise RuntimeError("RunPod: unexpected GraphQL shape")
    if data.get("errors"):
        raise RuntimeError(f"RunPod: GraphQL errors {data['errors']}")
    gpus = (data.get("data") or {}).get("gpuTypes")
    if not isinstance(gpus, list):
        raise RuntimeError("RunPod: unexpected GraphQL shape")
    by_id = {g.get("id"): g for g in gpus if isinstance(g, dict)}
    # RunPod id -> our stable SKU label. Secure Cloud only; Community Cloud is not shown.
    wanted = [
        ("NVIDIA H100 80GB HBM3", "NVIDIA H100 SXM"),
        ("NVIDIA H200", "NVIDIA H200 SXM"),
        ("NVIDIA B200", "NVIDIA B200"),
        ("NVIDIA B300 SXM6 AC", "NVIDIA B300"),
    ]
    rows = []
    present = set()
    skipped = []
    for rid, sku in wanted:
        g = by_id.get(rid)
        if not g:
            continue
        if g.get("secureCloud") is not True:
            skipped.append(f"{sku} (secureCloud={g.get('secureCloud')!r})")
            continue
        p = g.get("securePrice")
        if p is None:
            continue
        try:
            price = Decimal(str(p))
        except InvalidOperation:
            continue
        if price <= 0:  # 0 means not offered
            continue
        present.add(sku)
        rows.append(
            row(
                fetched_at_pt=fetched,
                provider="RunPod",
                sku=sku,
                gpu_count="",
                billing="on-demand list, Secure Cloud, per GPU-hour",
                price_usd_per_gpu_hour=_fmt_price(price),
                price_usd_per_instance_hour="",
                source_url="https://www.runpod.io/pricing",
                notes=f"runpod_id={rid}; memory_GB={g.get('memoryInGb')}; secureCloud=true; via {RUNPOD_GQL} (Secure Cloud on-demand)",
            )
        )
    if skipped:
        print("RunPod: skipped, not in Secure Cloud: " + ", ".join(skipped), file=sys.stderr)
    return _missing_targets("RunPod", rows, [s for _, s in wanted], present)


def _crusoe_item_ids(el) -> set:
    """Webflow CMS itemIds referenced by an element or its descendants."""
    ids = set()
    nodes = [el] + el.find_all(attrs={"data-wf-cms-context": True})
    for node in nodes:
        raw = node.get("data-wf-cms-context") if hasattr(node, "get") else None
        if not raw:
            continue
        try:
            ctx = json.loads(urllib.parse.unquote(raw))
        except (ValueError, TypeError):
            continue
        for c in ctx if isinstance(ctx, list) else []:
            if isinstance(c, dict) and c.get("itemId"):
                ids.add(c["itemId"])
    return ids


def _crusoe_sort_key(el):
    """Sort key used by Crusoe's page script: items with data-sort-order first
    (numeric ascending), then items without, alphabetical by data-sort-name."""
    raw = (el.get("data-sort-order") or "").strip()
    try:
        order = float(raw)
    except ValueError:
        order = None
    return (order is None, order if order is not None else 0.0, (el.get("data-sort-name") or "").strip())


CRUSOE_WANTED = [
    # data-sort-name, expected form-factor tag, our SKU label
    ("NVIDIA H100", "HGX", "NVIDIA H100 HGX"),
    ("NVIDIA H200", "HGX", "NVIDIA H200 HGX"),
    ("NVIDIA B200", "HGX", "NVIDIA B200 HGX"),
    ("NVIDIA B300", "HGX", "NVIDIA B300 HGX"),
    ("NVIDIA GB200", "NVL72", "NVIDIA GB200 NVL72"),
    ("NVIDIA GB300", "NVL72", "NVIDIA GB300 NVL72"),
]


def fetch_crusoe(fetched: str) -> list[dict]:
    """Crusoe GPU instances on-demand price per GPU-hour, from the pricing page HTML."""
    url = "https://www.crusoe.ai/cloud/pricing"
    soup = BeautifulSoup(get(url).text, "html.parser")
    heading = soup.find(
        lambda t: t.name in ("h1", "h2", "h3", "h4")
        and re.sub(r"\s+", " ", t.get_text(" ", strip=True)).lower() == "gpu instances pricing"
    )
    if heading is None:
        raise RuntimeError('Crusoe: "GPU instances pricing" section not found on ' + url)
    block = None
    for cand in heading.find_all_next(class_="pricing-item"):
        lists = cand.select(".w-dyn-items")
        if any(l.select("[data-sort-name]") for l in lists) and any(l.select(".gpu-row") for l in lists):
            block = cand
            break
    if block is None:
        raise RuntimeError("Crusoe: GPU pricing block not found after 'GPU instances pricing' on " + url)
    container = block.parent.parent if block.parent is not None else None
    header = container.select_one(".pricing-table-heading") if container is not None else None
    header_cols = (
        [re.sub(r"\s+", " ", h.get_text(" ", strip=True)) for h in header.find_all(recursive=False)]
        if header is not None
        else []
    )
    if len(header_cols) < 2 or header_cols[1].lower() != "on-demand":
        raise RuntimeError(f"Crusoe: expected an 'On-demand' price column, found header {header_cols!r}")
    lists = block.select(".w-dyn-items")
    name_list = next(l for l in lists if l.select("[data-sort-name]"))
    price_list = next(l for l in lists if l.select(".gpu-row"))
    names = name_list.find_all(recursive=False)
    prices = price_list.select(".gpu-row")
    if not names or not prices:
        raise RuntimeError("Crusoe: GPU pricing block is empty on " + url)
    if len(names) != len(prices):
        raise RuntimeError(
            f"Crusoe: {len(names)} GPU names but {len(prices)} price cells; layout changed"
        )
    # The page script re-sorts lists that carry sort attributes; the price list has none.
    if any(p.has_attr("data-sort-order") or p.has_attr("data-sort-name") for p in prices):
        raise RuntimeError("Crusoe: price list now carries sort attributes; pairing may change")
    names = sorted(names, key=_crusoe_sort_key)

    rows = []
    present = set()
    for n, p in zip(names, prices):
        name = (n.get("data-sort-name") or "").strip()
        targets = [w for w in CRUSOE_WANTED if w[0] == name]
        if not targets:
            continue
        tags = [t.get_text(" ", strip=True) for t in n.select(".pricing-tag")]
        match = [w for w in targets if w[1] in tags]
        if not match:
            continue  # same GPU name, different form factor (e.g. PCIe)
        _, _, sku = match[0]
        if sku in present:
            raise RuntimeError(f"Crusoe: {sku} listed twice")
        n_ids, p_ids = _crusoe_item_ids(n), _crusoe_item_ids(p)
        if n_ids and p_ids and not (n_ids & p_ids):
            raise RuntimeError(
                f"Crusoe: CMS item mismatch for {sku}: name {sorted(n_ids)} vs price {sorted(p_ids)}"
            )
        raw = re.sub(r"\s+", " ", p.get_text(" ", strip=True))
        if "contact" in raw.lower():
            price_text = ""
        else:
            m = re.fullmatch(r"\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*/?\s*GPU-hr", raw)
            if not m:
                raise RuntimeError(f"Crusoe: unexpected price cell for {sku}: {raw!r}")
            price_text = _fmt_price(Decimal(m.group(1).replace(",", "")))
        present.add(sku)
        label = " ".join([name] + [t for t in tags if t])
        rows.append(
            row(
                fetched_at_pt=fetched,
                provider="Crusoe",
                sku=sku,
                gpu_count="",
                billing="on-demand list, per GPU-hour",
                price_usd_per_gpu_hour=price_text,
                price_usd_per_instance_hour="",
                source_url=url,
                notes=f"page_name={label}; on-demand_raw={raw}"
                + ("" if price_text else "; price not listed (blank)"),
            )
        )
    if rows and all(r["price_usd_per_gpu_hour"] == "" for r in rows):
        raise RuntimeError("Crusoe: target GPUs found but none had a price; layout may have changed")
    return _missing_targets("Crusoe", rows, [w[2] for w in CRUSOE_WANTED], present)


VAST_BUNDLES = "https://console.vast.ai/api/v0/bundles/"
VAST_GPUS = [
    ("H100 SXM", "NVIDIA H100 SXM"),
    ("H200", "NVIDIA H200"),
    ("B200", "NVIDIA B200"),
    ("B300", "NVIDIA B300"),
    ("GB200", "NVIDIA GB200"),
    ("GB300", "NVIDIA GB300"),
]
VAST_SERVER_CAP = 64  # the API returns at most 64 offers and still says truncated=false


def vast_query(gpu_name: str) -> dict:
    return {
        "gpu_name": {"eq": gpu_name},
        "rentable": {"eq": True},
        "verified": {"eq": True},
        "type": "on-demand",
        "order": [["dph_total", "asc"]],
        "limit": 200,
    }


def fetch_vast(fetched: str) -> list[dict]:
    """Vast.ai marketplace median of verified, rentable, on-demand offers, per GPU-hour.

    Vast.ai is a marketplace of independent hosts, so this is a median, not a
    list price. Only verified hosts are used. One machine can appear as several
    offers (1x, 2x, 4x, 8x slices); offers are collapsed by machine_id, keeping
    the lowest per-GPU price, and the median is taken across machines.
    notes records "offers=N; machines=M". A GPU with no qualifying offers gets
    no row (gap).
    """
    rows = []
    present = set()
    failures = []
    for gpu_name, sku in VAST_GPUS:
        url = VAST_BUNDLES + "?q=" + urllib.parse.quote(json.dumps(vast_query(gpu_name)))
        try:
            data = get(url).json()
            offers = data.get("offers") if isinstance(data, dict) else None
            if not isinstance(offers, list):
                raise RuntimeError("unexpected response shape")
        except Exception as e:
            failures.append(f"{gpu_name}: {e}")
            continue
        kept = 0
        by_machine: dict = {}
        for idx, o in enumerate(offers):
            if not isinstance(o, dict) or o.get("gpu_name") != gpu_name:
                continue
            if o.get("is_bid"):
                continue  # interruptible/bid offer, not on-demand
            if o.get("rentable") is False:
                continue
            if o.get("verification") != "verified":
                continue  # drops unverified and deverified hosts
            try:
                n = int(o.get("num_gpus") or 0)
                total = Decimal(str(o.get("dph_total")))
            except (TypeError, ValueError, InvalidOperation):
                continue
            if n <= 0 or total <= 0:
                continue
            kept += 1
            key = o.get("machine_id")
            if key is None:
                key = ("offer", o.get("id", idx))
            per_gpu = total / n
            if key not in by_machine or per_gpu < by_machine[key]:
                by_machine[key] = per_gpu
        if not by_machine:
            continue  # no qualifying offers: gap
        per_machine = sorted(by_machine.values())
        med = statistics.median(per_machine)
        notes = (
            f"marketplace median per machine, verified rentable on-demand offers; "
            f"offers={kept}; machines={len(per_machine)}; "
            f"per-GPU price = offer dph_total / num_gpus (dph_total includes default storage); "
            f"min={min(per_machine):.4f}; max={max(per_machine):.4f}"
        )
        if len(offers) >= VAST_SERVER_CAP:
            notes += f"; possible cap: {len(offers)} offers returned (server returns at most {VAST_SERVER_CAP})"
        if data.get("truncated"):
            notes += "; truncated=true"
        present.add(sku)
        rows.append(
            row(
                fetched_at_pt=fetched,
                provider="Vast.ai",
                sku=sku,
                gpu_count="",
                billing="on-demand marketplace median, per GPU-hour",
                price_usd_per_gpu_hour=f"{med:.4f}",
                price_usd_per_instance_hour="",
                source_url=url,
                notes=notes,
            )
        )
    expected = [s for _, s in VAST_GPUS]
    if failures:
        failed_note = "; ".join(failures)
        if len(failures) == len(VAST_GPUS):
            raise RuntimeError("Vast.ai: all queries failed: " + failed_note)
        missing = [s for s in expected if s not in present]
        msg = "Vast.ai: partial failure: " + failed_note
        if missing:
            msg += "; no row for: " + ", ".join(missing)
        raise PartialSourceError(msg, rows)
    return _missing_targets("Vast.ai", rows, expected, present)


# Every source, in output order. To add a source, append ("Name", fetch_<name>).
SOURCES = [
    ("Lambda", fetch_lambda),
    ("Nebius", fetch_nebius),
    ("CoreWeave", fetch_coreweave),
    ("Azure", fetch_azure_h100),
    ("AWS", fetch_aws_vantage),
    ("Oracle", fetch_oracle),
    ("RunPod", fetch_runpod),
    ("Crusoe", fetch_crusoe),
    ("Vast.ai", fetch_vast),
]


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
    for name, fn in SOURCES:
        try:
            part = fn(fetched)
            print(f"{name}: {len(part)} rows")
            all_rows.extend(part)
        except PartialSourceError as e:
            all_rows.extend(e.rows)
            errors.append(f"{name}: {e}")
            print(f"{name}: {len(e.rows)} rows, PARTIAL ERROR {e}", file=sys.stderr)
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
