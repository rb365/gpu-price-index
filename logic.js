// Pure data helpers for the GPU Price Index.
// Blank prices stay null. Nothing here fills, carries forward, or averages a gap.

export const BENCHMARKS = ["H100", "H200", "B200", "B300"];

export const PROVIDER_ORDER = ["AWS", "Azure", "CoreWeave", "Lambda", "Nebius"];

export const BILLING_ORDER = ["on-demand", "spot", "low-priority"];

export const FAMILY_ORDER = [
  "H100",
  "H200",
  "B200",
  "B300",
  "GH200",
  "A100",
  "A10",
  "A6000",
  "L40S",
  "L40",
  "RTX PRO 6000",
  "V100",
  "Quadro RTX 6000",
];

export const WINDOWS = [
  { id: "1d", days: 1, short: "1D", long: "1 day", ago: "1 day ago" },
  { id: "1w", days: 7, short: "1W", long: "1 week", ago: "1 week ago" },
  { id: "1m", days: 30, short: "1M", long: "1 month", ago: "1 month ago" },
  { id: "3m", days: 90, short: "3M", long: "3 months", ago: "3 months ago" },
  { id: "6m", days: 180, short: "6M", long: "6 months", ago: "6 months ago" },
  { id: "1y", days: 365, short: "1Y", long: "1 year", ago: "1 year ago" },
];

export const DEFAULT_WINDOW = "1m";

export function windowById(id) {
  return WINDOWS.find((window) => window.id === id) || null;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function providerRank(name) {
  const i = PROVIDER_ORDER.indexOf(name);
  return i === -1 ? PROVIDER_ORDER.length + 1 : i;
}

export function billingRank(cls) {
  const i = BILLING_ORDER.indexOf(cls);
  return i === -1 ? BILLING_ORDER.length + 1 : i;
}

export function familyRank(name) {
  const i = FAMILY_ORDER.indexOf(name);
  return i === -1 ? FAMILY_ORDER.length + 1 : i;
}

export function addDays(iso, delta) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  const y2 = dt.getUTCFullYear();
  const m2 = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d2 = String(dt.getUTCDate()).padStart(2, "0");
  return `${y2}-${m2}-${d2}`;
}

export function weekday(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

export function formatDay(iso, { short = false } = {}) {
  const [y, m, d] = iso.split("-").map(Number);
  const month = (short ? MONTHS_SHORT : MONTHS)[m - 1];
  return `${d} ${month} ${y}`;
}

// "16 Nov", or "16 Nov 2026" when the year differs from the reference day.
export function formatDayCompact(iso, refIso) {
  const [y, m, d] = iso.split("-").map(Number);
  const sameYear = refIso && refIso.slice(0, 4) === iso.slice(0, 4);
  return sameYear ? `${d} ${MONTHS_SHORT[m - 1]}` : `${d} ${MONTHS_SHORT[m - 1]} ${y}`;
}

// A window is usable once the archive reaches back to its day, so longer windows switch on by themselves
// as the archive grows. A usable window can still land on a day without a file; the rows then say so.
export function windowStatus(id, dates) {
  const window = windowById(id);
  const first = dates[0];
  const latest = dates.at(-1);
  const thenDate = addDays(latest, -window.days);
  const enabled = thenDate >= first;
  return {
    id,
    thenDate,
    enabled,
    hasSnapshot: dates.includes(thenDate),
    note: enabled ? "" : `archive starts ${formatDayCompact(first, latest)}`,
  };
}

// 1 month, or on a younger archive (or a missing day) the longest shorter window with a snapshot.
export function defaultWindowId(dates) {
  const order = [DEFAULT_WINDOW, "1w", "1d"];
  return order.find((id) => windowStatus(id, dates).hasSnapshot)
    ?? order.find((id) => windowStatus(id, dates).enabled)
    ?? DEFAULT_WINDOW;
}

// The snapshot on that day, or else the closest earlier one. Null before the archive starts.
export function nearestSnapshot(day, dates) {
  let best = null;
  for (const date of dates) {
    if (date <= day && (!best || date > best)) best = date;
  }
  return best;
}

function windowRef(window, dates) {
  return { ...window, kind: "window", at: window.ago, note: "", thenDate: addDays(dates.at(-1), -window.days) };
}

// A picked day from the first snapshot up to the day before the latest. A day without a file compares
// with the nearest earlier snapshot, and the wording names both days.
export function dateRef(day, dates) {
  if (!ISO_DAY.test(String(day)) || addDays(day, 0) !== day) return null;
  const latest = dates.at(-1);
  if (day < dates[0] || day >= latest) return null;
  const thenDate = nearestSnapshot(day, dates);
  const nearest = thenDate !== day;
  const ago = formatDayCompact(thenDate, latest);
  return {
    kind: "date",
    id: day,
    requested: day,
    thenDate,
    nearest,
    ago,
    at: `on ${ago}`,
    long: formatDay(thenDate),
    note: nearest ? `, the nearest snapshot to ${formatDayCompact(day, latest)}` : "",
  };
}

// What ?vs= asks for: a usable window id, or a day in range. Anything else is null.
export function compareRef(vs, dates) {
  if (!dates?.length || !vs) return null;
  const window = windowById(vs);
  if (window) return windowStatus(vs, dates).enabled ? windowRef(window, dates) : null;
  return dateRef(vs, dates);
}

export function formatUtc(iso) {
  const m = String(iso || "").match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/);
  if (!m) return String(iso || "");
  return `${formatDay(m[1])}, ${m[2]}:${m[3]} UTC`;
}

export function numberOrNull(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function priceNumber(row) {
  return numberOrNull(row?.price_usd_per_gpu_hour);
}

// Exact decimal text of a parsed price, at least two decimals: 12.29 -> "$12.29", 3.4914 -> "$3.4914".
// Trailing zeros past the cents carry no value, so 12.2900 shows as $12.29. Nothing is rounded.
export function formatUsd(value) {
  const parts = usdParts(value, 0);
  return parts ? parts.text : null;
}

// Same text plus the zeros needed to line up `places` decimals in a column.
export function usdParts(value, places = 4) {
  if (value == null || !Number.isFinite(value)) return null;
  const raw = String(Math.abs(value));
  if (/e/i.test(raw)) return { text: `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(places || 2)}`, pad: "" };
  const [whole, frac = ""] = raw.split(".");
  const digits = frac.padEnd(2, "0");
  return {
    text: `${value < 0 ? "-" : ""}$${whole}.${digits}`,
    pad: "0".repeat(Math.max(0, places - digits.length)),
  };
}

export function pctChange(now, then) {
  if (now == null || then == null) return null;
  if (!Number.isFinite(now) || !Number.isFinite(then) || then === 0) return null;
  return ((now - then) / then) * 100;
}

export function changeDirection(pct) {
  if (pct == null || !Number.isFinite(pct)) return "na";
  if (Math.abs(pct).toFixed(2) === "0.00") return "flat";
  return pct > 0 ? "up" : "down";
}

export function formatPct(pct) {
  const dir = changeDirection(pct);
  if (dir === "na") return null;
  const body = Math.abs(pct).toFixed(2);
  if (dir === "flat") return "0.00%";
  return `${dir === "up" ? "+" : "-"}${body}%`;
}

export function formatPctMagnitude(pct) {
  if (pct == null || !Number.isFinite(pct)) return null;
  const a = Math.abs(pct);
  if (a.toFixed(1) !== "0.0") return `${a.toFixed(1)}%`;
  if (a.toFixed(2) !== "0.00") return `${a.toFixed(2)}%`;
  return "<0.01%";
}

// A comparison always says which way the price went, against which day, and what it was then.
// `ref` is a window ("than 1 week ago (was $3.59 on 9 Dec)") or a picked day, which already names
// the day ("than 30 Nov (was $3.59)") and says when it stands in for a day without a snapshot.
// status: cheaper | pricier | same | new | no-now | no-file | no-row | no-then
// "new" is a quote first listed after the day compared with: "New source, first priced 16 Dec".
export function describeChange(comparison, ref, { firstDate = null, refDate = null } = {}) {
  const c = comparison;
  const window = { at: ref.ago, note: "", ...ref };
  const onDay = window.kind !== "date";
  const when = c.thenDate ? formatDayCompact(c.thenDate, refDate) : "";
  const whenLong = c.thenDate ? formatDay(c.thenDate) : "";
  const wasPrice = formatUsd(c.then);
  const out = { status: c.status, direction: "na", arrow: "", main: "", since: "", vs: "", was: "", sentence: "" };
  if (c.status === "cheaper" || c.status === "pricier") {
    const cheaper = c.status === "cheaper";
    out.direction = c.status;
    out.arrow = cheaper ? "▼" : "▲";
    out.main = `${formatPctMagnitude(c.pct)} ${cheaper ? "cheaper" : "pricier"}`;
    out.vs = `than ${window.ago}${window.note}`;
    out.was = onDay ? `was ${wasPrice} on ${when}` : `was ${wasPrice}`;
    out.sentence = `${out.main} ${out.vs}: ${formatUsd(c.now)} now, was ${wasPrice} on ${whenLong}.`;
  } else if (c.status === "same") {
    out.direction = "same";
    out.arrow = "=";
    out.main = "No change";
    out.vs = `vs ${window.ago}${window.note}`;
    out.was = onDay ? `was also ${wasPrice} on ${when}` : `was also ${wasPrice}`;
    out.sentence = `No change ${out.vs}: ${formatUsd(c.now)} now and on ${whenLong}.`;
  } else if (c.status === "new") {
    out.main = "New source";
    out.since = `first priced ${formatDayCompact(c.firstPriced, refDate)}`;
    out.sentence = `New source: first priced on ${formatDay(c.firstPriced)}, so there is no price ${window.at} to compare with.`;
  } else {
    const cannot = `Can’t compare with ${window.ago}`;
    if (c.status === "no-now") {
      out.main = "Not listed now";
      out.was = wasPrice ? `was ${wasPrice} on ${when}` : `no price on ${when} either`;
      out.sentence = `${cannot}: there is no current price.${wasPrice ? ` It was ${wasPrice} on ${whenLong}.` : ""}`;
    } else if (c.status === "no-file") {
      const beforeStart = firstDate && c.thenDate && c.thenDate < firstDate;
      out.main = `No snapshot ${window.at}`;
      out.was = beforeStart ? `archive starts ${formatDayCompact(firstDate, refDate)}` : `no file for ${when}`;
      out.sentence = beforeStart
        ? `${cannot}: ${whenLong} is before the archive starts on ${formatDay(firstDate)}.`
        : `${cannot}: there is no snapshot for ${whenLong}.`;
    } else if (c.status === "no-then" && c.then === 0) {
      out.main = `No percent change vs ${window.ago}`;
      out.was = `was ${wasPrice} on ${when}`;
      out.sentence = `${cannot}: the price was ${wasPrice} on ${whenLong}, so a percent change is undefined. It is ${formatUsd(c.now)} now.`;
    } else {
      out.main = `No price ${window.at}`;
      out.was = c.status === "no-row" ? `not in the ${when} snapshot` : `not listed on ${when}`;
      out.sentence = c.status === "no-row"
        ? `${cannot}: this SKU is not in the ${whenLong} snapshot.`
        : `${cannot}: the price was blank on ${whenLong}.`;
    }
  }
  return out;
}

export function gpuFamily(sku) {
  const s = String(sku || "");
  const u = s.toUpperCase();
  if (u.includes("GH200")) return "GH200";
  if (u.includes("GB300") || /\bB300\b/.test(u)) return "B300";
  if (u.includes("GB200") || /\bB200\b/.test(u)) return "B200";
  if (u.includes("H200")) return "H200";
  if (u.includes("H100")) return "H100";
  if (u.includes("A100")) return "A100";
  if (/\bA10\b/.test(u)) return "A10";
  if (u.includes("A6000")) return "A6000";
  if (u.includes("L40S")) return "L40S";
  if (/\bL40\b/.test(u)) return "L40";
  if (u.includes("RTX PRO 6000")) return "RTX PRO 6000";
  if (u.includes("V100")) return "V100";
  if (u.includes("QUADRO") || u.includes("RTX 6000")) return "Quadro RTX 6000";
  const cleaned = s.replace(/^NVIDIA\s+/i, "").trim();
  return cleaned || "Other";
}

export function billingClass(billing) {
  const b = String(billing || "").toLowerCase();
  if (b.includes("low-priority") || b.includes("low priority")) return "low-priority";
  if (b.includes("spot")) return "spot";
  return "on-demand";
}

export function billingLabel(billing) {
  const cls = billingClass(billing);
  if (cls === "low-priority") return "Low priority";
  if (cls === "spot") {
    return String(billing).toLowerCase().includes("average") ? "Spot average" : "Spot";
  }
  return "On-demand";
}

export function regionLabel(billing) {
  const b = String(billing || "").toLowerCase();
  if (b.includes("us-east-1")) return "us-east-1";
  if (b.includes("east us")) return "East US";
  if (b.includes("us table")) return "US";
  return "";
}

export function flagshipScore(row) {
  const sku = String(row.sku || "").toUpperCase();
  const gpu = Number.parseInt(row.gpu_count, 10);
  const hasGpu = Number.isFinite(gpu);
  let score = 0;
  if (sku.includes("HGX")) score += 1000;
  if (hasGpu && gpu === 8) score += 800;
  if (hasGpu) score += gpu * 10;
  if (sku.includes("NVL72")) score -= 500;
  if (sku.includes("GB200") || sku.includes("GB300")) score -= 400;
  if (sku.includes("PCIE")) score -= 200;
  if (sku.includes("SXM")) score += 50;
  return score;
}

export function compareFlagship(a, b) {
  const byScore = flagshipScore(b) - flagshipScore(a);
  if (byScore) return byScore;
  const ap = priceNumber(a) == null ? 1 : 0;
  const bp = priceNumber(b) == null ? 1 : 0;
  if (ap !== bp) return ap - bp;
  return String(a.sku).localeCompare(String(b.sku)) || String(a.notes || "").localeCompare(String(b.notes || ""));
}

// PST is UTC−8, PDT is UTC−7. Returns a comparable UTC millisecond instant.
export function fetchSortKey(stamp) {
  const m = String(stamp || "").trim().match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) (PST|PDT)$/);
  if (!m) return Number.NEGATIVE_INFINITY;
  const off = m[6] === "PDT" ? 7 : 8;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] + off, +m[5]);
}

export function latestFetchRows(rows) {
  if (!rows || !rows.length) return [];
  let bestKey = Number.NEGATIVE_INFINITY;
  let bestStamp = null;
  for (const row of rows) {
    const key = fetchSortKey(row.fetched_at_pt);
    if (bestStamp == null || key > bestKey) {
      bestKey = key;
      bestStamp = row.fetched_at_pt;
    }
  }
  return rows.filter((row) => row.fetched_at_pt === bestStamp);
}

export function parseCsv(text) {
  let src = String(text || "");
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  const table = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      continue;
    }
    if (c === ",") {
      row.push(field);
      field = "";
      continue;
    }
    if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (!(row.length === 1 && row[0] === "")) table.push(row);
      row = [];
      continue;
    }
    field += c;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (!(row.length === 1 && row[0] === "")) table.push(row);
  }
  if (!table.length) return [];
  const header = table[0].map((cell) => cell.trim());
  return table.slice(1).filter((cells) => cells.some((cell) => cell !== "")).map((cells) => {
    const obj = {};
    for (let i = 0; i < header.length; i++) obj[header[i]] = cells[i] ?? "";
    return obj;
  });
}

export function buildCalendar(dates) {
  const sorted = [...new Set(dates)].filter(Boolean).sort();
  if (!sorted.length) return [];
  const have = new Set(sorted);
  const out = [];
  let cur = sorted[0];
  const end = sorted[sorted.length - 1];
  for (let guard = 0; guard < 8000 && cur <= end; guard += 1) {
    out.push({ date: cur, present: have.has(cur) });
    cur = addDays(cur, 1);
  }
  return out;
}

function baseKey(row) {
  return [row.provider, row.sku, row.gpu_count, row.billing].join("\u001f");
}

export function buildModel(days) {
  const cleaned = [...(days || [])]
    .map((day) => ({ date: day.date, rows: latestFetchRows(day.rows || []) }))
    .filter((day) => day.date)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const fileDates = cleaned.map((day) => day.date);
  const calendar = buildCalendar(fileDates).map((day) => day.date);
  const present = new Set(fileDates);
  const latestDate = fileDates.length ? fileDates[fileDates.length - 1] : null;

  const dupBases = new Set();
  const grouped = cleaned.map((day) => {
    const groups = new Map();
    for (const row of day.rows) {
      const key = baseKey(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    for (const [key, list] of groups) {
      if (list.length > 1) dupBases.add(key);
    }
    return { date: day.date, groups };
  });

  function idOf(row) {
    const key = baseKey(row);
    return dupBases.has(key) ? `${key}\u001f${row.notes}` : key;
  }

  const byDate = new Map();
  const rep = new Map();
  const firstSeen = new Map();
  const firstPriced = new Map();
  for (const day of grouped) {
    const index = new Map();
    for (const list of day.groups.values()) {
      for (const row of list) {
        const id = idOf(row);
        index.set(id, row);
        rep.set(id, row);
        if (!firstSeen.has(id)) firstSeen.set(id, day.date);
        if (!firstPriced.has(id) && priceNumber(row) != null) firstPriced.set(id, day.date);
      }
    }
    byDate.set(day.date, index);
  }

  function rowOn(date, id) {
    if (!date || !present.has(date)) return null;
    return byDate.get(date)?.get(id) ?? null;
  }

  function pointsFor(id) {
    return calendar.map((date) => {
      const inArchive = present.has(date);
      const row = inArchive ? (byDate.get(date)?.get(id) ?? null) : null;
      return { date, inArchive, value: row ? priceNumber(row) : null };
    });
  }

  function change(id, daysBack) {
    if (!latestDate) return null;
    const thenDate = addDays(latestDate, -daysBack);
    return pctChange(priceNumber(rowOn(latestDate, id)), priceNumber(rowOn(thenDate, id)));
  }

  function comparison(id, daysBack) {
    return { daysBack, ...compareOn(id, latestDate ? addDays(latestDate, -daysBack) : null) };
  }

  function compareOn(id, thenDate) {
    const now = priceNumber(rowOn(latestDate, id));
    const thenRow = rowOn(thenDate, id);
    const then = priceNumber(thenRow);
    let status;
    if (now == null) status = "no-now";
    else if (!thenDate || !present.has(thenDate)) status = "no-file";
    else if (!thenRow) status = "no-row";
    else if (then == null || then === 0) status = "no-then";
    else status = now < then ? "cheaper" : now > then ? "pricier" : "same";
    // A listing that first appears after the compared day is new, not missing. One listed with a
    // blank price back then keeps "no-then".
    if (status === "no-row" && firstSeen.get(id) > thenDate) status = "new";
    return { thenDate, now, then, pct: pctChange(now, then), status, firstPriced: firstPriced.get(id) ?? null };
  }

  function idsForFamily(family, provider, opts = {}) {
    const source = opts.latestOnly && latestDate ? byDate.get(latestDate) : rep;
    if (!source) return [];
    const ids = [];
    for (const [id, row] of source) {
      if (gpuFamily(row.sku) !== family) continue;
      if (provider && row.provider !== provider) continue;
      ids.push(id);
    }
    return ids;
  }

  function pickFlagships(ids) {
    const groups = new Map();
    for (const id of ids) {
      const row = rep.get(id);
      if (!row) continue;
      const g = `${row.provider}\u001f${billingClass(row.billing)}`;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(id);
    }
    const chosen = [];
    for (const list of groups.values()) {
      list.sort((a, b) => compareFlagship(rep.get(a), rep.get(b)));
      chosen.push(list[0]);
    }
    return chosen;
  }

  function ordered(ids) {
    return [...ids].sort((a, b) => {
      const ra = rep.get(a);
      const rb = rep.get(b);
      const p = providerRank(ra.provider) - providerRank(rb.provider);
      if (p) return p;
      if (providerRank(ra.provider) === providerRank(rb.provider)) {
        const byName = String(ra.provider).localeCompare(String(rb.provider));
        if (byName) return byName;
      }
      const bill = billingRank(billingClass(ra.billing)) - billingRank(billingClass(rb.billing));
      if (bill) return bill;
      const fa = gpuFamily(ra.sku);
      const fb = gpuFamily(rb.sku);
      const fam = familyRank(fa) - familyRank(fb);
      if (fam) return fam;
      const byFamily = fa.localeCompare(fb);
      if (byFamily) return byFamily;
      const sku = String(ra.sku).localeCompare(String(rb.sku));
      if (sku) return sku;
      return String(ra.gpu_count).localeCompare(String(rb.gpu_count), "en", { numeric: true });
    });
  }

  function families() {
    const set = new Set();
    for (const row of rep.values()) set.add(gpuFamily(row.sku));
    return [...set].sort((a, b) => familyRank(a) - familyRank(b) || a.localeCompare(b));
  }

  function providers() {
    const set = new Set();
    for (const row of rep.values()) set.add(row.provider);
    return [...set].sort((a, b) => providerRank(a) - providerRank(b) || a.localeCompare(b));
  }

  function latestRows() {
    if (!latestDate) return [];
    const index = byDate.get(latestDate);
    if (!index) return [];
    return [...index.entries()].map(([id, row]) => ({ id, row }));
  }

  return {
    latestDate,
    calendar,
    present,
    byDate,
    rep,
    idOf,
    rowOn,
    pointsFor,
    change,
    comparison,
    compareOn,
    idsForFamily,
    pickFlagships,
    ordered,
    families,
    providers,
    latestRows,
  };
}

// Every quote carries its comparison for each window, plus one per extra ref (a picked day), keyed by id.
export function benchmarkQuotes(model, refs = []) {
  return BENCHMARKS.map((family) => {
    const ids = model.ordered(
      model.pickFlagships(model.idsForFamily(family, null, { latestOnly: true })),
    );
    const quotes = ids.map((id) => {
      const latestRow = model.rowOn(model.latestDate, id);
      const row = latestRow || model.rep.get(id);
      const changes = {};
      const comparisons = {};
      for (const window of WINDOWS) {
        changes[window.id] = model.change(id, window.days);
        comparisons[window.id] = model.comparison(id, window.days);
      }
      for (const ref of refs) {
        if (ref?.kind === "date") comparisons[ref.id] = model.compareOn(id, ref.thenDate);
      }
      return {
        id,
        row,
        provider: row.provider,
        sku: row.sku,
        gpuCount: row.gpu_count,
        family,
        billing: billingClass(row.billing),
        billingLabel: billingLabel(row.billing),
        region: regionLabel(row.billing),
        price: latestRow ? priceNumber(latestRow) : null,
        changes,
        comparisons,
      };
    });
    return { family, quotes };
  });
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// Averages are derived figures, so they are rounded for display: two decimals, or four when two
// would make two different averages look the same.
export function formatAvg(value, other = null) {
  if (value == null || !Number.isFinite(value)) return null;
  const two = value.toFixed(2);
  const tooClose = other != null && other !== value && other.toFixed(2) === two;
  return `$${tooClose ? value.toFixed(4) : two}`;
}

// One GPU's benchmark quotes as a group. The level averages every quote priced today. The change
// averages only quotes priced on both days, so a quote appearing or going missing never reads as a move.
// status: cheaper | pricier | same | no-now | no-file | no-common | no-pct
export function groupAverage(card, windowId) {
  const priced = card.quotes.filter((quote) => quote.price != null);
  const comparisons = card.quotes.map((quote) => quote.comparisons[windowId]);
  const both = comparisons.filter((c) => c.now != null && c.then != null);
  const out = {
    family: card.family,
    count: priced.length,
    avg: priced.length ? mean(priced.map((quote) => quote.price)) : null,
    thenDate: comparisons[0]?.thenDate ?? null,
    same: both.length,
    nowSame: both.length ? mean(both.map((c) => c.now)) : null,
    thenSame: both.length ? mean(both.map((c) => c.then)) : null,
  };
  out.pct = pctChange(out.nowSame, out.thenSame);
  if (!priced.length) out.status = "no-now";
  else if (comparisons.some((c) => c.status === "no-file")) out.status = "no-file";
  else if (!both.length) out.status = "no-common";
  else if (out.pct == null) out.status = "no-pct";
  else out.status = out.nowSame < out.thenSame ? "cheaper" : out.nowSame > out.thenSame ? "pricier" : "same";
  return out;
}

export function describeGroupChange(group, ref, { firstDate = null, refDate = null } = {}) {
  const g = group;
  const window = { at: ref.ago, note: "", ...ref };
  const when = g.thenDate ? formatDayCompact(g.thenDate, refDate) : "";
  const whenLong = g.thenDate ? formatDay(g.thenDate) : "";
  const subset = g.same < g.count;
  const quotes = (n) => `${n} ${n === 1 ? "quote" : "quotes"}`;
  const was = formatAvg(g.thenSame, g.nowSame);
  const now = formatAvg(g.nowSame, g.thenSame);
  const out = { status: g.status, direction: "na", arrow: "", main: "", vs: "", was: "", sentence: "" };
  // The headline average matches the precision of "was" when both describe the same quotes.
  out.level = subset || g.thenSame == null ? formatAvg(g.avg) : formatAvg(g.avg, g.thenSame);
  const cannot = `Can’t compare the average with ${window.ago}`;
  if (g.status === "cheaper" || g.status === "pricier") {
    const cheaper = g.status === "cheaper";
    out.direction = g.status;
    out.arrow = cheaper ? "▼" : "▲";
    out.main = `${formatPctMagnitude(g.pct)} ${cheaper ? "cheaper" : "pricier"}`;
    out.vs = `than ${window.ago}${window.note}`;
    out.was = subset ? `same ${quotes(g.same)}: was ${was}, now ${now}` : `was ${was}`;
    out.sentence = subset
      ? `Average ${out.main} ${out.vs}: the ${quotes(g.same)} priced on both days average ${now} now and averaged ${was} on ${whenLong}.`
      : `Average ${out.main} ${out.vs}: ${now} now, was ${was} on ${whenLong}.`;
  } else if (g.status === "same") {
    out.direction = "same";
    out.arrow = "=";
    out.main = "No change";
    out.vs = `vs ${window.ago}${window.note}`;
    out.was = subset ? `same ${quotes(g.same)}: also ${was}` : `was also ${was}`;
    out.sentence = `No change in the average ${out.vs}: ${subset ? `the ${quotes(g.same)} priced on both days averaged ${was}` : `${was}`} on both days.`;
  } else if (g.status === "no-now") {
    out.main = "No prices today";
    out.sentence = "No quote for this GPU has a price today.";
  } else if (g.status === "no-file") {
    const beforeStart = firstDate && g.thenDate && g.thenDate < firstDate;
    out.main = `No snapshot ${window.at}`;
    out.was = beforeStart ? `archive starts ${formatDayCompact(firstDate, refDate)}` : `no file for ${when}`;
    out.sentence = beforeStart
      ? `${cannot}: ${whenLong} is before the archive starts on ${formatDay(firstDate)}.`
      : `${cannot}: there is no snapshot for ${whenLong}.`;
  } else if (g.status === "no-common") {
    out.main = `No quote priced both days`;
    out.was = `today and ${when}`;
    out.sentence = `${cannot}: no quote has a price both today and on ${whenLong}.`;
  } else {
    out.main = `No percent change vs ${window.ago}`;
    out.was = `avg was ${was}`;
    out.sentence = `${cannot}: the average was ${was} on ${whenLong}, so a percent change is undefined.`;
  }
  return out;
}

// The heading sparkline is a chain-linked index of the group average, so a quote joining or dropping
// out never makes the line jump. Between two plotted days it moves by the change in the average of the
// quotes priced on both days, and it is anchored so the last point is today's average ("avg $5.57").
// That equals chaining forward from the first day and scaling to today, but walking back from today
// keeps every day that still links to it. A day sharing no priced quote with the next plotted day,
// or with no file, is a gap; nothing is interpolated.
export function groupHistory(model, card) {
  const ids = card.quotes.map((quote) => quote.id);
  const pricesOn = (date) => {
    const prices = new Map();
    for (const id of ids) {
      const value = priceNumber(model.rowOn(date, id));
      if (value != null) prices.set(id, value);
    }
    return prices;
  };
  const points = model.calendar.map((date) => ({ date, inArchive: model.present.has(date), value: null }));
  if (!points.length) return points;
  let later = pricesOn(model.latestDate);
  if (!later.size) return points;
  let level = mean([...later.values()]);
  points[points.length - 1].value = level;
  for (let i = points.length - 2; i >= 0; i -= 1) {
    if (!points[i].inArchive) continue;
    const prices = pricesOn(points[i].date);
    const shared = [...prices.keys()].filter((id) => later.has(id));
    if (!shared.length) continue;
    const thenAvg = mean(shared.map((id) => prices.get(id)));
    const nextAvg = mean(shared.map((id) => later.get(id)));
    if (!nextAvg) continue;
    level *= thenAvg / nextAvg;
    points[i].value = level;
    later = prices;
  }
  return points;
}
