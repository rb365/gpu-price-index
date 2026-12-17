# GPU Price Index

Daily on-demand and spot rental prices for cloud GPUs — H100, H200, B200, B300, and the rest of the collected lists — in US dollars per GPU-hour.

**Live site:** https://rb365.github.io/gpu-price-index/

The page is static. GitHub Pages serves this repository from the `main` branch, folder `/` (root). There is no build and no CDN. Fonts are the files in `assets/fonts/` (IBM Plex on the page, Newsreader in the share image; SIL Open Font License). Light and dark follow the device setting.

## What it shows

One table, grouped by GPU (H100, H200, B200, B300). Each row is one provider’s flagship listing for that GPU and pricing type (on-demand, spot, spot average, low priority) with:

- today’s price in US dollars per GPU-hour, with every decimal the source published and never rounded;
- the change against 1 day, 1 week, or 1 month ago, written out with its direction and the earlier price and date, for example “▼ 2.8% cheaper than 1 week ago (was $3.5912 on 9 Dec)”. A missing day, row, or price says so instead of showing a number;
- a sparkline of that row’s daily price since the archive began. Blank or missing days are breaks; nothing is interpolated.

Tapping a row shows its SKU, region, source, all three changes, and a larger chart that can be read day by day. Smaller configurations and other GPUs are in the daily CSV files.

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
