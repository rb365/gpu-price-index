# GPU Price Index

Daily on-demand and spot rental prices for cloud GPUs — H100, H200, B200, B300, and the rest of the collected lists — in US dollars per GPU-hour.

**Live site:** https://rb365.github.io/gpu-price-index/

The page is static. GitHub Pages serves this repository from the `main` branch, folder `/` (root). There is no build and no CDN. Fonts are the files in `assets/fonts/` (Newsreader and IBM Plex, SIL Open Font License).

## What it shows

- Flagship quotes for H100, H200, B200, and B300 by provider and billing type, with the change over 1 day, 7 days, 30 days, and 90 days.
- A chart per GPU and per provider. On-demand, spot, and low priority can be toggled. Blank prices are gaps. Nothing is interpolated.
- The full latest snapshot, sortable, including smaller SKUs.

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

No install. `package.json` only marks the ES modules those tests import.

## GitHub Pages

In the repository settings, set Pages to **Deploy from a branch**, branch **main**, folder **/ (root)**. Do not add a GitHub Actions workflow. The token used for the daily data update does not have the workflow scope.
