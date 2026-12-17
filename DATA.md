# Daily data contract

A job outside this repository publishes each day’s prices with the GitHub Contents API only. It does not clone the repo, run a build, or add a GitHub Actions workflow.

The site loads `data/manifest.json`, then each listed snapshot. It never invents a price. A blank cell is a gap.

## Files

| Path | What it is |
| --- | --- |
| `data/snapshots/YYYY-MM-DD.csv` | One Pacific calendar day. Replace the whole file; do not append. |
| `data/manifest.json` | The dates that exist, the latest fetch stamp, and when the manifest was written. |

Do not edit `index.html`, `app.js`, `logic.js`, `styles.css`, or anything else in a routine update.

## Snapshot CSV

UTF-8, no BOM, LF line endings, and a trailing newline. RFC 4180 quoting: wrap a field in double quotes when it contains a comma, a quote, or a newline, and escape an inner quote as `""`.

Header, exactly, in this order:

```text
fetched_at_pt,provider,sku,gpu_count,billing,price_usd_per_gpu_hour,price_usd_per_instance_hour,source_url,notes
```

Every data row has those 9 fields.

| Column | Rule |
| --- | --- |
| `fetched_at_pt` | `YYYY-MM-DD HH:MM PST` or `YYYY-MM-DD HH:MM PDT`. PST is UTC−8, PDT is UTC−7. Every row in the file uses the same stamp. The date is the filename date. Use the Pacific date, not the UTC date. |
| `provider` | `AWS`, `Azure`, `CoreWeave`, `Lambda`, or `Nebius` for the original collectors, plus `Oracle`, `RunPod`, `Crusoe`, and `Vast.ai` once those sources are enabled. A new name is allowed; the site will show it. |
| `sku` | The provider’s product name. Do not rename a SKU across days or its history splits. |
| `gpu_count` | A non-negative integer, or empty when the source does not state a count. Do not write `0` for unknown. |
| `billing` | Free text. Keep the phrases below stable so a series stays one series. The site treats text containing `low-priority` or `low priority` as low priority, else text containing `spot` as spot, else on-demand. |
| `price_usd_per_gpu_hour` | A plain decimal (`6.88`, `3.4914`) or empty. No `$`, no thousands separator, no `N/A`, no `0` unless the source price is actually zero. Empty means not listed. Do not drop decimal places the source published. |
| `price_usd_per_instance_hour` | Same numeric rule, or empty when the source has no instance price. |
| `source_url` | `https` URL of the page or API the row came from. |
| `notes` | Optional context. The site does not parse notes as a price. A CoreWeave spot instance-hour that is not a per-GPU list price belongs here, not in a price column. |

Billing phrases in the current archive:

- `on-demand list, per GPU-hour`
- `on-demand list, instance-hour (US table, first occurrence)`
- `on-demand list, us-east-1 Linux (Vantage)`
- `spot average, us-east-1 Linux (Vantage)`
- `pay-as-you-go Consumption, East US, Linux`
- `spot Consumption, East US, Linux`
- `low-priority Consumption, East US, Linux`

Billing phrases added with the Oracle, RunPod, Crusoe, and Vast.ai sources:

- `pay-as-you-go list, per GPU-hour` (Oracle)
- `on-demand list, Secure Cloud, per GPU-hour` (RunPod Secure Cloud)
- `on-demand list, per GPU-hour` (Crusoe; also used by Lambda and Nebius)
- `on-demand marketplace median, per GPU-hour` (Vast.ai)

Vast.ai is a marketplace of independent hosts. Its price is the median across verified machines of the on-demand offer price per GPU, not a list price. `notes` records `offers=N; machines=M`.

Shape only — publish collected values, do not copy this sample over a real day:

```csv
fetched_at_pt,provider,sku,gpu_count,billing,price_usd_per_gpu_hour,price_usd_per_instance_hour,source_url,notes
2026-12-16 08:21 PST,AWS,p5.48xlarge (NVIDIA H100),8,"spot average, us-east-1 Linux (Vantage)",3.4914,27.931467,https://instances.vantage.sh/instances.json,GPU=8; model=NVIDIA H100
2026-12-16 08:21 PST,CoreWeave,NVIDIA HGX B300,,"on-demand list, instance-hour (US table, first occurrence)",,,https://www.coreweave.com/pricing,spot_instance_hour=43.2
```

The second row is a real pattern: contact-sales / not listed is an empty price, with the explanation in `notes`.

### One fetch per file

If you fetch twice on the same Pacific date, overwrite that day’s file with only the later fetch. Do not concatenate. The site, if it still sees more than one `fetched_at_pt`, keeps the later Pacific instant (PDT = UTC−7, PST = UTC−8) and ignores the earlier rows.

### What not to write

- Do not carry yesterday’s price into a hole.
- Do not interpolate.
- Do not write `contact sales`, `N/A`, or `null` in a price column.
- Do not add, remove, or reorder columns.

## Manifest

`data/manifest.json` is UTF-8, no BOM, two-space indent, trailing newline. The only keys are these, in this order:

```json
{
  "schema_version": 1,
  "updated_at": "2026-12-16T16:21:00Z",
  "latest_fetch_pt": "2026-12-16 08:21 PST",
  "dates": ["2026-11-15", "2026-11-16"]
}
```

The `dates` array above is abbreviated so it fits on a page. A real manifest lists every snapshot file. Never replace it with the sample.

| Field | Rule |
| --- | --- |
| `schema_version` | Integer `1`. Do not change it. |
| `updated_at` | UTC time you write the manifest, `YYYY-MM-DDTHH:MM:SSZ`. The seeded archive uses the latest fetch converted to UTC (`2026-12-16T16:21:00Z`). |
| `latest_fetch_pt` | The `fetched_at_pt` value inside the file for the maximum date in `dates`. Not necessarily the file you just wrote, if you corrected an older day. |
| `dates` | Sorted ascending, unique, `YYYY-MM-DD`. Exactly the set of files in `data/snapshots/`. Do not drop a date. |

The site reads `dates` and then fetches those files. A CSV that is not listed is invisible. A listed date with no file makes the page fail. Write the CSV first, then the manifest.

## Contents API

Repository: `rb365/gpu-price-index`.

Base: `https://api.github.com/repos/rb365/gpu-price-index/contents/`

Headers on every call:

- `Accept: application/vnd.github+json`
- `Authorization: Bearer <token with contents:write>`
- `X-GitHub-Api-Version: 2022-11-28`

The token is not stored in this repo.

### 1. Write the snapshot

`PUT /repos/rb365/gpu-price-index/contents/data/snapshots/YYYY-MM-DD.csv`

If the file already exists, `GET` it first and send its `sha`. On 404, omit `sha`.

```json
{
  "message": "data: add snapshot YYYY-MM-DD",
  "content": "<standard base64 of the raw UTF-8 file, no data: prefix>",
  "sha": "<required only when replacing>"
}
```

Use `data: correct snapshot YYYY-MM-DD` when you overwrite an existing day. `content` is the base64 of the entire file.

### 2. Update the manifest

`GET` `data/manifest.json` and keep its `sha`.

- Add the new date to `dates` if it is missing, then sort ascending and drop duplicates. Keep every existing date.
- Set `latest_fetch_pt` from the newest date’s file, not from an older backfill.
- Set `updated_at` to the current UTC time.
- Leave `schema_version` at `1`.

`PUT` the manifest with that `sha` and message `data: update manifest`.

On HTTP 409, `GET` the file again and retry that `PUT` once.

### Same-day re-fetch and backfill

A second fetch on a date already in `dates` overwrites that CSV, then bumps `updated_at`. `latest_fetch_pt` changes only when that date is the newest date.

An older missing day is the same two-step write. Insert its date in order. Do not move `latest_fetch_pt` backward.

## How the page reads the files

This is behavior, not something the job computes:

- Changes are `(latest − earlier) / earlier` against the snapshot exactly 1, 7, 30, or 90 calendar days before the latest date. A missing file, a missing row, or a blank price on either day leaves the change blank. The page does not use the nearest available day.
- Days between the first and last manifest date that have no file are gaps on every series.
- The flagship on the cards is one row per provider and billing type: it prefers an 8-GPU HGX SKU over a smaller size, PCIe, or an NVL72 rack. Other SKUs stay in the snapshot and can be charted with “All configurations.”
- Rows that share provider, SKU, GPU count, and billing are one series. The Lambda 1-GPU A6000 rows that differ only in `notes` stay separate.

## Check before upload

- Header matches exactly.
- One `fetched_at_pt` in the file, and its date equals the filename.
- Every price is empty or `^\d+(\.\d+)?$`.
- Every `gpu_count` is empty or `^\d+$`.
- `source_url` starts with `https://`.
- `dates` in the manifest matches the snapshot filenames after the write.
