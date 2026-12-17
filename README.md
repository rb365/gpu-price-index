# GPU Price Index

Daily on-demand and spot rental prices for cloud GPUs — H100, H200, B200, B300, and the rest of the collected lists — in US dollars per GPU-hour.

**Live site:** https://rb365.github.io/gpu-price-index/

The page is static. GitHub Pages serves this repository from the `main` branch, folder `/` (root). There is no build and no CDN. Fonts are the files in `assets/fonts/` (Newsreader and IBM Plex, SIL Open Font License).

## What it shows

- Today at a glance: the cheapest on-demand and spot price for H100, H200, B200, and B300, and the biggest moves since 1 day, 1 week, 1 month, or 3 months ago.
- Flagship quotes by provider and billing type. Every change names its direction and window and shows the earlier price and date, for example “▼ 9.9% cheaper than 1 month ago, was $3.8743 on 16 Nov”. A window older than the archive says so instead of showing a number.
- A chart per GPU and per provider. On-demand, spot, and low priority can be toggled. Hover, tap, drag, or use the arrow keys to read any day. Blank prices are gaps. Nothing is interpolated.
- The full latest snapshot, sortable and filterable, including smaller SKUs.

Prices are shown with every decimal the source published and are never rounded.

These are public list prices and published spot averages. They are not investment advice.

## Data

Each Pacific day is one CSV, plus a manifest the page fetches:

```text
data/manifest.json
data/snapshots/YYYY-MM-DD.csv
```

A daily job can publish a day with the GitHub Contents API only — no clone and no build. Filenames, columns, blank prices, multiple fetches, and the request order are specified in [DATA.md](DATA.md).

## Local preview

From the repository root:

```bash
python3 -m http.server 4173
```

Open http://127.0.0.1:4173/ . The archive is loaded with `fetch`, so opening `index.html` as a file will not work. Paths are relative and also work when the site is mounted at `/gpu-price-index/`.

## Tests

```bash
node --test tests/logic.test.mjs
```

No install. `package.json` only marks the ES modules those tests import. Archive checks pinned to specific prices read only the days through 16 December 2026, so new daily files do not break them.

## Share image

`og.png` is the 1200×630 link preview. It carries no prices so it never goes stale. Its source is `tools/og.html`: open it from the local preview at a 1200×630 viewport and save a screenshot over `og.png`.

## GitHub Pages

In the repository settings, set Pages to **Deploy from a branch**, branch **main**, folder **/ (root)**. Do not add a GitHub Actions workflow. The token used for the daily data update does not have the workflow scope.
