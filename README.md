# GPU Price Index

Daily on-demand and spot rental prices for cloud GPUs — H100, H200, B200, B300, and the rest of the collected lists — in US dollars per GPU-hour.

**Live site:** https://rb365.github.io/gpu-price-index/

The page is static. GitHub Pages serves this repository from the `main` branch, folder `/` (root). There is no build and no CDN. Fonts are the files in `assets/fonts/` (IBM Plex on the page, Newsreader in the share image; SIL Open Font License). Light and dark follow the device setting.

## What it shows

One table, grouped by GPU (H100, H200, B200, B300). Each row is one provider’s flagship listing for that GPU and pricing type (on-demand, spot, spot average, low priority) with:

- today’s price in US dollars per GPU-hour, with every decimal the source published and never rounded;
- the change against 1 day, 1 week, 1 month (the default), 3 months, 6 months, or 1 year ago, written out with its direction and the earlier price and date, for example “▼ 2.8% cheaper than 1 week ago (was $3.5912 on 9 Dec)”. A missing day, row, or price says so instead of showing a number. Windows that reach back before the archive starts stay greyed out until the archive is old enough;
- or the change against any day picked from the calendar button (`?vs=2026-11-30`). A day without a snapshot compares with the nearest earlier one and says so, for example “▼ 7.1% cheaper than 30 Nov, the nearest snapshot to 1 Dec (was $3.7573)”;
- a sparkline of that row’s daily price since the archive began. Blank or missing days are breaks; nothing is interpolated.

Each GPU heading shows the average of that GPU’s rows priced today (“avg of 8 quotes”), its change against the same window, and a small chart of the average. The change only averages rows priced on both days, and says “same 3 quotes” with both averages when that is fewer than today’s rows. The heading chart is a same-quotes index anchored to today’s average: each day moves only by the rows priced on both that day and the next, so a new source joins without a jump. Days that share no priced row are gaps. A row whose source was added after the compared day reads “New source, first priced 16 Dec”. Headings stay visible when a group is folded.

Tapping a heading folds its rows; chips at the top show only the chosen GPUs (`?gpu=H100,B300`). Both are remembered in the browser’s local storage. Tapping a row shows its SKU, region, source, all three changes, and a larger chart that can be read day by day. Smaller configurations and other GPUs are in the daily CSV files.

These are public list prices and published spot averages. They are not investment advice.

## Data

Each Pacific day is one CSV, plus a manifest the page fetches:

```text
data/manifest.json
data/snapshots/YYYY-MM-DD.csv
```

A daily job can publish a day with the GitHub Contents API only — no clone and no build. Filenames, columns, blank prices, multiple fetches, and the request order are specified in [DATA.md](DATA.md).

## How the data is collected

The [`collector/`](collector/README.md) folder holds the scripts that gather the daily prices: `gpu_prices.py` reads the public pricing pages and APIs of Lambda, Nebius, CoreWeave and Azure, and AWS prices from Vantage's public instance list, and writes one CSV per Pacific day. `publish.py` uploads that file and the manifest with the GitHub Contents API, CSV first, as described in [DATA.md](DATA.md). Missing prices and failed sources stay blank; nothing is interpolated.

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
