import {
  BENCHMARKS,
  WINDOWS,
  addDays,
  benchmarkQuotes,
  biggestMovers,
  billingClass,
  billingLabel,
  billingRank,
  buildModel,
  describeChange,
  familyRank,
  fetchSortKey,
  formatDay,
  formatDayCompact,
  formatFetch,
  formatUsd,
  formatUtc,
  gpuFamily,
  latestFetchRows,
  numberOrNull,
  parseCsv,
  priceNumber,
  providerRank,
  regionLabel,
  selectSeries,
  shortConfig,
  summarizeFamily,
  usdParts,
  weekday,
  windowById,
} from "./logic.js";

const FAMILY_BLURB = {
  H100: "Hopper",
  H200: "Hopper",
  B200: "Blackwell",
  B300: "Blackwell Ultra",
};

const PROVIDER_VAR = {
  AWS: "--c-aws",
  Azure: "--c-azure",
  CoreWeave: "--c-coreweave",
  Lambda: "--c-lambda",
  Nebius: "--c-nebius",
};

const FAMILY_VAR = {
  H100: "--c-h100",
  H200: "--c-h200",
  B200: "--c-b200",
  B300: "--c-b300",
};

const BILLING_SHORT = { "on-demand": "", spot: " spot", "low-priority": " low pri." };

const COLUMNS = [
  { key: "family", label: "GPU" },
  { key: "provider", label: "Provider" },
  { key: "sku", label: "Configuration" },
  { key: "billing", label: "Billing" },
  { key: "price", label: "$/GPU-hr", numeric: true, title: "US dollars per GPU-hour" },
  { key: "instance", label: "$/instance-hr", numeric: true, title: "US dollars per instance-hour" },
  { key: "change", label: "Change", title: "Change against the selected earlier day" },
];

const LIST_SORTS = [
  ["family:asc", "GPU"],
  ["price:asc", "Price, low to high"],
  ["price:desc", "Price, high to low"],
  ["move:desc", "Biggest change"],
  ["provider:asc", "Provider"],
];

const LIST_PAGE = 12;
const MOVERS_PAGE = 5;

const state = {
  view: "gpu",
  gpu: "H100",
  provider: "AWS",
  billing: { "on-demand": true, spot: true, "low-priority": true },
  scope: "flagship",
  axis: "zero",
  vs: null,
  hidden: new Set(),
  emph: null,
  valuesSeries: 0,
  moversAll: false,
  table: { q: "", provider: "all", gpu: "all", billing: "all", sort: "family", dir: "asc", showAll: false },
};

const chart = { hoverDate: null, lastWidth: 0, series: [] };
const openDetails = new Set();
const wideTable = window.matchMedia("(min-width: 1080px)");
const coarse = window.matchMedia("(hover: none), (pointer: coarse)");
let model = null;
let manifest = null;
let tableData = [];
let priceStamp = "";
let historyReady = false;

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "title") node.title = value;
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  for (const child of [].concat(children)) {
    if (child == null || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function svgEl(name, attrs = {}, style = null) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    node.setAttribute(key, String(value));
  }
  if (style) Object.assign(node.style, style);
  return node;
}

function providerColor(name) {
  return `var(${PROVIDER_VAR[name] || "--c-other"})`;
}

function familyColor(name) {
  return `var(${FAMILY_VAR[name] || "--c-other"})`;
}

function seriesColor(series) {
  return state.view === "provider" ? familyColor(series.family) : providerColor(series.provider);
}

function pageBase() {
  const url = new URL(document.baseURI);
  if (!url.pathname.endsWith("/")) {
    const last = url.pathname.split("/").pop();
    if (!last.includes(".")) url.pathname += "/";
  }
  return url.href;
}

function asset(path) {
  return new URL(path, pageBase()).href;
}

function safeHttpUrl(raw) {
  const source = String(raw || "").trim();
  if (!source) return null;
  try {
    const url = new URL(source.includes(" ") ? source.replace(/ /g, "%20") : source);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.href;
  } catch {
    return null;
  }
}

function reduceMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/* ---------- URL state ---------- */

function readState() {
  const params = new URLSearchParams(location.search);
  const view = params.get("view") === "provider" ? "provider" : "gpu";
  const gpu = params.get("gpu") || "H100";
  const provider = params.get("provider") || "AWS";
  const scope = params.get("scope") === "all" ? "all" : "flagship";
  const axis = params.get("axis") === "fit" ? "fit" : "zero";
  const vs = windowById(params.get("vs")) ? params.get("vs") : null;
  const rawBilling = params.get("billing");
  let billing = { "on-demand": true, spot: true, "low-priority": true };
  if (rawBilling) {
    const set = new Set(rawBilling.split(",").map((part) => part.trim()).filter(Boolean));
    billing = {
      "on-demand": set.has("on-demand") || set.has("od"),
      spot: set.has("spot"),
      "low-priority": set.has("low-priority") || set.has("low"),
    };
  }
  Object.assign(state, { view, gpu, provider, scope, axis, billing, vs });
}

function syncUrl() {
  const url = new URL(location.href);
  const set = (key, value, fallback) => {
    if (value == null || value === fallback) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  };
  set("vs", state.vs, defaultWindow());
  set("view", state.view, "gpu");
  set("gpu", state.gpu, "H100");
  set("provider", state.view === "provider" ? state.provider : null, null);
  const enabled = ["on-demand", "spot", "low-priority"].filter((key) => state.billing[key]);
  set("billing", enabled.length === 3 ? null : enabled.join(","), null);
  set("scope", state.scope, "flagship");
  set("axis", state.axis, "zero");
  const next = url.pathname + url.search + url.hash;
  if (next !== location.pathname + location.search + location.hash) {
    history.replaceState(null, "", next);
  }
}

/* ---------- theme ---------- */

function applyTheme(theme, { persist = true } = {}) {
  document.documentElement.setAttribute("data-theme", theme);
  const button = document.getElementById("theme-toggle");
  const label = theme === "dark" ? "Use light theme" : "Use dark theme";
  button.setAttribute("aria-label", label);
  document.getElementById("theme-label").textContent = label;
  document.getElementById("theme-color").setAttribute("content", theme === "dark" ? "#101210" : "#f3f0e8");
  if (persist) {
    try { localStorage.setItem("gpu-index-theme", theme); } catch { /* private mode */ }
  }
}

function currentTheme() {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/* ---------- loading ---------- */

async function fetchDay(date) {
  const file = await fetch(asset(`data/snapshots/${date}.csv`), { cache: "no-cache" });
  if (!file.ok) throw new Error(`data/snapshots/${date}.csv returned ${file.status}`);
  return { date, rows: latestFetchRows(parseCsv(await file.text())) };
}

// The latest day and the four comparison days are enough for everything except the chart,
// so they load first and the rest of the archive follows.
async function loadArchive(onFirst) {
  const response = await fetch(asset("data/manifest.json"), { cache: "no-cache" });
  if (!response.ok) throw new Error(`data/manifest.json returned ${response.status}`);
  const body = await response.json();
  if (!body || !Array.isArray(body.dates) || body.dates.length === 0) {
    throw new Error("data/manifest.json has no dates");
  }
  const dates = [...new Set(body.dates)].sort();
  const latest = dates.at(-1);
  const listed = new Set(dates);
  const firstDates = [latest, ...WINDOWS.map((window) => addDays(latest, -window.days))].filter((date) => listed.has(date));
  const first = await Promise.all([...new Set(firstDates)].map(fetchDay));
  onFirst({ manifest: body, dates, model: buildModel(first) });
  const loaded = new Set(first.map((day) => day.date));
  const rest = await Promise.all(dates.filter((date) => !loaded.has(date)).map(fetchDay));
  return { manifest: body, dates, model: buildModel([...first, ...rest]) };
}

function showError(error) {
  const message = el("p", {
    class: "banner",
    text: `The price archive didn’t load. Serve this folder over HTTP (opening the file directly will not work). ${error.message || ""}`.trim(),
  });
  if (!model) {
    document.getElementById("dateline").textContent = "archive unavailable";
    document.getElementById("tiles").replaceChildren(message);
    document.getElementById("movers").replaceChildren();
    document.getElementById("cards").replaceChildren();
  } else {
    document.getElementById("chart").replaceChildren(message);
  }
}

/* ---------- shared pieces ---------- */

function currentWindow() {
  return windowById(state.vs) || WINDOWS[2];
}

function windowAvailable(window) {
  return model.present.has(addDays(model.latestDate, -window.days));
}

function defaultWindow() {
  if (!model) return "1m";
  for (const id of ["1m", "1w", "1d"]) {
    if (windowAvailable(windowById(id))) return id;
  }
  return "1d";
}

function firstDate() {
  return manifest?.dates ? [...manifest.dates].sort()[0] : null;
}

function describe(comparison, window = currentWindow()) {
  return describeChange(comparison, window, { firstDate: firstDate(), refDate: model.latestDate });
}

function priceNode(value, { pad = 4, cls = "px", missing = "Not listed" } = {}) {
  const parts = usdParts(value, pad);
  if (!parts) {
    const node = el("span", { class: `${cls} na` });
    node.append(el("span", { "aria-hidden": "true", text: "—" }), el("span", { class: "sr-only", text: missing }));
    return node;
  }
  const node = el("span", { class: cls, text: parts.text });
  if (parts.pad) node.append(el("span", { class: "pad", "aria-hidden": "true", text: parts.pad }));
  return node;
}

// Direction in words and an arrow, the comparison day, and the earlier price. Never a bare signed percent.
function changeNode(comparison, window = currentWindow(), tag = "span") {
  const d = describe(comparison, window);
  const wrap = el(tag, { class: `chg ${d.direction}` });
  const main = el("span", { class: "chg-main", "aria-hidden": "true" });
  if (d.arrow) main.append(el("span", { class: "chg-arrow", text: d.arrow }));
  main.append(el("span", { class: "chg-what", text: d.main }));
  if (d.vs) main.append(" ", el("span", { class: "chg-vs", text: d.vs }));
  wrap.append(main);
  if (d.was) wrap.append(el("span", { class: "chg-was", "aria-hidden": "true", text: d.was }));
  wrap.append(el("span", { class: "sr-only", text: d.sentence }));
  return wrap;
}

function compareControl(id) {
  const wrap = el("div", { class: "compare-control" });
  const labelId = `${id}-label`;
  wrap.append(el("span", { class: "control-label", id: labelId, text: "Changes vs" }));
  const group = el("div", { class: "chips", role: "group", "aria-labelledby": labelId });
  for (const window of WINDOWS) {
    const available = windowAvailable(window);
    const button = el("button", {
      type: "button",
      class: available ? "chip" : "chip unavail",
      "data-window": window.id,
      "aria-pressed": window.id === state.vs ? "true" : "false",
      title: available
        ? `Compare with ${formatDay(addDays(model.latestDate, -window.days))}`
        : `No snapshot on ${formatDay(addDays(model.latestDate, -window.days))} yet`,
      text: window.ago,
    });
    button.addEventListener("click", () => setWindow(window.id));
    group.append(button);
  }
  wrap.append(group);
  return wrap;
}

function updateCompareControls() {
  for (const button of document.querySelectorAll("[data-window]")) {
    button.setAttribute("aria-pressed", button.dataset.window === state.vs ? "true" : "false");
  }
}

function setWindow(id) {
  if (state.vs === id) return;
  state.vs = id;
  state.moversAll = false;
  updateCompareControls();
  renderTiles();
  renderMovers();
  renderCards();
  renderTable();
  syncUrl();
}

/* ---------- masthead ---------- */

function renderMeta() {
  const rows = model.latestRows();
  priceStamp = rows[0]?.row.fetched_at_pt || manifest.latest_fetch_pt || "";
  const day = priceStamp.slice(0, 10);
  const dateline = document.getElementById("dateline");
  const time = priceStamp.slice(11);
  if (day && weekday(day)) {
    dateline.replaceChildren(
      el("span", { class: "long", text: `${weekday(day)}, ${formatFetch(priceStamp)}` }),
      el("span", { class: "short", "aria-hidden": "true", text: `${weekday(day).slice(0, 3)} ${formatDay(day, { short: true })}, ${time}` }),
    );
  } else {
    dateline.textContent = formatFetch(priceStamp);
  }
  const dates = [...manifest.dates].sort();
  const meta = document.getElementById("dateline-meta");
  meta.replaceChildren(
    `${dates.length} daily snapshots since ${formatDay(dates[0], { short: true })} · `,
    el("a", { href: `data/snapshots/${model.latestDate}.csv`, text: "Today’s CSV" }),
  );
  const ageHours = (Date.now() - fetchSortKey(priceStamp)) / 3.6e6;
  const stale = document.getElementById("stale");
  stale.hidden = !(ageHours > 36);
  if (!stale.hidden) {
    stale.textContent = `No new snapshot for ${Math.floor(ageHours / 24)} days. These are the most recent prices on file.`;
  }
  document.title = `GPU Price Index — prices as of ${formatDay(model.latestDate)}`;
  document.getElementById("table-dek").textContent =
    `Every row from the ${formatFetch(priceStamp)} fetch, including smaller configurations and SKUs with no listed price.`;
  const csv = document.getElementById("latest-csv");
  csv.href = `data/snapshots/${model.latestDate}.csv`;
  csv.textContent = `${model.latestDate}.csv`;
  document.getElementById("footer-meta").textContent =
    `Prices as of ${formatFetch(priceStamp)}. Manifest written ${formatUtc(manifest.updated_at)}.`;
}

/* ---------- at a glance ---------- */

function joinNames(names) {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function renderTiles() {
  const root = document.getElementById("tiles");
  root.removeAttribute("aria-busy");
  const window = currentWindow();
  const cards = benchmarkQuotes(model);
  const prices = cards.flatMap((card) => card.quotes.map((quote) => quote.price)).filter((price) => price != null);
  const scaleMax = prices.length ? Math.max(...prices) : 1;
  const list = el("ul", { class: "tile-list" });
  for (const card of cards) {
    const s = summarizeFamily(card, window.id);
    const tile = el("li", { class: "tile" });
    tile.append(el("div", { class: "tile-h" }, [
      el("h3", { text: card.family }),
      el("span", { class: "tile-arch", text: FAMILY_BLURB[card.family] || "" }),
    ]));
    if (s.onDemand.low) {
      tile.append(el("p", { class: "tile-label", text: "On-demand from" }));
      const price = el("p", { class: "tile-price" }, [priceNode(s.onDemand.low.price, { pad: 0, cls: "tile-num" })]);
      price.append(el("span", { class: "tile-unit", text: "/GPU-hr" }));
      tile.append(price);
      tile.append(el("p", { class: "tile-who", text: joinNames(s.onDemand.low.quotes.map((quote) => quote.provider)) }));
    } else {
      tile.append(el("p", { class: "tile-label", text: "On-demand" }));
      tile.append(el("p", { class: "tile-price na", text: "Not listed" }));
    }

    const strip = el("div", { class: "strip", "aria-hidden": "true" });
    const onDemand = card.quotes.filter((quote) => quote.price != null && quote.billing === "on-demand");
    if (onDemand.length > 1) {
      const span = el("span", { class: "strip-span" });
      span.style.left = `${(s.onDemand.low.price / scaleMax) * 100}%`;
      span.style.width = `${((s.onDemand.max - s.onDemand.low.price) / scaleMax) * 100}%`;
      strip.append(span);
    }
    for (const quote of card.quotes) {
      if (quote.price == null) continue;
      const dot = el("span", { class: quote.billing === "on-demand" ? "strip-dot" : "strip-dot hollow" });
      dot.style.left = `${(quote.price / scaleMax) * 100}%`;
      strip.append(dot);
    }
    tile.append(strip);

    if (s.onDemand.count > 1) {
      tile.append(el("p", { class: "tile-range", text: `${formatUsd(s.onDemand.low.price)} to ${formatUsd(s.onDemand.max)} across ${s.onDemand.providers} providers` }));
    } else if (s.onDemand.count === 1) {
      tile.append(el("p", { class: "tile-range", text: "1 provider lists an on-demand price" }));
    }
    tile.append(el("p", { class: "tile-spot" }, s.spot.low
      ? [s.spot.count > 1 ? "Spot from " : "Spot ", el("strong", { text: formatUsd(s.spot.low.price) }), ` · ${joinNames(s.spot.low.quotes.map((quote) => quote.provider))}`]
      : ["No spot price listed"]));

    const trend = el("p", { class: "tile-trend" });
    trend.append(el("span", { class: "tile-trend-vs", text: `vs ${window.ago}: ` }));
    const bits = [];
    if (s.counts.pricier) bits.push(el("span", { class: "pricier" }, [el("span", { "aria-hidden": "true", text: "▲ " }), `${s.counts.pricier} pricier`]));
    if (s.counts.cheaper) bits.push(el("span", { class: "cheaper" }, [el("span", { "aria-hidden": "true", text: "▼ " }), `${s.counts.cheaper} cheaper`]));
    if (s.counts.same) bits.push(el("span", {}, `${s.counts.same} unchanged`));
    if (s.counts.na) bits.push(el("span", { class: "muted" }, `${s.counts.na} can’t compare`));
    bits.forEach((bit, index) => {
      if (index) trend.append(" · ");
      trend.append(bit);
    });
    tile.append(trend, tileTrendShort(s.counts, window));

    const go = el("button", { type: "button", class: "tile-go" }, [
      el("span", { "aria-hidden": "true", text: "Chart" }),
      el("span", { class: "sr-only", text: `Show ${card.family} prices on the chart` }),
    ]);
    go.addEventListener("click", () => showOnChart(card.family));
    tile.append(go);
    list.append(tile);
  }
  const note = el("p", { class: "tiles-note" }, [
    el("span", { class: "strip-key", "aria-hidden": "true" }, [el("span", { class: "strip-dot" }), " on-demand ", el("span", { class: "strip-dot hollow" }), " spot"]),
    ` Each dot is one provider’s flagship price, on one $0 to ${formatUsd(scaleMax)} scale.`,
  ]);
  root.replaceChildren(list, note);
}

// Narrow tiles have room for the moves only; unchanged and uncomparable counts stay in the wide variant.
function tileTrendShort(counts, window) {
  const line = el("p", { class: "tile-trend-short" });
  const moved = [];
  if (counts.pricier) moved.push(el("span", { class: "pricier" }, [el("span", { "aria-hidden": "true", text: "▲ " }), `${counts.pricier} pricier`]));
  if (counts.cheaper) moved.push(el("span", { class: "cheaper" }, [el("span", { "aria-hidden": "true", text: "▼ " }), `${counts.cheaper} cheaper`]));
  if (moved.length) {
    moved.forEach((bit, index) => {
      if (index) line.append(" ");
      line.append(bit);
    });
    line.append(" ", el("span", { class: "tile-trend-vs", text: `vs ${window.ago}` }));
  } else if (counts.same) {
    line.append(el("span", { text: `No price moves vs ${window.ago}` }));
  } else {
    line.append(el("span", { class: "tile-trend-vs", text: `Can’t compare with ${window.ago}` }));
  }
  return line;
}

function quoteName(quote) {
  return `${quote.provider} ${quote.family} ${quote.billingLabel.toLowerCase()}`;
}

function renderMovers() {
  const root = document.getElementById("movers");
  const window = currentWindow();
  const thenDate = addDays(model.latestDate, -window.days);
  const cards = benchmarkQuotes(model);
  const all = cards.flatMap((card) => card.quotes);
  const moved = biggestMovers(cards, window.id);
  const head = el("div", { class: "movers-h" }, [
    el("h3", { class: "movers-title", id: "movers-title", text: "Biggest price moves" }),
    el("p", { class: "movers-sub", text: `Benchmark prices today vs ${window.ago} (${formatDay(thenDate, { short: true })})` }),
  ]);
  const focusedWindow = document.activeElement?.closest?.("#movers [data-window]")?.dataset.window;
  const parts = [head, compareControl("compare-movers")];
  if (!moved.length) {
    let text = `No benchmark price changed vs ${window.ago}.`;
    if (!model.present.has(thenDate)) {
      text = thenDate < firstDate()
        ? `Can’t compare yet: the archive starts on ${formatDay(firstDate())}, so there is no snapshot for ${formatDay(thenDate)}. Pick a shorter window.`
        : `Can’t compare: there is no snapshot for ${formatDay(thenDate)}. Pick another window.`;
    }
    parts.push(el("p", { class: "movers-empty", text }));
  } else {
    const shown = state.moversAll ? moved : moved.slice(0, MOVERS_PAGE);
    const maxPct = Math.max(...moved.map((quote) => Math.abs(quote.comparisons[window.id].pct)));
    const list = el("ol", { class: "mover-list" });
    for (const quote of shown) {
      const c = quote.comparisons[window.id];
      const button = el("button", { type: "button", class: "mover" });
      button.append(el("span", { class: "mover-top" }, [
        el("span", { class: "mover-name" }, [
          el("span", { class: "pip", "aria-hidden": "true", style: `background:${providerColor(quote.provider)}` }),
          el("strong", { text: `${quote.provider} ${quote.family}` }),
          ` ${quote.billingLabel.toLowerCase()}`,
        ]),
        priceNode(quote.price, { pad: 0, cls: "mover-price" }),
      ]));
      const bar = el("span", { class: `mover-bar ${c.status}`, "aria-hidden": "true" }, [el("span")]);
      bar.style.setProperty("--w", `${Math.max(3, (Math.abs(c.pct) / maxPct) * 100)}%`);
      button.append(bar);
      button.append(changeNode(c, window));
      button.append(el("span", { class: "sr-only", text: ". Show on the chart." }));
      button.addEventListener("click", () => showOnChart(quote.family, quote));
      list.append(el("li", {}, [button]));
    }
    parts.push(list);
    if (moved.length > MOVERS_PAGE) {
      const more = el("button", {
        type: "button",
        class: "text-btn",
        "aria-expanded": state.moversAll ? "true" : "false",
        text: state.moversAll ? "Show fewer" : `Show all ${moved.length} moves`,
      });
      more.addEventListener("click", () => {
        state.moversAll = !state.moversAll;
        renderMovers();
        document.querySelector("#movers .text-btn")?.focus();
      });
      parts.push(more);
    }
  }
  const same = all.filter((quote) => quote.comparisons[window.id].status === "same").length;
  const na = all.length - moved.length - same;
  const foot = [`${moved.length} of ${all.length} benchmark prices moved`, `${same} unchanged`];
  if (na) foot.push(`${na} can’t be compared`);
  parts.push(el("p", { class: "movers-foot", text: `${foot.join(", ")}.` }));
  root.replaceChildren(...parts);
  if (focusedWindow) root.querySelector(`[data-window="${focusedWindow}"]`)?.focus();
}

/* ---------- provider cards ---------- */

function renderCards() {
  const root = document.getElementById("cards");
  root.removeAttribute("aria-busy");
  const window = currentWindow();
  const nodes = [];
  for (const card of benchmarkQuotes(model)) {
    const article = el("article", { class: "card", "aria-labelledby": `card-${card.family}` });
    const button = el("button", { type: "button", class: "text-btn" }, [
      el("span", { "aria-hidden": "true", text: "Show chart" }),
      el("span", { class: "sr-only", text: `Show ${card.family} on the chart` }),
    ]);
    button.addEventListener("click", () => showOnChart(card.family));
    article.append(el("div", { class: "card-h" }, [
      el("div", {}, [
        el("h3", { id: `card-${card.family}`, text: card.family }),
        el("p", { text: FAMILY_BLURB[card.family] || "Flagship" }),
      ]),
      button,
    ]));
    const grid = el("div", { class: "quotes" });
    grid.append(el("div", { class: "quote head", "aria-hidden": "true" }, [
      el("span", { class: "bill", text: "Billing" }),
      el("span", { class: "px", text: "$/GPU-hr" }),
      el("span", { class: "chg-h", text: `Change vs ${window.ago}` }),
    ]));
    let previous = null;
    for (const quote of card.quotes) {
      if (quote.provider !== previous) {
        const label = el("div", { class: "prov" });
        label.append(el("span", { class: "pip", "aria-hidden": "true", style: `background:${providerColor(quote.provider)}` }));
        label.append(el("span", { text: quote.provider }));
        if (quote.region) label.append(el("span", { class: "region", text: quote.region }));
        grid.append(label);
        previous = quote.provider;
      }
      const row = el("div", {
        class: "quote",
        title: `${quote.sku}${quote.gpuCount ? ` · ${quote.gpuCount} GPUs` : ""} · ${quote.row.billing}`,
      });
      row.dataset.family = quote.family;
      row.dataset.provider = quote.provider;
      row.dataset.billing = quote.billing;
      row.append(el("span", { class: "bill", text: quote.billingLabel }));
      row.append(priceNode(quote.price));
      row.append(changeNode(quote.comparisons[window.id], window));
      grid.append(row);
    }
    if (!card.quotes.length) grid.append(el("p", { class: "empty", text: "No rows in the latest snapshot." }));
    article.append(grid);
    nodes.push(article);
  }
  root.replaceChildren(...nodes);
}

function showOnChart(family, quote = null) {
  const patch = { view: "gpu", gpu: family };
  if (quote && !state.billing[quote.billing]) patch.billing = { ...state.billing, [quote.billing]: true };
  setChart(patch);
  if (quote) {
    state.emph = quote.id;
    applyEmphasis();
    renderLegendExtras();
  }
  document.getElementById("history").scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
  document.querySelector("#chart svg")?.focus({ preventScroll: true });
}

/* ---------- chart controls ---------- */

function chipGroup(label, items, onPick, { id = null, hideLabel = false } = {}) {
  const wrap = el("div", { class: "control-block", id });
  const labelId = `label-${label.toLowerCase().replace(/\s+/g, "-")}`;
  wrap.append(el("span", { class: hideLabel ? "control-label sr-only" : "control-label", id: labelId, text: label }));
  const group = el("div", { class: "chips", role: "group", "aria-labelledby": labelId });
  for (const [value, text, buttonId] of items) {
    const button = el("button", { type: "button", class: "chip", id: buttonId, text });
    button.addEventListener("click", () => onPick(value));
    group.append(button);
  }
  wrap.append(group);
  return wrap;
}

function press(id, on) {
  const node = document.getElementById(id);
  if (node) node.setAttribute("aria-pressed", on ? "true" : "false");
}

function renderControls() {
  const root = document.getElementById("chart-controls");
  const view = chipGroup("View", [["gpu", "By GPU", "view-gpu"], ["provider", "By provider", "view-provider"]], (value) => setChart({ view: value }));

  const gpus = chipGroup("GPU", BENCHMARKS.map((family) => [family, family, `gpu-${family}`]), (family) => setChart({ view: "gpu", gpu: family }), { id: "gpu-switch" });
  const more = el("select", { id: "gpu-more", class: "chip-select", "aria-label": "Other GPUs" });
  more.append(el("option", { value: "", text: "More" }));
  for (const family of model.families()) {
    if (!BENCHMARKS.includes(family)) more.append(el("option", { value: family, text: family }));
  }
  more.addEventListener("change", () => {
    if (more.value) setChart({ view: "gpu", gpu: more.value });
  });
  gpus.querySelector(".chips").append(more);

  const providers = chipGroup("Provider", model.providers().map((provider) => [provider, provider, `provider-${provider}`]), (provider) => setChart({ view: "provider", provider }), { id: "provider-switch" });

  const bills = chipGroup("Billing", [
    ["on-demand", "On-demand", "bill-on-demand"],
    ["spot", "Spot", "bill-spot"],
    ["low-priority", "Low priority", "bill-low-priority"],
  ], (id) => setChart({ billing: { ...state.billing, [id]: !state.billing[id] } }));

  const options = chipGroup("Show", [
    ["scope", "All configurations", "scope-all"],
    ["fit", "Fit axis to lines", "axis-fit"],
  ], (value) => {
    if (value === "scope") setChart({ scope: state.scope === "all" ? "flagship" : "all" });
    else setChart({ axis: state.axis === "fit" ? "zero" : "fit" }, { resetHidden: false });
  });

  root.replaceChildren(
    el("div", { class: "controls-row" }, [view, gpus, providers]),
    el("div", { class: "controls-row" }, [bills, options]),
  );
  updateControls();
}

function updateControls() {
  press("view-gpu", state.view === "gpu");
  press("view-provider", state.view === "provider");
  for (const family of BENCHMARKS) press(`gpu-${family}`, state.view === "gpu" && state.gpu === family);
  const more = document.getElementById("gpu-more");
  if (more) {
    more.value = BENCHMARKS.includes(state.gpu) ? "" : state.gpu;
    more.classList.toggle("on", !BENCHMARKS.includes(state.gpu));
  }
  const gpuSwitch = document.getElementById("gpu-switch");
  const providerSwitch = document.getElementById("provider-switch");
  if (gpuSwitch) gpuSwitch.hidden = state.view !== "gpu";
  if (providerSwitch) providerSwitch.hidden = state.view !== "provider";
  for (const provider of model.providers()) press(`provider-${provider}`, state.provider === provider);
  press("bill-on-demand", state.billing["on-demand"]);
  press("bill-spot", state.billing.spot);
  press("bill-low-priority", state.billing["low-priority"]);
  press("scope-all", state.scope === "all");
  press("axis-fit", state.axis === "fit");
}

function setChart(patch, options = {}) {
  Object.assign(state, patch);
  if (options.resetHidden !== false) state.hidden = new Set();
  state.emph = null;
  state.valuesSeries = 0;
  chart.hoverDate = null;
  if (!historyReady) return;
  updateControls();
  drawChart();
  syncUrl();
}

function chartSeries() {
  return selectSeries(model, {
    view: state.view,
    gpu: state.gpu,
    provider: state.provider,
    billing: state.billing,
    scope: state.scope,
  });
}

function captionFor(count) {
  const subject = state.view === "provider" ? `${state.provider}, benchmark GPUs` : state.gpu;
  if (!count) return `${subject}: nothing to plot.`;
  const scope = state.scope === "all" ? "all configurations" : "flagship configurations";
  const axis = state.axis === "zero" ? "axis from $0" : "axis fitted to the lines";
  return `${subject} · US dollars per GPU-hour · ${scope} · ${axis}`;
}

function undrawnNote() {
  if (state.view !== "gpu" || state.scope !== "flagship") return "";
  const card = benchmarkQuotes(model).find((item) => item.family === state.gpu);
  if (!card) return "";
  const missing = card.quotes.filter((quote) => quote.price == null && state.billing[quote.billing]);
  if (!missing.length) return "";
  return `Not drawn, because the latest price is blank: ${missing.map((quote) => `${quote.provider} ${quote.billingLabel.toLowerCase()}`).join(", ")}.`;
}

/* ---------- chart drawing ---------- */

function linePath(points, x, y) {
  let path = "";
  let drawing = false;
  for (const point of points) {
    if (point.value == null) {
      drawing = false;
      continue;
    }
    path += `${drawing ? "L" : "M"}${x(point.date).toFixed(2)} ${y(point.value).toFixed(2)}`;
    drawing = true;
  }
  return path;
}

function yDomain(series) {
  const values = [];
  for (const item of series) {
    if (state.hidden.has(item.id)) continue;
    for (const point of item.points) if (point.value != null) values.push(point.value);
  }
  if (!values.length) return null;
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (state.axis === "zero") min = Math.min(0, min);
  if (max === min) {
    const pad = Math.abs(max) * 0.08 || 1;
    max += pad;
    if (state.axis !== "zero") min -= pad;
  } else {
    const pad = (max - min) * (state.axis === "zero" ? 0.06 : 0.08);
    max += pad;
    if (state.axis !== "zero") min = Math.max(0, min - pad);
  }
  if (!(max > min)) max = min + 1;
  return { min, max };
}

function axisTicks(min, max) {
  const span = max - min || 1;
  const rough = span / 5;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const residual = rough / mag;
  const nice = residual >= 7 ? 10 : residual >= 3 ? 5 : residual >= 1.5 ? 2 : 1;
  const step = nice * mag || 1;
  const start = Math.ceil(min / step - 1e-9) * step;
  const ticks = [];
  for (let value = start; value <= max + step * 1e-6 && ticks.length < 9; value += step) {
    const rounded = Number((Math.round(value / step) * step).toFixed(6));
    if (rounded < min - 1e-6 || rounded > max + 1e-6) continue;
    if (!ticks.length || Math.abs(ticks[ticks.length - 1] - rounded) > step * 0.4) ticks.push(rounded);
  }
  return ticks;
}

function formatTick(value) {
  const digits = Math.abs(value) >= 10 ? 1 : 2;
  return `$${Number(value.toFixed(digits))}`;
}

function shortDate(iso) {
  return formatDayCompact(iso, iso);
}

function labelIndexes(count, plotWidth) {
  if (count <= 1) return [0];
  const fit = Math.max(2, Math.min(7, Math.floor(plotWidth / 76)));
  const want = Math.min(count, fit);
  const set = new Set();
  for (let i = 0; i < want; i += 1) set.add(Math.round((i * (count - 1)) / (want - 1)));
  return [...set].sort((a, b) => a - b);
}

function endLabelText(series) {
  const base = state.view === "provider" ? series.family : series.provider;
  const parts = series.label.split(" · ");
  const config = parts.length > 2 ? ` ${shortConfig(series.row)}` : "";
  return `${base}${BILLING_SHORT[series.billing] || ""}${config}`;
}

function ensureTooltip(frame) {
  let tip = frame.querySelector(".tooltip");
  if (!tip) {
    tip = el("div", { class: "tooltip", hidden: true });
    frame.append(tip);
  }
  return tip;
}

function drawChart() {
  if (!model || !historyReady) return;
  const frame = document.getElementById("chart");
  const width = Math.round(frame.clientWidth);
  if (width < 40) {
    if (!frame.dataset.waited) {
      frame.dataset.waited = "1";
      requestAnimationFrame(() => drawChart());
    }
    return;
  }
  frame.dataset.waited = "";
  chart.lastWidth = width;
  const series = chartSeries();
  chart.series = series;
  const visible = series.filter((item) => !state.hidden.has(item.id));
  document.getElementById("chart-caption").textContent = captionFor(series.length);
  document.getElementById("chart-footnote").textContent = undrawnNote();
  renderKey();

  const compact = width < 640;
  const height = compact ? 280 : 400;
  const calendar = model.calendar;
  const lastDate = calendar.at(-1);
  const domain = yDomain(series);

  const labelled = !compact && visible.length > 0 && visible.length <= 10;
  const labels = labelled
    ? visible.map((item) => {
      const index = item.points.findLastIndex((point) => point.value != null);
      if (index < 0) return null;
      const point = item.points[index];
      return { item, point, text: `${endLabelText(item)} ${formatUsd(point.value)}` };
    }).filter(Boolean)
    : [];
  const longest = labels.reduce((max, label) => Math.max(max, label.text.length), 0);
  const margin = {
    top: 22,
    right: labels.length ? Math.min(190, Math.round(longest * 6.7) + 18) : 14,
    bottom: 30,
    left: compact ? 40 : 48,
  };
  const plotLeft = margin.left;
  const plotRight = width - margin.right;
  const plotTop = margin.top;
  const plotBottom = height - margin.bottom;
  const plotW = Math.max(10, plotRight - plotLeft);
  const plotH = Math.max(10, plotBottom - plotTop);
  const indexOf = new Map(calendar.map((date, index) => [date, index]));
  const x = (date) => {
    if (calendar.length <= 1) return plotLeft + plotW / 2;
    return plotLeft + (indexOf.get(date) / (calendar.length - 1)) * plotW;
  };
  const y = domain
    ? (value) => plotTop + (1 - (value - domain.min) / (domain.max - domain.min)) * plotH
    : () => plotBottom;

  const hadFocus = document.activeElement === frame.querySelector("svg");
  const tip = frame.querySelector(".tooltip");
  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    tabindex: "0",
    "aria-label": `Line chart: ${captionFor(series.length)}. ${visible.length} lines from ${formatDay(calendar[0])} to ${formatDay(lastDate)}.`,
    "aria-describedby": "chart-help",
  });
  svg.style.width = "100%";
  svg.style.height = `${height}px`;
  const mono = "IBM Plex Mono, ui-monospace, monospace";

  if (!series.length || !domain) {
    const text = svgEl("text", {
      x: width / 2,
      y: height / 2,
      "text-anchor": "middle",
      "font-size": "14",
      "font-family": "IBM Plex Sans, sans-serif",
    }, { fill: "var(--muted)" });
    text.textContent = !series.length ? "No listed prices for this selection." : "Every line is hidden. Turn one back on in the legend.";
    svg.append(text);
  } else {
    const grid = svgEl("g");
    const plots = svgEl("g", { class: "plots" });
    const axes = svgEl("g");
    for (const tick of axisTicks(domain.min, domain.max)) {
      const yy = y(tick);
      grid.append(svgEl("line", { x1: plotLeft, x2: plotRight, y1: yy, y2: yy }, { stroke: "var(--chart-grid)" }));
      const label = svgEl("text", {
        x: plotLeft - 8, y: yy + 4, "text-anchor": "end", "font-size": "11", "font-family": mono,
      }, { fill: "var(--muted)" });
      label.textContent = formatTick(tick);
      axes.append(label);
    }
    const unit = svgEl("text", { x: plotLeft - 8, y: 11, "text-anchor": "start", "font-size": "10.5", "font-family": mono }, { fill: "var(--faint)" });
    unit.textContent = "$ per GPU-hour";
    axes.append(unit);
    axes.append(svgEl("line", { x1: plotLeft, x2: plotRight, y1: plotBottom, y2: plotBottom }, { stroke: "var(--line-strong)" }));
    for (const index of labelIndexes(calendar.length, plotW)) {
      const date = calendar[index];
      const label = svgEl("text", {
        x: x(date),
        y: plotBottom + 19,
        "text-anchor": index === 0 ? "start" : index === calendar.length - 1 ? "end" : "middle",
        "font-size": "11",
        "font-family": mono,
      }, { fill: "var(--muted)" });
      label.textContent = shortDate(date);
      axes.append(label);
    }

    series.forEach((item, index) => {
      if (state.hidden.has(item.id)) return;
      const color = seriesColor(item);
      const group = svgEl("g", { class: "series", "data-i": index });
      const path = svgEl("path", {
        d: linePath(item.points, x, y),
        fill: "none",
        "stroke-width": item.variant ? 1.6 : 2,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "stroke-opacity": item.variant ? 0.85 : 1,
      }, { stroke: color });
      if (item.dash) path.setAttribute("stroke-dasharray", item.dash);
      group.append(path);
      const lastIndex = item.points.findLastIndex((entry) => entry.value != null);
      item.points.forEach((point, i) => {
        if (point.value == null) return;
        const prev = i > 0 ? item.points[i - 1].value : null;
        const next = i < item.points.length - 1 ? item.points[i + 1].value : null;
        if ((prev == null && next == null) || i === lastIndex) {
          group.append(svgEl("circle", {
            cx: x(point.date).toFixed(2), cy: y(point.value).toFixed(2), r: i === lastIndex ? 3.2 : 2.6, "stroke-width": "1.5",
          }, { fill: color, stroke: "var(--surface)" }));
        }
      });
      plots.append(group);
    });

    if (labels.length) {
      const gap = 14;
      const placed = labels.map((label) => ({ ...label, y: y(label.point.value) })).sort((a, b) => a.y - b.y);
      for (let i = 1; i < placed.length; i += 1) {
        if (placed[i].y < placed[i - 1].y + gap) placed[i].y = placed[i - 1].y + gap;
      }
      const overflow = placed.at(-1).y - (plotBottom - 2);
      if (overflow > 0) {
        placed.at(-1).y -= overflow;
        for (let i = placed.length - 2; i >= 0; i -= 1) placed[i].y = Math.min(placed[i].y, placed[i + 1].y - gap);
      }
      const tags = svgEl("g", { class: "end-labels" });
      for (const label of placed) {
        const index = series.indexOf(label.item);
        const color = seriesColor(label.item);
        const px = x(label.point.date);
        const py = y(label.point.value);
        const group = svgEl("g", { class: "series-label", "data-i": index });
        if (Math.abs(label.y - py) > 1.5 || px < plotRight - 1) {
          group.append(svgEl("path", {
            d: `M${(px + 4).toFixed(1)} ${py.toFixed(1)} L${(plotRight + 4).toFixed(1)} ${py.toFixed(1)} L${(plotRight + 9).toFixed(1)} ${label.y.toFixed(1)}`,
            fill: "none",
            "stroke-width": "1",
            "stroke-opacity": "0.55",
          }, { stroke: color }));
        }
        const text = svgEl("text", {
          x: plotRight + 12, y: label.y + 3.8, "font-size": "11", "font-family": mono,
        }, { fill: color });
        text.textContent = label.text;
        group.append(text);
        tags.append(group);
      }
      plots.append(tags);
    }
    svg.append(grid, plots, axes);
  }

  svg.append(svgEl("g", { class: "hover" }));
  const overlay = svgEl("rect", { x: plotLeft, y: plotTop, width: plotW, height: plotH, fill: "transparent" });
  overlay.style.cursor = "crosshair";
  svg.append(overlay);
  frame.replaceChildren(svg);
  const tooltip = tip || ensureTooltip(frame);
  if (!frame.contains(tooltip)) frame.append(tooltip);
  tooltip.hidden = true;
  chart.geom = { width, height, calendar, x, y, plotLeft, plotRight, plotTop, plotBottom, series: visible };
  svg.addEventListener("keydown", onChartKey);
  renderLegend(series);
  renderChartTable(series, width);
  document.getElementById("readout").hidden = series.length === 0;
  if (chart.hoverDate && indexOf.has(chart.hoverDate)) paintHover({ mode: "keep" });
  else clearHover();
  applyEmphasis();
  if (hadFocus) svg.focus({ preventScroll: true });
}

function clientToSvg(svg, clientX, clientY) {
  const point = svg.createSVGPoint();
  point.x = clientX;
  point.y = clientY;
  const ctm = svg.getScreenCTM();
  if (!ctm) return { x: 0, y: 0 };
  return point.matrixTransform(ctm.inverse());
}

function nearestDate(svgX) {
  const { calendar, plotLeft, plotRight } = chart.geom;
  if (calendar.length <= 1) return calendar[0];
  const ratio = (svgX - plotLeft) / Math.max(1, plotRight - plotLeft);
  const index = Math.round(ratio * (calendar.length - 1));
  return calendar[Math.max(0, Math.min(calendar.length - 1, index))];
}

function onPointer(event) {
  if (!chart.geom) return;
  const svg = document.querySelector("#chart svg");
  if (!svg) return;
  const point = clientToSvg(svg, event.clientX, event.clientY);
  const { plotLeft, plotRight, plotTop, plotBottom } = chart.geom;
  const touch = event.pointerType !== "mouse";
  if (touch && !chart.touchSeen) chart.touchSeen = true;
  if (point.x < plotLeft - 12 || point.x > plotRight + 12 || point.y < plotTop - 16 || point.y > plotBottom + 30) {
    if (!touch) clearHover();
    return;
  }
  chart.hoverDate = nearestDate(point.x);
  paintHover({ mode: touch ? "touch" : "mouse", event });
}

function clearHover() {
  chart.hoverDate = null;
  const hover = document.querySelector("#chart .hover");
  if (hover) clear(hover);
  const tip = document.querySelector("#chart .tooltip");
  if (tip) tip.hidden = true;
  updateReadout(null);
}

function valueText(point) {
  if (!point || !point.inArchive) return "No snapshot";
  if (point.value == null) return "Not listed";
  return formatUsd(point.value);
}

function paintHover({ mode, event = null }) {
  const geom = chart.geom;
  const date = chart.hoverDate;
  const svg = document.querySelector("#chart svg");
  const hover = svg?.querySelector(".hover");
  const tip = document.querySelector("#chart .tooltip");
  if (!geom || !date || !hover || !tip) return;
  clear(hover);
  const xx = geom.x(date);
  hover.append(svgEl("line", {
    x1: xx, x2: xx, y1: geom.plotTop, y2: geom.plotBottom, "stroke-dasharray": "3 3",
  }, { stroke: "var(--ink-soft)" }));
  const rows = [];
  for (const series of geom.series) {
    const point = series.points.find((entry) => entry.date === date);
    if (point?.value != null) {
      hover.append(svgEl("circle", {
        cx: xx.toFixed(2), cy: geom.y(point.value).toFixed(2), r: "4.5", "stroke-width": "2",
      }, { fill: seriesColor(series), stroke: "var(--surface)" }));
    }
    rows.push({ series, point });
  }
  const pillText = shortDate(date);
  const pillW = pillText.length * 7 + 14;
  const pillX = Math.max(geom.plotLeft - 4, Math.min(geom.plotRight + 4 - pillW, xx - pillW / 2));
  hover.append(svgEl("rect", { x: pillX, y: geom.plotBottom + 5, width: pillW, height: 19, rx: 4 }, { fill: "var(--ink)" }));
  const pill = svgEl("text", {
    x: pillX + pillW / 2, y: geom.plotBottom + 18.5, "text-anchor": "middle", "font-size": "11", "font-family": "IBM Plex Mono, ui-monospace, monospace",
  }, { fill: "var(--bg)" });
  pill.textContent = pillText;
  hover.append(pill);
  updateReadout(date);

  if (mode === "mouse" && event) {
    rows.sort((a, b) => (b.point?.value ?? -Infinity) - (a.point?.value ?? -Infinity));
    tip.replaceChildren(el("strong", { text: `${weekday(date)}, ${formatDay(date)}` }));
    for (const { series, point } of rows) {
      const name = el("span", { class: "tip-name" });
      const dot = el("span", { class: "tip-dot", "aria-hidden": "true" });
      dot.style.background = seriesColor(series);
      name.append(dot, document.createTextNode(series.label));
      tip.append(el("div", { class: "tip-row" }, [name, el("span", { class: "val", text: valueText(point) })]));
    }
    tip.hidden = false;
    const frame = document.getElementById("chart");
    const frameRect = frame.getBoundingClientRect();
    const svgRect = svg.getBoundingClientRect();
    const clientX = svgRect.left + xx * (svgRect.width / geom.width);
    let left = clientX - frameRect.left + 16;
    if (left + tip.offsetWidth > frame.clientWidth - 8) left = clientX - frameRect.left - tip.offsetWidth - 16;
    left = Math.max(8, Math.min(left, frame.clientWidth - tip.offsetWidth - 8));
    let top = event.clientY - frameRect.top - tip.offsetHeight / 2;
    top = Math.max(8, Math.min(top, frame.clientHeight - tip.offsetHeight - 8));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  } else if (mode !== "keep") {
    tip.hidden = true;
  }
  if (mode === "key") {
    const spoken = rows.map(({ series, point }) => `${series.label} ${valueText(point)}`);
    document.getElementById("chart-live").textContent = `${formatDay(date)}. ${spoken.join(". ")}`;
  }
}

function onChartKey(event) {
  if (!chart.geom) return;
  const dates = chart.geom.calendar;
  let index = chart.hoverDate ? dates.indexOf(chart.hoverDate) : -1;
  if (event.key === "ArrowRight") index = Math.min(dates.length - 1, index < 0 ? dates.length - 1 : index + 1);
  else if (event.key === "ArrowLeft") index = Math.max(0, index < 0 ? dates.length - 1 : index - 1);
  else if (event.key === "Home") index = 0;
  else if (event.key === "End") index = dates.length - 1;
  else if (event.key === "Escape") {
    clearHover();
    return;
  } else return;
  event.preventDefault();
  chart.hoverDate = dates[index];
  paintHover({ mode: "key" });
}

/* ---------- legend and readout ---------- */

function lineSwatch(color, dash) {
  const svg = svgEl("svg", { class: "swatch", viewBox: "0 0 28 8", width: "28", height: "8", "aria-hidden": "true" });
  const line = svgEl("line", { x1: "1", x2: "27", y1: "4", y2: "4", "stroke-width": "2.2", "stroke-linecap": "round" }, { stroke: color });
  if (dash) line.setAttribute("stroke-dasharray", dash);
  svg.append(line);
  return svg;
}

function renderKey() {
  const key = document.getElementById("chart-key");
  const encoding = state.view === "provider" ? "Color is the GPU." : "Color is the provider.";
  key.replaceChildren(
    el("span", {}, [lineSwatch("var(--ink-soft)", ""), " on-demand"]),
    el("span", {}, [lineSwatch("var(--ink-soft)", "5 4"), " spot"]),
    el("span", {}, [lineSwatch("var(--ink-soft)", "1.5 3"), " low priority"]),
    el("span", {}, encoding),
  );
}

function applyEmphasis(index = null) {
  const svg = document.querySelector("#chart svg");
  if (!svg) return;
  let target = index;
  if (target == null && state.emph) {
    const i = chart.series.findIndex((series) => series.id === state.emph);
    target = i >= 0 ? i : null;
  }
  for (const node of svg.querySelectorAll(".series, .series-label")) {
    node.classList.toggle("dim", target != null && Number(node.dataset.i) !== target);
  }
  for (const node of document.querySelectorAll("#legend .legend-item")) {
    node.classList.toggle("emph", target != null && Number(node.dataset.i) === target);
  }
}

function renderLegend(series) {
  const legend = document.getElementById("legend");
  const focused = document.activeElement?.closest?.("#legend .legend-item")?.dataset.i;
  clear(legend);
  legend.hidden = series.length === 0;
  series.forEach((item, index) => {
    const on = !state.hidden.has(item.id);
    const button = el("button", {
      type: "button",
      class: "legend-item",
      "data-i": index,
      "aria-pressed": on ? "true" : "false",
      title: on ? "Hide this line" : "Show this line",
    });
    button.append(lineSwatch(seriesColor(item), item.dash));
    button.append(el("span", { class: "legend-name", text: item.label }));
    button.append(el("span", { class: "legend-val" }));
    button.append(el("span", { class: "sr-only", text: on ? ". Shown; press to hide." : ". Hidden; press to show." }));
    button.addEventListener("click", () => {
      if (state.hidden.has(item.id)) state.hidden.delete(item.id);
      else state.hidden.add(item.id);
      drawChart();
    });
    button.addEventListener("mouseenter", () => applyEmphasis(index));
    button.addEventListener("mouseleave", () => applyEmphasis());
    button.addEventListener("focus", () => applyEmphasis(index));
    button.addEventListener("blur", () => applyEmphasis());
    legend.append(button);
  });
  renderLegendExtras();
  if (focused != null) legend.querySelector(`[data-i="${focused}"]`)?.focus();
}

function renderLegendExtras() {
  const legend = document.getElementById("legend");
  legend.querySelector(".legend-extra")?.remove();
  const extras = [];
  if (state.hidden.size) {
    const reset = el("button", { type: "button", class: "text-btn", text: "Show all lines" });
    reset.addEventListener("click", () => {
      state.hidden = new Set();
      drawChart();
    });
    extras.push(reset);
  }
  if (state.emph) {
    const unpin = el("button", { type: "button", class: "text-btn", text: "Clear highlight" });
    unpin.addEventListener("click", () => {
      state.emph = null;
      applyEmphasis();
      renderLegendExtras();
    });
    extras.push(unpin);
  }
  if (extras.length) legend.append(el("div", { class: "legend-extra" }, extras));
}

function updateReadout(date) {
  if (!model || !chart.series) return;
  const latest = model.calendar.at(-1);
  const day = date || latest;
  const label = document.getElementById("readout-date");
  label.textContent = day === latest
    ? `Prices on ${weekday(day)}, ${formatDay(day)} · latest`
    : `Prices on ${weekday(day)}, ${formatDay(day)}`;
  document.getElementById("readout-reset").hidden = day === latest;
  document.getElementById("readout-hint").textContent = coarse.matches || chart.touchSeen
    ? "Tap the chart, or drag across it, to read another day."
    : "Hover over the chart, or focus it and use the arrow keys, to read another day.";
  for (const button of document.querySelectorAll("#legend .legend-item")) {
    const series = chart.series[Number(button.dataset.i)];
    if (!series) continue;
    const point = series.points.find((entry) => entry.date === day);
    const value = button.querySelector(".legend-val");
    value.textContent = valueText(point);
    value.classList.toggle("muted", !point || point.value == null);
  }
}

/* ---------- chart values table ---------- */

function renderChartTable(series, width) {
  const wrap = document.getElementById("chart-table");
  clear(wrap);
  if (!series.length) return;
  const matrix = (series.length + 1) * 96 <= width;
  if (matrix) {
    const table = el("table", { class: "values" });
    table.append(el("caption", { class: "sr-only", text: "Prices plotted in the chart, one row per day, in US dollars per GPU-hour." }));
    const head = el("tr");
    head.append(el("th", { scope: "col", text: "Date" }));
    for (const item of series) head.append(el("th", { scope: "col", class: "num", text: item.label }));
    table.append(el("thead", {}, [head]));
    const body = el("tbody");
    for (const date of [...model.calendar].reverse()) {
      const row = el("tr");
      row.append(el("th", { scope: "row", text: formatDay(date, { short: true }) }));
      for (const item of series) {
        const point = item.points.find((entry) => entry.date === date);
        const cell = el("td", { class: "num" });
        if (point?.value == null) {
          cell.classList.add("muted");
          cell.textContent = point?.inArchive ? "not listed" : "no file";
        } else {
          cell.append(priceNode(point.value));
        }
        row.append(cell);
      }
      body.append(row);
    }
    table.append(body);
    wrap.append(el("div", { class: "values-scroll" }, [table]));
    return;
  }
  const index = Math.min(state.valuesSeries, series.length - 1);
  const label = el("label", { class: "values-pick" }, ["Line "]);
  const select = el("select", { id: "values-series" });
  series.forEach((item, i) => {
    const option = el("option", { value: String(i), text: item.label });
    if (i === index) option.selected = true;
    select.append(option);
  });
  select.addEventListener("change", () => {
    state.valuesSeries = Number(select.value);
    renderChartTable(chart.series, chart.lastWidth);
    document.getElementById("values-series")?.focus();
  });
  label.append(select);
  const item = series[index];
  const table = el("table", { class: "values" });
  table.append(el("caption", { class: "sr-only", text: `${item.label}, price per GPU-hour by day` }));
  table.append(el("thead", {}, [el("tr", {}, [
    el("th", { scope: "col", text: "Date" }),
    el("th", { scope: "col", class: "num", text: "$/GPU-hr" }),
  ])]));
  const body = el("tbody");
  for (const date of [...model.calendar].reverse()) {
    const point = item.points.find((entry) => entry.date === date);
    const cell = el("td", { class: "num" });
    if (point?.value == null) {
      cell.classList.add("muted");
      cell.textContent = point?.inArchive ? "not listed" : "no file";
    } else {
      cell.append(priceNode(point.value));
    }
    body.append(el("tr", {}, [el("th", { scope: "row", text: formatDay(date, { short: true }) }), cell]));
  }
  table.append(body);
  wrap.append(label, el("div", { class: "values-scroll" }, [table]));
}

/* ---------- snapshot table ---------- */

function buildTableData() {
  tableData = model.latestRows().map(({ id, row }) => {
    const comparisons = {};
    for (const window of WINDOWS) comparisons[window.id] = model.comparison(id, window.days);
    return {
      id,
      row,
      family: gpuFamily(row.sku),
      provider: row.provider,
      sku: row.sku,
      gpus: numberOrNull(row.gpu_count),
      gpusText: String(row.gpu_count || "").trim(),
      billing: billingLabel(row.billing),
      billingClass: billingClass(row.billing),
      region: regionLabel(row.billing),
      price: priceNumber(row),
      instance: numberOrNull(row.price_usd_per_instance_hour),
      instanceText: String(row.price_usd_per_instance_hour || "").trim(),
      comparisons,
      notes: row.notes || "",
      source: row.source_url || "",
      fetched: row.fetched_at_pt || "",
      billingFull: row.billing || "",
    };
  });
}

function sortValue(item, key) {
  if (key === "change" || key === "move") {
    const c = item.comparisons[currentWindow().id];
    if (!c || c.pct == null || c.status === "no-now") return null;
    return key === "move" ? Math.abs(c.pct) : c.pct;
  }
  if (key === "region") return item.region || null;
  return item[key];
}

function compareItems(a, b) {
  const keys = [state.table.sort, "family", "provider", "billing", "sku", "gpus"];
  const seen = new Set();
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const dir = key === state.table.sort ? state.table.dir : "asc";
    const av = sortValue(a, key);
    const bv = sortValue(b, key);
    if (av == null && bv == null) continue;
    if (av == null) return 1;
    if (bv == null) return -1;
    let cmp = 0;
    if (key === "family") cmp = familyRank(av) - familyRank(bv) || String(av).localeCompare(String(bv));
    else if (key === "provider") cmp = providerRank(av) - providerRank(bv) || String(av).localeCompare(String(bv));
    else if (key === "billing") cmp = billingRank(a.billingClass) - billingRank(b.billingClass);
    else if (typeof av === "number" && typeof bv === "number") cmp = av - bv;
    else cmp = String(av).localeCompare(String(bv), "en", { numeric: true });
    if (!cmp) continue;
    return dir === "desc" ? -cmp : cmp;
  }
  return 0;
}

function filteredRows() {
  const query = state.table.q.trim().toLowerCase();
  return tableData.filter((item) => {
    if (state.table.provider !== "all" && item.provider !== state.table.provider) return false;
    if (state.table.gpu !== "all" && item.family !== state.table.gpu) return false;
    if (state.table.billing !== "all" && item.billingClass !== state.table.billing) return false;
    if (!query) return true;
    const haystack = [item.family, item.provider, item.sku, item.billing, item.billingFull, item.region, item.notes]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  }).sort(compareItems);
}

function detailBody(item) {
  const box = el("div", { class: "detail-body" });
  const changes = el("ul", { class: "detail-changes", "aria-label": "Change against each earlier day" });
  for (const window of WINDOWS) changes.append(changeNode(item.comparisons[window.id], window, "li"));
  box.append(changes);
  const facts = el("dl", { class: "detail-facts" });
  const fact = (term, value) => facts.append(el("dt", { text: term }), el("dd", { text: value }));
  fact("Billing", item.billingFull || "—");
  fact("As published", `price_usd_per_gpu_hour ${item.row.price_usd_per_gpu_hour || "(blank)"} · price_usd_per_instance_hour ${item.instanceText || "(blank)"}`);
  fact("Notes", item.notes || "None");
  fact("Fetched", item.fetched || "—");
  box.append(facts);
  const href = safeHttpUrl(item.source);
  if (href) box.append(el("p", {}, [el("a", { href, rel: "noopener noreferrer", target: "_blank", text: "Open the source" })]));
  return box;
}

function detailsButton(item) {
  const open = openDetails.has(item.id);
  const button = el("button", {
    type: "button",
    class: "details-btn",
    id: `info-${encodeURIComponent(item.id)}`,
    "aria-expanded": open ? "true" : "false",
  }, [
    el("span", { "aria-hidden": "true", text: open ? "Hide" : "Details" }),
    el("span", { class: "sr-only", text: `${open ? "Hide" : "Show"} details for ${item.provider} ${item.sku} ${item.billing}` }),
  ]);
  button.addEventListener("click", () => {
    if (openDetails.has(item.id)) openDetails.delete(item.id);
    else openDetails.add(item.id);
    renderTable();
  });
  return button;
}

function configText(item) {
  return item.gpusText ? `${item.gpusText} GPU${item.gpusText === "1" ? "" : "s"}` : "GPU count not listed";
}

function renderTable() {
  if (!tableData.length) return;
  const wrap = document.getElementById("table-wrap");
  const window = currentWindow();
  const active = document.activeElement?.id;
  const focusId = active && (active.startsWith("info-") || active.startsWith("sort-") || active === "table-more-btn") ? active : null;
  const rows = filteredRows();
  document.getElementById("table-count").textContent = rows.length === tableData.length
    ? `${tableData.length} rows`
    : `${rows.length} of ${tableData.length} rows`;
  const sortPick = document.getElementById("table-sort-wrap");
  if (sortPick) sortPick.hidden = wideTable.matches;

  if (wideTable.matches) {
    const table = el("table", { class: "snapshot" });
    table.append(el("caption", { class: "sr-only", text: `Latest prices on ${formatFetch(priceStamp)}, with the change vs ${window.ago}` }));
    const head = el("tr");
    for (const column of COLUMNS) {
      const th = el("th", { scope: "col", class: column.numeric ? "num" : column.key === "change" ? "chg-col" : "" });
      const sorted = state.table.sort === column.key;
      th.setAttribute("aria-sort", sorted ? (state.table.dir === "asc" ? "ascending" : "descending") : "none");
      const text = column.key === "change" ? `Change vs ${window.ago}` : column.label;
      const button = el("button", { type: "button", id: `sort-${column.key}`, title: column.title || `Sort by ${column.label}` }, [
        text,
        el("span", { class: "sort-mark", "aria-hidden": "true", text: sorted ? (state.table.dir === "asc" ? " ↑" : " ↓") : "" }),
      ]);
      button.addEventListener("click", () => {
        if (state.table.sort === column.key) state.table.dir = state.table.dir === "asc" ? "desc" : "asc";
        else {
          state.table.sort = column.key;
          state.table.dir = "asc";
        }
        renderTable();
      });
      th.append(button);
      head.append(th);
    }
    head.append(el("th", { scope: "col" }, [el("span", { class: "sr-only", text: "Details" })]));
    table.append(el("thead", {}, [head]));
    const body = el("tbody");
    if (!rows.length) body.append(el("tr", {}, [el("td", { colspan: String(COLUMNS.length + 1), text: "No rows match." })]));
    for (const item of rows) {
      const tr = el("tr");
      tr.append(el("td", { class: "fam", text: item.family }));
      tr.append(el("td", { class: "prov-col" }, [
        el("span", { class: "pip", "aria-hidden": "true", style: `background:${providerColor(item.provider)}` }),
        item.provider,
      ]));
      tr.append(el("td", { class: "sku" }, [item.sku, el("span", { class: "sub", text: configText(item) })]));
      tr.append(el("td", { class: "billing" }, [item.billing, el("span", { class: "sub", text: item.region || "region not recorded" })]));
      tr.append(el("td", { class: "num" }, [priceNode(item.price)]));
      tr.append(el("td", { class: "num" }, [priceNode(item.instance, { missing: "Instance price not listed" })]));
      tr.append(el("td", { class: "chg-col" }, [changeNode(item.comparisons[window.id], window)]));
      tr.append(el("td", { class: "act" }, [detailsButton(item)]));
      body.append(tr);
      if (openDetails.has(item.id)) {
        body.append(el("tr", { class: "detail-row" }, [el("td", { colspan: String(COLUMNS.length + 1) }, [detailBody(item)])]));
      }
    }
    table.append(body);
    wrap.replaceChildren(table);
    document.getElementById("table-more").replaceChildren();
  } else {
    const list = el("ul", { class: "rowcards", "aria-label": `Latest prices on ${formatFetch(priceStamp)}` });
    const shown = state.table.showAll ? rows : rows.slice(0, LIST_PAGE);
    if (!rows.length) list.append(el("li", { class: "rowcard empty", text: "No rows match." }));
    for (const item of shown) {
      const li = el("li", { class: "rowcard" });
      const title = el("p", { class: "rc-title" }, [
        el("span", { class: "pip", "aria-hidden": "true", style: `background:${providerColor(item.provider)}` }),
        el("strong", { text: item.family }),
        ` ${item.provider} · ${item.billing}`,
      ]);
      const price = el("p", { class: "rc-price" }, [priceNode(item.price, { pad: 0 }), el("span", { class: "rc-unit", text: "/GPU-hr" })]);
      li.append(el("div", { class: "rc-head" }, [title, price]));
      li.append(el("p", { class: "rc-sku", text: item.sku }));
      const meta = [configText(item)];
      if (item.region) meta.push(item.region);
      if (item.instance != null) meta.push(`${formatUsd(item.instance)}/instance-hr`);
      li.append(el("p", { class: "rc-meta", text: meta.join(" · ") }));
      li.append(changeNode(item.comparisons[window.id], window, "div"));
      li.append(detailsButton(item));
      if (openDetails.has(item.id)) li.append(detailBody(item));
      list.append(li);
    }
    wrap.replaceChildren(list);
    const moreRoot = document.getElementById("table-more");
    if (rows.length > LIST_PAGE) {
      const more = el("button", {
        type: "button",
        class: "more-btn",
        id: "table-more-btn",
        "aria-expanded": state.table.showAll ? "true" : "false",
        text: state.table.showAll ? "Show fewer rows" : `Show all ${rows.length} rows`,
      });
      more.addEventListener("click", () => {
        state.table.showAll = !state.table.showAll;
        renderTable();
      });
      moreRoot.replaceChildren(more);
    } else {
      moreRoot.replaceChildren();
    }
  }
  if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
}

function optionList(id, label, choices, current, onChange) {
  const wrap = el("label", { class: "field", for: id }, [el("span", { class: "control-label", text: label })]);
  const select = el("select", { id });
  for (const [value, text] of choices) {
    const option = el("option", { value, text });
    if (value === current) option.selected = true;
    select.append(option);
  }
  select.addEventListener("change", () => onChange(select.value));
  wrap.append(select);
  return wrap;
}

function renderTableControls() {
  const root = document.getElementById("table-controls");
  const searchLabel = el("label", { class: "field field-search", for: "table-search" }, [el("span", { class: "control-label", text: "Filter" })]);
  const search = el("input", {
    type: "search",
    id: "table-search",
    placeholder: "SKU, provider, notes",
    autocomplete: "off",
  });
  search.value = state.table.q;
  search.addEventListener("input", () => {
    state.table.q = search.value;
    renderTable();
  });
  searchLabel.append(search);
  const sortWrap = optionList("table-sort", "Sort", LIST_SORTS, `${state.table.sort}:${state.table.dir}`, (value) => {
    const [sort, dir] = value.split(":");
    Object.assign(state.table, { sort, dir });
    renderTable();
  });
  sortWrap.id = "table-sort-wrap";
  root.replaceChildren(
    el("div", { class: "fields" }, [
      searchLabel,
      optionList("table-provider", "Provider", [["all", "All providers"], ...model.providers().map((name) => [name, name])], state.table.provider, (value) => {
        state.table.provider = value;
        renderTable();
      }),
      optionList("table-gpu", "GPU", [["all", "All GPUs"], ...model.families().map((name) => [name, name])], state.table.gpu, (value) => {
        state.table.gpu = value;
        renderTable();
      }),
      optionList("table-billing", "Billing", [
        ["all", "All billing"],
        ["on-demand", "On-demand"],
        ["spot", "Spot"],
        ["low-priority", "Low priority"],
      ], state.table.billing, (value) => {
        state.table.billing = value;
        renderTable();
      }),
      sortWrap,
    ]),
    compareControl("compare-table"),
  );
}

/* ---------- boot ---------- */

function renderSummary() {
  if (!state.vs || !windowById(state.vs)) state.vs = defaultWindow();
  renderMeta();
  renderTiles();
  renderMovers();
  renderCards();
  buildTableData();
  renderTableControls();
  renderTable();
}

function boot() {
  readState();
  applyTheme(currentTheme(), { persist: false });
  document.getElementById("theme-toggle").addEventListener("click", () => {
    applyTheme(currentTheme() === "dark" ? "light" : "dark");
  });
  const frame = document.getElementById("chart");
  frame.addEventListener("pointermove", onPointer);
  frame.addEventListener("pointerdown", onPointer);
  frame.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") clearHover();
  });
  document.getElementById("readout-reset").addEventListener("click", () => clearHover());
  const observer = new ResizeObserver(() => {
    const width = Math.round(frame.clientWidth);
    if (model && historyReady && width !== chart.lastWidth) drawChart();
  });
  observer.observe(frame);
  wideTable.addEventListener("change", () => renderTable());
  coarse.addEventListener("change", () => updateReadout(chart.hoverDate));

  loadArchive((first) => {
    manifest = { ...first.manifest, dates: first.dates };
    model = first.model;
    renderSummary();
  }).then((loaded) => {
    manifest = { ...loaded.manifest, dates: loaded.dates };
    model = loaded.model;
    historyReady = true;
    if (manifest.schema_version && manifest.schema_version !== 1) {
      document.getElementById("dateline-meta").textContent = `This page expects manifest schema 1 and found ${manifest.schema_version}.`;
    }
    if (!model.families().includes(state.gpu)) state.gpu = "H100";
    if (!model.providers().includes(state.provider)) state.provider = model.providers()[0];
    buildTableData();
    renderControls();
    drawChart();
    syncUrl();
  }).catch(showError);
}

boot();
