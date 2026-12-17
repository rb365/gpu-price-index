import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  WINDOWS,
  addDays,
  benchmarkQuotes,
  billingClass,
  billingLabel,
  buildModel,
  compareRef,
  dateRef,
  defaultWindowId,
  describeChange,
  describeGroupChange,
  formatAvg,
  formatDayCompact,
  formatPct,
  formatPctMagnitude,
  formatUsd,
  gpuFamily,
  groupAverage,
  groupHistory,
  latestFetchRows,
  nearestSnapshot,
  parseCsv,
  pctChange,
  priceNumber,
  usdParts,
  weekday,
  windowById,
  windowStatus,
} from "../logic.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The daily job keeps adding days, so pinned values come from the archive as it stood on this date.
const FROZEN_THROUGH = "2026-12-16";

function readArchive({ through = null } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "data/manifest.json"), "utf8"));
  const days = manifest.dates.filter((date) => !through || date <= through).map((date) => {
    const text = fs.readFileSync(path.join(root, "data/snapshots", `${date}.csv`), "utf8");
    return { date, rows: parseCsv(text) };
  });
  return { manifest, model: buildModel(days), days };
}

function row(date, price, extra = {}) {
  return {
    fetched_at_pt: `${date} 08:00 PST`,
    provider: "AWS",
    sku: "p5.48xlarge (NVIDIA H100)",
    gpu_count: "8",
    billing: "spot average, us-east-1 Linux (Vantage)",
    price_usd_per_gpu_hour: price,
    price_usd_per_instance_hour: "",
    source_url: "https://example.com/prices",
    notes: "",
    ...extra,
  };
}

test("calendar offsets used for 1d, 1w, 1m, 3m, 6m, and 1y", () => {
  assert.deepEqual(WINDOWS.map((window) => [window.short, window.days]), [["1D", 1], ["1W", 7], ["1M", 30], ["3M", 90], ["6M", 180], ["1Y", 365]]);
  assert.equal(addDays("2026-12-16", -1), "2026-12-15");
  assert.equal(addDays("2026-12-16", -7), "2026-12-09");
  assert.equal(addDays("2026-12-16", -30), "2026-11-16");
  assert.equal(addDays("2026-12-16", -90), "2026-09-17");
  assert.equal(addDays("2026-12-16", -180), "2026-06-19");
  assert.equal(addDays("2026-12-16", -365), "2025-12-16");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(weekday("2026-12-16"), "Wednesday");
  assert.equal(weekday("2026-12-17"), "Thursday");
});

test("percent formatting matches the published spot check", () => {
  assert.equal(formatPct(pctChange(3.4914, 3.5912)), "-2.78%");
  assert.equal(formatPct(pctChange(3.4914, 3.5238)), "-0.92%");
  assert.equal(formatPct(pctChange(3.4914, 3.8743)), "-9.88%");
  assert.equal(formatPct(pctChange(8.07, 6.16)), "+31.01%");
  assert.equal(formatPct(pctChange(4.5, 4.5)), "0.00%");
  assert.equal(formatPct(pctChange(1, null)), null);
  assert.equal(formatPct(pctChange(1, 0)), null);
  assert.equal(priceNumber({ price_usd_per_gpu_hour: "" }), null);
  assert.equal(priceNumber({ price_usd_per_gpu_hour: "N/A" }), null);
});

test("prices show every published decimal and are never rounded", () => {
  assert.equal(formatUsd(6.88), "$6.88");
  assert.equal(formatUsd(3.4914), "$3.4914");
  assert.equal(formatUsd(27.931467), "$27.931467");
  assert.equal(formatUsd(9.5), "$9.50");
  assert.equal(formatUsd(14), "$14.00");
  assert.equal(formatUsd(null), null);
  assert.deepEqual(usdParts(12.29), { text: "$12.29", pad: "00" });
  assert.deepEqual(usdParts(2.458), { text: "$2.458", pad: "0" });
  assert.deepEqual(usdParts(3.4914), { text: "$3.4914", pad: "" });
  assert.equal(formatDayCompact("2026-11-16", "2026-12-16"), "16 Nov");
  assert.equal(formatDayCompact("2025-12-16", "2026-01-15"), "16 Dec 2025");
});

test("every change states its direction, its window, and the earlier price and date", () => {
  const month = windowById("1m");
  const refs = { firstDate: "2026-11-15", refDate: "2026-12-16" };
  const base = { daysBack: 30, thenDate: "2026-11-16" };

  const cheaper = describeChange({ ...base, now: 3.4914, then: 3.8743, pct: pctChange(3.4914, 3.8743), status: "cheaper" }, month, refs);
  assert.equal(cheaper.arrow, "▼");
  assert.equal(cheaper.main, "9.9% cheaper");
  assert.equal(cheaper.vs, "than 1 month ago");
  assert.equal(cheaper.was, "was $3.8743 on 16 Nov");
  assert.equal(cheaper.sentence, "9.9% cheaper than 1 month ago: $3.4914 now, was $3.8743 on 16 November 2026.");

  const pricier = describeChange({ ...base, now: 8.07, then: 6.16, pct: pctChange(8.07, 6.16), status: "pricier" }, month, refs);
  assert.equal(pricier.arrow, "▲");
  assert.equal(`${pricier.main} ${pricier.vs}`, "31.0% pricier than 1 month ago");
  assert.equal(pricier.was, "was $6.16 on 16 Nov");

  const same = describeChange({ ...base, now: 6.88, then: 6.88, pct: 0, status: "same" }, month, refs);
  assert.equal(`${same.main} ${same.vs}`, "No change vs 1 month ago");
  assert.equal(same.was, "was also $6.88 on 16 Nov");

  const tiny = describeChange({ ...base, now: 100.001, then: 100, pct: pctChange(100.001, 100), status: "pricier" }, month, refs);
  assert.equal(tiny.main, "<0.01% pricier");
  assert.equal(formatPctMagnitude(-0.004), "<0.01%");
  assert.equal(formatPctMagnitude(-0.04), "0.04%");

  const early = describeChange({ daysBack: 90, thenDate: "2026-09-17", now: 3.4914, then: null, pct: null, status: "no-file" }, windowById("3m"), refs);
  assert.equal(early.main, "No snapshot 3 months ago");
  assert.equal(early.was, "archive starts 15 Nov");
  assert.match(early.sentence, /^Can’t compare with 3 months ago: 17 September 2026 is before the archive starts on 15 November 2026\.$/);

  const blank = describeChange({ ...base, now: 4, then: null, pct: null, status: "no-then" }, month, refs);
  assert.equal(blank.main, "No price 1 month ago");
  assert.equal(blank.was, "not listed on 16 Nov");

  const zero = describeChange({ ...base, now: 4, then: 0, pct: null, status: "no-then" }, month, refs);
  assert.equal(zero.was, "was $0.00 on 16 Nov");

  const gone = describeChange({ ...base, now: null, then: 5, pct: null, status: "no-now" }, month, refs);
  assert.equal(gone.main, "Not listed now");
  assert.equal(gone.was, "was $5.00 on 16 Nov");

  for (const text of [cheaper, pricier, same, tiny, early, blank, zero, gone].flatMap((d) => [d.main, d.vs, d.was, d.sentence])) {
    assert.doesNotMatch(text, /(^|\s)[+\-−]\d/, `bare signed number in "${text}"`);
  }
});

test("gpu and billing classification does not merge neighboring chips", () => {
  assert.equal(gpuFamily("NVIDIA GH200"), "GH200");
  assert.equal(gpuFamily("NVIDIA HGX H200"), "H200");
  assert.equal(gpuFamily("NVIDIA GB200 NVL72"), "B200");
  assert.equal(gpuFamily("NVIDIA HGX B300"), "B300");
  assert.equal(gpuFamily("NVIDIA GB300 NVL72"), "B300");
  assert.equal(gpuFamily("NVIDIA A100 PCIe"), "A100");
  assert.equal(gpuFamily("NVIDIA A10"), "A10");
  assert.equal(gpuFamily("Standard_ND96isr_H100_v5 (ND96isrH100v5 Spot)"), "H100");
  assert.equal(gpuFamily("p6-b200.48xlarge (NVIDIA B200)"), "B200");
  assert.equal(gpuFamily("p5en.48xlarge (NVIDIA H200)"), "H200");
  assert.equal(billingClass("low-priority Consumption, East US, Linux"), "low-priority");
  assert.equal(billingClass("spot average, us-east-1 Linux (Vantage)"), "spot");
  assert.equal(billingClass("spot Consumption, East US, Linux"), "spot");
  assert.equal(billingClass("pay-as-you-go Consumption, East US, Linux"), "on-demand");
  assert.equal(billingLabel("spot average, us-east-1 Linux (Vantage)"), "Spot average");
  assert.equal(billingLabel("spot Consumption, East US, Linux"), "Spot");
});

test("parser keeps quoted commas and blank prices", () => {
  const text = [
    "fetched_at_pt,provider,sku,gpu_count,billing,price_usd_per_gpu_hour,price_usd_per_instance_hour,source_url,notes",
    '2026-12-16 08:21 PST,AWS,"p5, special",8,"spot average, us-east-1",3.4914,,"https://example.com","he said ""hi"", then left"',
    "",
  ].join("\n");
  const rows = parseCsv(text);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sku, "p5, special");
  assert.equal(rows[0].notes, 'he said "hi", then left');
  assert.equal(rows[0].price_usd_per_instance_hour, "");
  assert.equal(rows[0].price_usd_per_gpu_hour, "3.4914");
});

test("a later Pacific instant wins when one day has two fetches", () => {
  const rows = [
    row("2026-12-17", "1.00", { fetched_at_pt: "2026-12-17 10:00 PDT" }),
    row("2026-12-17", "2.00", { fetched_at_pt: "2026-12-17 09:30 PST" }),
  ];
  const kept = latestFetchRows(rows);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].price_usd_per_gpu_hour, "2.00");

  const model = buildModel([{ date: "2026-12-17", rows }]);
  const quote = benchmarkQuotes(model)[0].quotes.find((item) => item.billing === "spot");
  assert.equal(quote.price, 2);
});

test("a missing calendar day is a gap, not a bridge to the previous price", () => {
  const model = buildModel([
    { date: "2026-12-15", rows: [row("2026-12-15", "3.0000")] },
    { date: "2026-12-17", rows: [row("2026-12-17", "4.0000")] },
  ]);
  const id = model.pickFlagships(model.idsForFamily("H100", null, { latestOnly: true }))[0];
  const points = model.pointsFor(id);
  assert.deepEqual(points.map((point) => point.date), ["2026-12-15", "2026-12-16", "2026-12-17"]);
  assert.equal(points[1].value, null);
  assert.equal(points[1].inArchive, false);
  assert.equal(model.change(id, 1), null);
  assert.equal(formatPct(model.change(id, 2)), "+33.33%");
  assert.equal(model.comparison(id, 1).status, "no-file");
  assert.equal(model.comparison(id, 1).thenDate, "2026-12-16");
  assert.equal(model.comparison(id, 2).status, "pricier");
  assert.equal(model.comparison(id, 2).then, 3);
});

test("comparisons separate a missing file, a missing row, and a blank price", () => {
  const other = { provider: "Lambda", sku: "NVIDIA HGX H100", billing: "On-demand" };
  const model = buildModel([
    { date: "2026-12-14", rows: [row("2026-12-14", "")] },
    { date: "2026-12-15", rows: [row("2026-12-15", "3.0000"), row("2026-12-15", "2.00", other)] },
    { date: "2026-12-16", rows: [row("2026-12-16", "3.0000"), row("2026-12-16", "", other)] },
    { date: "2026-12-17", rows: [row("2026-12-17", "3.0000"), row("2026-12-17", "2.50", other)] },
  ]);
  const aws = model.latestRows().find((item) => item.row.provider === "AWS").id;
  const lambda = model.latestRows().find((item) => item.row.provider === "Lambda").id;
  assert.equal(model.comparison(aws, 1).status, "same");
  assert.equal(model.comparison(aws, 3).status, "no-then");
  assert.equal(model.comparison(aws, 7).status, "no-file");
  assert.equal(model.comparison(lambda, 1).status, "no-then");
  assert.equal(model.comparison(lambda, 2).status, "pricier");
  // Lambda is first listed on 15 Dec, so on 14 Dec it is new rather than missing.
  assert.equal(model.comparison(lambda, 3).status, "new");
});

test("archive files and manifest follow DATA.md", () => {
  const raw = fs.readFileSync(path.join(root, "data/manifest.json"), "utf8");
  const manifest = JSON.parse(raw);
  assert.equal(raw.endsWith("\n"), true);
  assert.deepEqual(Object.keys(manifest), ["schema_version", "updated_at", "latest_fetch_pt", "dates"]);
  assert.equal(manifest.schema_version, 1);
  assert.match(manifest.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(manifest.dates[0], "2026-11-15");
  assert.ok(manifest.dates.includes(FROZEN_THROUGH));
  assert.deepEqual(manifest.dates, [...new Set(manifest.dates)].sort());

  const files = fs.readdirSync(path.join(root, "data/snapshots")).filter((name) => name.endsWith(".csv")).sort();
  assert.deepEqual(files, manifest.dates.map((date) => `${date}.csv`));

  const header = "fetched_at_pt,provider,sku,gpu_count,billing,price_usd_per_gpu_hour,price_usd_per_instance_hour,source_url,notes";
  const priceRe = /^\d+(\.\d+)?$/;
  const stampRe = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} (PST|PDT)$/;
  let newestStamp = null;
  for (const date of manifest.dates) {
    const text = fs.readFileSync(path.join(root, "data/snapshots", `${date}.csv`), "utf8");
    assert.equal(text.includes("\r"), false);
    assert.equal(text.endsWith("\n"), true);
    assert.equal(text.split("\n")[0], header, date);
    const rows = parseCsv(text);
    const stamps = new Set(rows.map((item) => item.fetched_at_pt));
    assert.equal(stamps.size, 1, date);
    const stamp = [...stamps][0];
    assert.match(stamp, stampRe);
    assert.equal(stamp.slice(0, 10), date);
    newestStamp = stamp;
    for (const item of rows) {
      const price = item.price_usd_per_gpu_hour.trim();
      const instance = item.price_usd_per_instance_hour.trim();
      if (price) assert.match(price, priceRe, `${date} ${item.sku}`);
      if (instance) assert.match(instance, priceRe, `${date} ${item.sku} instance`);
      if (item.gpu_count.trim()) assert.match(item.gpu_count.trim(), /^\d+$/);
      assert.match(item.source_url, /^https:\/\//, `${date} ${item.sku} source`);
    }
  }
  assert.equal(manifest.latest_fetch_pt, newestStamp);
});

test("archive spot-checks as of 16 December 2026", () => {
  const { days, model } = readArchive({ through: FROZEN_THROUGH });
  assert.equal(days.length, 32);
  assert.equal(model.latestDate, FROZEN_THROUGH);
  assert.equal(days.reduce((sum, day) => sum + day.rows.length, 0), 1721);
  assert.equal(model.latestRows().length, 55);

  const dec4 = parseCsv(fs.readFileSync(path.join(root, "data/snapshots/2026-12-04.csv"), "utf8"));
  assert.equal(dec4.some((item) => item.provider === "AWS"), false);

  const cards = benchmarkQuotes(model);
  const h100 = cards.find((card) => card.family === "H100");
  assert.equal(h100.quotes.length, 8);
  const spot = h100.quotes.find((item) => item.provider === "AWS" && item.billing === "spot");
  assert.equal(spot.sku, "p5.48xlarge (NVIDIA H100)");
  assert.equal(spot.gpuCount, "8");
  assert.equal(spot.price, 3.4914);
  assert.equal(formatPct(spot.changes["1d"]), "-0.92%");
  assert.equal(formatPct(spot.changes["1w"]), "-2.78%");
  assert.equal(formatPct(spot.changes["1m"]), "-9.88%");
  assert.equal(spot.changes["3m"], null);

  const points = model.pointsFor(spot.id);
  assert.equal(points.filter((point) => point.value != null).length, 31);
  assert.equal(points.find((point) => point.date === "2026-12-04").value, null);
  assert.equal(points.find((point) => point.date === "2026-12-03").value, 3.8905);
  assert.equal(points.find((point) => point.date === "2026-12-05").value, 3.8821);
  assert.equal(points.find((point) => point.date === "2026-12-09").value, 3.5912);

  const lambda = h100.quotes.find((item) => item.provider === "Lambda");
  assert.equal(lambda.sku, "NVIDIA HGX H100");
  assert.equal(lambda.gpuCount, "8");
  assert.equal(lambda.price, 4.59);

  const coreweave = h100.quotes.find((item) => item.provider === "CoreWeave");
  assert.equal(formatPct(coreweave.changes["1d"]), "0.00%");
  assert.equal(formatPct(coreweave.changes["1w"]), "0.00%");
  assert.equal(formatPct(coreweave.changes["1m"]), "+31.01%");

  const b200 = cards.find((card) => card.family === "B200");
  assert.equal(b200.quotes.some((item) => item.sku.includes("NVL72")), false);
  assert.equal(b200.quotes.find((item) => item.provider === "Lambda").sku, "NVIDIA HGX B200");

  const b300 = cards.find((card) => card.family === "B300");
  const cwB300 = b300.quotes.find((item) => item.provider === "CoreWeave");
  assert.equal(cwB300.sku, "NVIDIA HGX B300");
  assert.equal(cwB300.price, null);
  assert.equal(b300.quotes.some((item) => item.sku.includes("NVL72")), false);
  assert.equal(b300.quotes.find((item) => item.provider === "Lambda").price, 9.5);

  const latestB200 = model.latestRows().filter((item) => gpuFamily(item.row.sku) === "B200");
  assert.equal(latestB200.some((item) => item.row.sku.includes("NVL72")), true);

  const a6000 = model.latestRows().filter((item) => item.row.sku === "NVIDIA A6000" && item.row.gpu_count === "1");
  assert.equal(a6000.length, 2);
  assert.notEqual(a6000[0].id, a6000[1].id);

});

test("table rows, weekly changes, and sparkline history as of 16 December 2026", () => {
  const { model } = readArchive({ through: FROZEN_THROUGH });
  const cards = benchmarkQuotes(model);
  assert.deepEqual(cards.map((card) => [card.family, card.quotes.length]), [["H100", 8], ["H200", 4], ["B200", 5], ["B300", 5]]);
  assert.deepEqual(
    cards.find((card) => card.family === "H100").quotes.map((quote) => `${quote.provider} ${quote.billingLabel}`),
    ["AWS On-demand", "AWS Spot average", "Azure On-demand", "Azure Spot", "Azure Low priority", "CoreWeave On-demand", "Lambda On-demand", "Nebius On-demand"],
  );

  const week = windowById("1w");
  const refs = { firstDate: model.calendar[0], refDate: model.latestDate };
  const line = (quote) => {
    const d = describeChange(quote.comparisons["1w"], week, refs);
    return [d.arrow, d.main, d.vs, `(${d.was})`].filter(Boolean).join(" ");
  };
  const quote = (family, provider, billing) => cards.find((card) => card.family === family).quotes.find((item) => item.provider === provider && item.billing === billing);
  assert.equal(line(quote("H100", "AWS", "spot")), "▼ 2.8% cheaper than 1 week ago (was $3.5912 on 9 Dec)");
  assert.equal(line(quote("B300", "AWS", "spot")), "▲ 9.4% pricier than 1 week ago (was $6.931 on 9 Dec)");
  assert.equal(line(quote("H100", "AWS", "on-demand")), "= No change vs 1 week ago (was also $6.88 on 9 Dec)");
  assert.equal(line(quote("B300", "CoreWeave", "on-demand")), "Not listed now (no price on 9 Dec either)");

  const awsSpot = quote("H100", "AWS", "spot");
  assert.equal(awsSpot.comparisons["1m"].thenDate, "2026-11-16");
  assert.equal(awsSpot.comparisons["1m"].then, 3.8743);
  const history = model.pointsFor(awsSpot.id);
  assert.equal(history.length, 32);
  assert.equal(history[0].date, "2026-11-15");
  assert.deepEqual(history.filter((point) => point.value == null).map((point) => point.date), ["2026-12-04"]);

  const unlisted = model.pointsFor(quote("B300", "CoreWeave", "on-demand").id);
  assert.equal(unlisted.every((point) => point.value == null), true);
});

test("group averages compare only quotes priced on both days", () => {
  const { model } = readArchive({ through: FROZEN_THROUGH });
  const cards = benchmarkQuotes(model);
  const card = (family) => cards.find((item) => item.family === family);
  const refs = { firstDate: model.calendar[0], refDate: model.latestDate };
  const line = (family, windowId) => {
    const d = describeGroupChange(groupAverage(card(family), windowId), windowById(windowId), refs);
    return `avg ${d.level} · ${[d.arrow, d.main, d.vs, d.was && `(${d.was})`].filter(Boolean).join(" ")}`;
  };

  const h100 = groupAverage(card("H100"), "1w");
  assert.equal(h100.count, 8);
  assert.equal(h100.same, 8);
  assert.equal(h100.avg, h100.nowSame);
  assert.equal(line("H100", "1w"), "avg $5.57 · ▼ 0.2% cheaper than 1 week ago (was $5.58)");
  assert.equal(line("H100", "1d"), "avg $5.5688 · ▼ 0.1% cheaper than 1 day ago (was $5.5729)");
  assert.equal(line("B200", "1m"), "avg $10.75 · ▲ 13.2% pricier than 1 month ago (was $9.49)");

  // CoreWeave B300 has no price and Lambda B300 first appeared on 16 Dec, so the change uses the other 3.
  const b300 = groupAverage(card("B300"), "1w");
  assert.equal(b300.count, 4);
  assert.equal(b300.same, 3);
  assert.equal(line("B300", "1w"), "avg $11.10 · ▲ 1.9% pricier than 1 week ago (same 3 quotes: was $11.41, now $11.63)");
  assert.equal(line("H100", "3m"), "avg $5.57 · No snapshot 3 months ago (archive starts 15 Nov)");

  assert.equal(formatAvg(5.12), "$5.12");
  assert.equal(formatAvg(5.5729, 5.5688), "$5.5729");
  assert.equal(formatAvg(5.28, 5.12), "$5.28");

  // One H100 quote has no price on 4 Dec and Lambda B300 joined on 16 Dec; both lines stay whole.
  const h100History = groupHistory(model, card("H100"));
  assert.equal(h100History.length, 32);
  assert.equal(h100History.every((point) => point.value != null), true);
  assert.equal(h100History.at(-1).value, h100.avg);
  const b300History = groupHistory(model, card("B300"));
  assert.equal(b300History.every((point) => point.value != null), true);
  assert.equal(b300History.at(-1).value, b300.avg);
  const b300Day = groupAverage(card("B300"), "1d");
  assert.ok(Math.abs(b300History.at(-1).value / b300History.at(-2).value - b300Day.nowSame / b300Day.thenSame) < 1e-12);

  const lambdaB300 = card("B300").quotes.find((quote) => quote.provider === "Lambda");
  const d = describeChange(lambdaB300.comparisons["1w"], windowById("1w"), { refDate: "2026-12-16" });
  assert.equal(`${d.main}, ${d.since}`, "New source, first priced 16 Dec");
  assert.equal(d.sentence, "New source: first priced on 16 December 2026, so there is no price 1 week ago to compare with.");
});

test("a group with a new quote and a missing day stays apples to apples", () => {
  const lambda = { provider: "Lambda", sku: "NVIDIA HGX H100", billing: "On-demand" };
  const model = buildModel([
    { date: "2026-12-14", rows: [row("2026-12-14", "4.00")] },
    { date: "2026-12-15", rows: [row("2026-12-15", "")] },
    { date: "2026-12-16", rows: [row("2026-12-16", "3.00"), row("2026-12-16", "9.00", lambda)] },
  ]);
  const card = benchmarkQuotes(model).find((item) => item.family === "H100");
  const g = groupAverage(card, "1d");
  assert.equal(g.count, 2);
  assert.equal(g.avg, 6);
  assert.equal(g.status, "no-common");
  const d = describeGroupChange(g, windowById("1d"), { refDate: "2026-12-16" });
  assert.equal(`${d.main} (${d.was})`, "No quote priced both days (today and 15 Dec)");
  assert.equal(groupAverage(card, "1w").status, "no-file");
  // 15 Dec has no price at all, so it is a gap; 14 Dec links to 16 Dec through AWS alone (4.00 -> 3.00).
  assert.deepEqual(groupHistory(model, card).map((point) => point.value), [8, null, 6]);
});

const round4 = (points) => points.map((point) => (point.value == null ? null : Math.round(point.value * 1e4) / 1e4));

test("the group sparkline chain-links days through the quotes priced on both", () => {
  const lambda = { provider: "Lambda", sku: "NVIDIA HGX H100", billing: "On-demand" };
  const crusoe = { provider: "Crusoe", sku: "NVIDIA H100 HGX", billing: "on-demand list, per GPU-hour" };
  const day = (date, aws, more = []) => ({ date, rows: [row(date, aws), ...more.map(([price, extra]) => row(date, price, extra))] });
  const days = [
    day("2026-12-10", "4.00", [["2.00", lambda]]),
    day("2026-12-11", "4.40", [["2.20", lambda]]),
    // 12 Dec has no file. On 13 Dec Lambda has no row.
    day("2026-12-13", "4.84"),
    day("2026-12-14", "4.84", [["2.42", lambda]]),
    // Crusoe is first listed on 15 Dec, far above the others.
    day("2026-12-15", "4.84", [["2.42", lambda], ["9.00", crusoe]]),
    day("2026-12-16", "4.84", [["2.662", lambda], ["9.90", crusoe]]),
  ];
  const model = buildModel(days);
  const card = benchmarkQuotes(model).find((item) => item.family === "H100");
  const history = groupHistory(model, card);
  const today = groupAverage(card, "1d");
  assert.equal(today.count, 3);

  // Anchored: the last point is the heading's average of all 3 quotes.
  assert.equal(history.at(-1).value, today.avg);
  assert.deepEqual(history.map((point) => point.date), dayRange("2026-12-10", "2026-12-16"));
  assert.deepEqual(round4(history), [4.4793, 4.9273, null, 5.42, 5.42, 5.42, 5.8007]);
  // Crusoe joining on 15 Dec does not move the line: 14 -> 15 compares AWS and Lambda only (no jump to its plain 5.42 average
  // from 3.63). Lambda's missing 13 Dec leaves AWS alone for 13 -> 14, and 11 -> 13 skips the missing file.
  assert.equal(history[3].value, history[4].value);
  assert.equal(history[4].value, history[5].value);
  // Each step equals the same-quotes ratio for that pair of days.
  assert.equal(round4([{ value: history[1].value / history[0].value }])[0], 1.1);
  assert.equal(round4([{ value: history[3].value / history[1].value }])[0], 1.1);
  assert.equal(round4([{ value: history[6].value / history[5].value }])[0], round4([{ value: today.nowSame / today.thenSame }])[0]);

  // A quote first listed after the compared day reads as new; one missing from a single day does not.
  const quote = (provider) => card.quotes.find((item) => item.provider === provider);
  const dates = days.map((item) => item.date);
  const ref = dateRef("2026-12-14", dates);
  const crusoeVs14 = model.compareOn(quote("Crusoe").id, ref.thenDate);
  assert.equal(crusoeVs14.status, "new");
  assert.equal(crusoeVs14.firstPriced, "2026-12-15");
  const d = describeChange(crusoeVs14, ref, { refDate: "2026-12-16" });
  assert.equal([`${d.main}, ${d.since}`, d.vs, d.was].filter(Boolean).join(" "), "New source, first priced 15 Dec");
  assert.equal(d.direction, "na");
  assert.equal(model.compareOn(quote("Lambda").id, "2026-12-13").status, "no-row");
  assert.equal(describeChange(model.compareOn(quote("Lambda").id, "2026-12-13"), dateRef("2026-12-13", dates), { refDate: "2026-12-16" }).main, "No price on 13 Dec");
});

test("a day sharing no priced quote with the next plotted day is a gap", () => {
  const lambda = { provider: "Lambda", sku: "NVIDIA HGX H100", billing: "On-demand" };
  const crusoe = { provider: "Crusoe", sku: "NVIDIA H100 HGX", billing: "on-demand list, per GPU-hour" };
  const model = buildModel([
    { date: "2026-12-12", rows: [row("2026-12-12", "3.00"), row("2026-12-12", "5.00", lambda)] },
    // Only Crusoe is priced on 13 Dec, and it has no price on 14 Dec.
    { date: "2026-12-13", rows: [row("2026-12-13", ""), row("2026-12-13", "9.00", crusoe)] },
    { date: "2026-12-14", rows: [row("2026-12-14", "3.30"), row("2026-12-14", "5.50", lambda), row("2026-12-14", "", crusoe)] },
    { date: "2026-12-15", rows: [row("2026-12-15", ""), row("2026-12-15", "", lambda), row("2026-12-15", "", crusoe)] },
    { date: "2026-12-16", rows: [row("2026-12-16", "3.30"), row("2026-12-16", "5.50", lambda), row("2026-12-16", "9.90", crusoe)] },
  ]);
  const card = benchmarkQuotes(model).find((item) => item.family === "H100");
  const history = groupHistory(model, card);
  // 15 Dec has no prices and 13 Dec shares nothing with 14 Dec: both gaps, never filled in.
  // 14 -> 16 links through AWS and Lambda (4.40 -> 4.40); 12 -> 14 is +10% for the same two.
  assert.deepEqual(round4(history), [5.6667, null, 6.2333, null, 6.2333]);
  assert.equal(history.at(-1).value, groupAverage(card, "1d").avg);
});

function dayRange(from, to, { skip = [] } = {}) {
  const out = [];
  for (let date = from; date <= to; date = addDays(date, 1)) if (!skip.includes(date)) out.push(date);
  return out;
}

test("the default window is 1 month, falling back to the longest shorter window with a snapshot", () => {
  const dates = readArchive({ through: FROZEN_THROUGH }).manifest.dates.filter((date) => date <= FROZEN_THROUGH);
  assert.equal(defaultWindowId(dates), "1m");
  assert.equal(defaultWindowId(dayRange("2026-12-06", "2026-12-16")), "1w");
  assert.equal(defaultWindowId(dayRange("2026-12-14", "2026-12-16")), "1d");
  assert.equal(defaultWindowId(dayRange("2026-11-01", "2026-12-16", { skip: ["2026-11-16"] })), "1w");
  assert.equal(defaultWindowId(["2026-12-16"]), "1m");
});

test("window buttons switch on once the archive reaches back far enough", () => {
  const dates = readArchive({ through: FROZEN_THROUGH }).manifest.dates.filter((date) => date <= FROZEN_THROUGH);
  const status = (list) => WINDOWS.map((window) => {
    const s = windowStatus(window.id, list);
    return s.enabled ? window.id : `${window.id} (${s.note})`;
  });
  assert.deepEqual(status(dates), ["1d", "1w", "1m", "3m (archive starts 15 Nov)", "6m (archive starts 15 Nov)", "1y (archive starts 15 Nov)"]);
  // 3 months needs a first day on or before 17 Sep; a day later it is still off.
  assert.equal(windowStatus("3m", dayRange("2026-09-17", "2026-12-16")).enabled, true);
  assert.equal(windowStatus("3m", dayRange("2026-09-18", "2026-12-16")).enabled, false);
  assert.deepEqual(status(["2025-12-01", ...dayRange("2026-06-01", "2026-12-16")]), ["1d", "1w", "1m", "3m", "6m", "1y"]);
  // Enabled with a missing day: the button works and the rows say there is no file.
  const gap = windowStatus("1w", dayRange("2026-11-15", "2026-12-16", { skip: ["2026-12-09"] }));
  assert.equal(gap.enabled && !gap.hasSnapshot, true);
  assert.equal(compareRef("3m", dates), null);
  assert.equal(compareRef("1m", dates).thenDate, "2026-11-16");
});

test("a picked day without a snapshot compares with the nearest earlier one and says so", () => {
  const { days } = readArchive({ through: FROZEN_THROUGH });
  const kept = days.filter((day) => day.date !== "2026-12-01" && day.date !== "2026-12-02");
  const dates = kept.map((day) => day.date);
  const model = buildModel(kept);
  const refs = { firstDate: dates[0], refDate: model.latestDate };

  assert.equal(nearestSnapshot("2026-12-02", dates), "2026-11-30");
  assert.equal(nearestSnapshot("2026-12-03", dates), "2026-12-03");
  assert.equal(nearestSnapshot("2026-11-14", dates), null);

  const exact = compareRef("2026-11-30", dates);
  assert.equal(exact.thenDate, "2026-11-30");
  assert.equal(exact.nearest, false);
  const near = compareRef("2026-12-01", dates);
  assert.equal(near.thenDate, "2026-11-30");
  assert.equal(near.nearest, true);
  for (const bad of ["2026-11-14", "2026-12-16", "2026-12-20", "2026-02-30", "30 Nov", "", null]) {
    assert.equal(compareRef(bad, dates), null, String(bad));
  }
  assert.equal(dateRef("2026-12-15", dates).thenDate, "2026-12-15");

  const cards = benchmarkQuotes(model, [exact, near]);
  const spot = cards[0].quotes.find((quote) => quote.billingLabel === "Spot average");
  const line = (d) => [d.arrow, d.main, d.vs, d.was && `(${d.was})`].filter(Boolean).join(" ");
  assert.equal(line(describeChange(spot.comparisons[exact.id], exact, refs)), "▼ 7.1% cheaper than 30 Nov (was $3.7573)");
  assert.equal(line(describeChange(spot.comparisons[near.id], near, refs)), "▼ 7.1% cheaper than 30 Nov, the nearest snapshot to 1 Dec (was $3.7573)");
  const onDemand = cards[0].quotes[0];
  assert.equal(line(describeChange(onDemand.comparisons[near.id], near, refs)), "= No change vs 30 Nov, the nearest snapshot to 1 Dec (was also $6.88)");

  // Group averages match quotes the same way against a picked day.
  const group = (family) => {
    const card = cards.find((item) => item.family === family);
    const d = describeGroupChange(groupAverage(card, near.id), near, refs);
    return `avg ${d.level} · ${line(d)}`;
  };
  assert.equal(group("H100"), "avg $5.57 · ▲ 3.8% pricier than 30 Nov, the nearest snapshot to 1 Dec (was $5.36)");
  assert.equal(group("B300"), "avg $11.10 · ▼ 3.0% cheaper than 30 Nov, the nearest snapshot to 1 Dec (same 3 quotes: was $11.99, now $11.63)");

  const blank = describeChange({ thenDate: "2026-11-30", now: 4, then: null, pct: null, status: "no-row" }, near, refs);
  assert.equal(`${blank.main} (${blank.was})`, "No price on 30 Nov (not in the 30 Nov snapshot)");
});
