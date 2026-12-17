# Collector

Two small Python scripts that produce the daily data the site reads:

- `gpu_prices.py` fetches public GPU cloud rental prices and writes `gpu_prices_YYYY-MM-DD.csv`.
- `publish.py` uploads one day's file to this repository with the GitHub Contents API, following [DATA.md](../DATA.md).

Neither script needs an API key. `publish.py` uses the `gh` CLI's own login, which needs write access to the repository contents.

## Sources

All sources are public and unauthenticated. Prices are the providers' published list prices, in US dollars.

| Provider | Source | What is read |
| --- | --- | --- |
| Lambda | [lambda.com/instances](https://lambda.com/instances) | The on-demand pricing table (price per GPU-hour, vCPUs, RAM, VRAM). GPU count is inferred from the published vCPU configuration. |
| Nebius | [nebius.com/prices](https://nebius.com/prices) | The GPU highlight table: on-demand and preemptible price per GPU-hour. "Contact us" rows are left blank. |
| CoreWeave | [coreweave.com/pricing](https://www.coreweave.com/pricing) | The first (US) occurrence of each GPU block: on-demand instance price per hour, the listed per-GPU inference price, and the spot instance price (spot goes in `notes`). |
| Azure | [Retail Prices API](https://prices.azure.com/api/retail/prices?$filter=armSkuName%20eq%20'Standard_ND96isr_H100_v5'%20and%20armRegionName%20eq%20'eastus'%20and%20priceType%20eq%20'Consumption') | `Standard_ND96isr_H100_v5`, East US, Linux, Consumption: pay-as-you-go, spot and low priority. The instance price is divided by 8 GPUs. |
| AWS | [Vantage instances.json](https://instances.vantage.sh/instances.json) | Vantage's public compilation of AWS prices: us-east-1 Linux on-demand and spot average for `p5.48xlarge`, `p5en.48xlarge`, `p6-b200.48xlarge` and `p6-b300.48xlarge`, divided by 8 GPUs. |
| AWS (notes only) | [Spot Instance Advisor data](https://spot-bid-advisor.s3.amazonaws.com/spot-advisor-data.json) | Interruption-frequency data, copied into `notes`. It is not a price. |
| Oracle | [OCI public price list API](https://apexapps.oracle.com/pls/apex/cetools/api/v1/products/?currencyCode=USD) | JSON, no key. USD pay-as-you-go price per GPU-hour for the exact SKUs "Oracle Cloud Infrastructure - Compute - GPU - H100", "OCI - Compute - GPU - H200", "OCI - Compute - GPU - B200", "Oracle Cloud Infrastructure - Compute - GPU - B300", "OCI - Compute - GPU - GB200" and "OCI - Compute - GPU - GB300". The separate "H100T" SKU and the "NVIDIA AI Enterprise" software SKUs are excluded. Provider `Oracle`, SKU `Oracle Cloud <GPU>`, billing `pay-as-you-go list, per GPU-hour`. |
| RunPod | [RunPod public GraphQL](https://api.runpod.io/graphql) (POST, `Content-Type: application/json`) | JSON, no key. **Secure Cloud** on-demand price per GPU-hour (`securePrice`) for H100 SXM, H200 SXM, B200 and B300. Community Cloud prices are ignored. A `securePrice` of 0 means not offered and is left out (gap). Provider `RunPod`, billing `on-demand list, Secure Cloud, per GPU-hour`. `source_url` is the public page [runpod.io/pricing](https://www.runpod.io/pricing). |
| Crusoe | [crusoe.ai/cloud/pricing](https://www.crusoe.ai/cloud/pricing) | HTML. The "GPU instances pricing" block lists GPU names and on-demand prices per GPU-hour in two parallel lists, paired by position; if the two lists differ in length the source fails. H100, H200, B200, B300, GB200 and GB300 are recorded. GB200 and GB300 are "Contact sales", so their price is blank with the reason in `notes`. Provider `Crusoe`, billing `on-demand list, per GPU-hour`. |
| Vast.ai | [Vast.ai bundles API](https://console.vast.ai/api/v0/bundles/) | JSON, no key. One query per GPU (H100 SXM, H200, B200, B300, GB200, GB300) for rentable on-demand offers. The price is the **median** of offer `dph_total` divided by the offer's `num_gpus`, to 4 decimals. `dph_total` includes Vast.ai's default storage charge, which is small. Bid/interruptible offers are skipped. This is a marketplace median, not a list price, and offer counts are often small; the offer count is recorded in `notes` as `offer_count=N` and as "marketplace median of N rentable on-demand offers". Provider `Vast.ai`, billing `on-demand marketplace median, per GPU-hour`. A GPU with no offers gets no row. If some GPU queries fail, the GPUs that loaded are kept and the run exits with status 2. |

## Install

Python 3.9 or newer.

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r collector/requirements.txt
```

## Run the collector

From the repository root:

```bash
python collector/gpu_prices.py --out-dir ./out
```

This writes `out/gpu_prices_YYYY-MM-DD.csv` for today's Pacific date and appends the run to `out/gpu_prices_history.csv`. If a file for today already exists from an earlier fetch, its rows are copied into the history before it is overwritten.

Options and environment variables:

- `--out-dir DIR`: output directory. Default `./out`, or `$GPU_PRICES_OUT_DIR`.
- `$GPU_PRICES_USER_AGENT`: overrides the request User-Agent, which defaults to `gpu-price-index-collector/1.0 (+https://github.com/rb365/gpu-price-index)`.

Each request has a 30-second timeout (90 seconds for the large Vantage file). The script fetches each source once per run.

Exit status: `0` when every source succeeded, `2` when a source failed but a CSV was still written, `1` when no rows were collected.

The collector's CSV uses the Python `csv` module's default line endings (CRLF). `publish.py` converts them to LF, as DATA.md requires.

## Blanks and failed sources

- If a price is not listed (for example "Contact us" or "Contact sales"), the price cell is left empty and the reason is recorded in `notes`.
- Each source runs on its own with a request timeout, so one failing source does not stop the others.
- If a source fails to download or its page no longer parses, that source contributes no rows for that run and the error is printed to stderr. Its rows are simply absent for that day. Nothing is carried over from an earlier day, and nothing is interpolated.
- If the Spot Instance Advisor feed fails, the AWS rows are still written and `notes` records the advisor error.
- If an AWS instance type is missing from the Vantage file, a row with blank prices and billing `missing from Vantage snapshot` is written for it.

The Lambda, Nebius and CoreWeave readers parse HTML pages. They can break when a provider redesigns its pricing page; when that happens the source returns an error or no rows until the parser is updated. The Azure API and the two JSON feeds are more stable, but they can change format too.

## Publish a day

```bash
gh auth status   # must be logged in with contents write access to the repo
python collector/publish.py 2026-12-16 --in-dir ./out --repo rb365/gpu-price-index --dry-run
```

`--dry-run` reads the repository and runs every check, then prints what it would write without sending any write. Drop `--dry-run` to publish.

- The date defaults to today in Pacific time.
- `--in-dir` defaults to `./out`, or `$GPU_PRICES_OUT_DIR`.
- `--repo` defaults to `rb365/gpu-price-index`, or `$GPU_PRICES_REPO`.

What it does, in the order DATA.md requires:

1. Reads `gpu_prices_YYYY-MM-DD.csv`, keeps only the latest fetch of that day, and checks the header, prices, GPU counts and source URLs.
2. Writes `data/snapshots/YYYY-MM-DD.csv` (LF line endings).
3. Updates `data/manifest.json` with the new date, keeping every existing date.

The CSV is always written before the manifest, so the manifest never lists a date whose file is missing.

## Tests

Offline unit tests for the Oracle, RunPod, Crusoe and Vast.ai parsers use saved raw responses in `collector/tests/fixtures/`:

```bash
python -m unittest discover -s collector/tests -v
```

## Adding a source

Write a `fetch_<name>(fetched) -> list[dict]` function that returns rows built with `row(...)` and raises on failure, then add `("Name", fetch_<name>)` to `EXTRA_SOURCES`.
