import {
  BENCHMARKS,
  WINDOWS,
  addDays,
  benchmarkQuotes,
  billingClass,
  billingLabel,
  billingRank,
  buildModel,
  changeDirection,
  familyRank,
  formatDay,
  formatFetch,
  formatPct,
  formatPrice,
  formatUtc,
  gpuFamily,
  latestFetchRows,
  numberOrNull,
  parseCsv,
  priceNumber,
  providerRank,
  regionLabel,
  selectSeries,
  weekday,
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

const COLUMNS = [
  { key: "family", label: "GPU" },
  { key: "provider", label: "Provider" },
  { key: "sku", label: "SKU" },
  { key: "gpus", label: "GPUs", numeric: true },
  { key: "billing", label: "Billing" },
  { key: "region", label: "Region", title: "Shown only when the billing text states a region" },
  { key: "price", label: "$/GPU-hr", numeric: true, title: "US dollars per GPU-hour" },
  { key: "instance", label: "$/inst-hr", numeric: true, title: "US dollars per instance-hour" },
  { key: "1d", label: "1d", numeric: true, title: "Change versus 1 day earlier" },
  { key: "1w", label: "1w", numeric: true, title: "Change versus 7 days earlier" },
  { key: "1m", label: "1m", numeric: true, title: "Change versus 30 days earlier" },
  { key: "3m", label: "3m", numeric: true, title: "Change versus 90 days earlier" },
];

const state = {
  view: "gpu",
  gpu: "H100",
  provider: "AWS",
  billing: { "on-demand": true, spot: true, "low-priority": true },
  scope: "flagship",
  axis: "zero",
  hidden: new Set(),
  table: { q: "", provider: "all", gpu: "all", billing: "all", sort: "family", dir: "asc" },
};

const chart = { hoverDate: null, lastWidth: 0 };
const openDetails = new Set();
let model = null;
let manifest = null;
let tableData = [];
let priceStamp = "";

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

function svgEl(name, attrs = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    node.setAttribute(key, String(value));
  }
  return node;
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function providerColor(name) {
  return cssVar(PROVIDER_VAR[name] || "--c-other");
}

function familyColor(name) {
  return cssVar(FAMILY_VAR[name] || "--c-other");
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

function readState() {
  const params = new URLSearchParams(location.search);
  const view = params.get("view") === "provider" ? "provider" : "gpu";
  const gpu = params.get("gpu") || "H100";
  const provider = params.get("provider") || "AWS";
  const scope = params.get("scope") === "all" ? "all" : "flagship";
  const axis = params.get("axis") === "fit" ? "fit" : "zero";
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
  Object.assign(state, { view, gpu, provider, scope, axis, billing });
}

function syncUrl() {
  const url = new URL(location.href);
  const set = (key, value, fallback) => {
    if (value == null || value === fallback) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  };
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

function applyTheme(theme, { persist = true, redraw = true } = {}) {
  document.documentElement.setAttribute("data-theme", theme);
  const button = document.getElementById("theme-toggle");
  const label = theme === "dark" ? "Use light theme" : "Use dark theme";
  button.setAttribute("aria-label", label);
  document.getElementById("theme-label").textContent = label;
  document.getElementById("theme-color").setAttribute("content", theme === "dark" ? "#101210" : "#f3f0e8");
  if (persist) {
    try { localStorage.setItem("gpu-index-theme", theme); } catch { /* private mode */ }
  }
  if (redraw && model) {
    renderCards();
    drawChart();
  }
}

function currentTheme() {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

async function loadArchive() {
  const response = await fetch(asset("data/manifest.json"), { cache: "no-cache" });
  if (!response.ok) throw new Error(`data/manifest.json returned ${response.status}`);
  const body = await response.json();
  if (!body || !Array.isArray(body.dates) || body.dates.length === 0) {
    throw new Error("data/manifest.json has no dates");
  }
  const days = await Promise.all(body.dates.map(async (date) => {
    const file = await fetch(asset(`data/snapshots/${date}.csv`), { cache: "no-cache" });
    if (!file.ok) throw new Error(`data/snapshots/${date}.csv returned ${file.status}`);
    return { date, rows: latestFetchRows(parseCsv(await file.text())) };
  }));
  return { manifest: body, model: buildModel(days) };
}

function showError(error) {
  const message = el("p", {
    class: "banner",
    text: `The price archive didn’t load. Serve this folder over HTTP (opening the file directly will not work). ${error.message || ""}`.trim(),
  });
  document.getElementById("dateline").textContent = "Archive unavailable";
  document.getElementById("cards").replaceChildren(message);
}

function renderMeta() {
  const rows = model.latestRows();
  priceStamp = rows[0]?.row.fetched_at_pt || manifest.latest_fetch_pt || "";
  const day = priceStamp.slice(0, 10);
  const dateline = document.getElementById("dateline");
  if (day && weekday(day)) dateline.textContent = `${weekday(day)}, ${formatFetch(priceStamp)}`;
  else dateline.textContent = formatFetch(priceStamp);
  const fileDates = [...model.present].sort();
  document.getElementById("dateline-meta").textContent =
    `Updated daily · ${model.present.size} snapshots · ${formatDay(fileDates[0])} – ${formatDay(fileDates.at(-1))}`;
  document.title = `GPU Price Index — ${formatDay(model.latestDate)}`;
  document.getElementById("table-dek").textContent =
    `Every row from ${formatFetch(priceStamp)}, including smaller configurations and SKUs with no listed price. The table scrolls sideways for the change columns.`;
  const csv = document.getElementById("latest-csv");
  csv.href = `data/snapshots/${model.latestDate}.csv`;
  csv.textContent = `${model.latestDate}.csv`;
  document.getElementById("footer-meta").textContent =
    `Prices as of ${formatFetch(priceStamp)}. Manifest written ${formatUtc(manifest.updated_at)}.`;
}

function quoteNode(quote) {
  const price = el("span", {
    class: quote.price == null ? "px na" : "px",
    id: `quote-${quote.family}-${quote.provider}-${quote.billing}`,
    title: `${quote.sku}${quote.gpuCount ? ` · ${quote.gpuCount} GPU` : ""} · ${quote.row.billing}`,
  });
  price.dataset.family = quote.family;
  price.dataset.provider = quote.provider;
  price.dataset.billing = quote.billing;
  price.dataset.sku = quote.sku;
  price.dataset.gpus = quote.gpuCount || "";
  price.dataset.price = quote.price == null ? "" : String(quote.price);
  if (quote.price == null) {
    price.append(el("span", { "aria-hidden": "true", text: "—" }), el("span", { class: "sr-only", text: "Not listed" }));
  } else {
    price.textContent = formatPrice(quote.price);
  }

  const changes = el("span", { class: "chgs" });
  for (const window of WINDOWS) {
    const pct = quote.changes[window.id];
    const text = formatPct(pct);
    const direction = changeDirection(pct);
    const cell = el("span", { class: `chg ${direction}` });
    cell.dataset.family = quote.family;
    cell.dataset.provider = quote.provider;
    cell.dataset.billing = quote.billing;
    cell.dataset.window = window.id;
    if (text) cell.dataset.pct = text;
    cell.append(el("span", { class: "k", text: window.short }));
    if (text == null) {
      cell.append(el("span", { "aria-hidden": "true", text: "—" }), el("span", { class: "sr-only", text: "not available" }));
    } else {
      cell.append(document.createTextNode(text));
    }
    const offset = addDays(model.latestDate, -window.days);
    cell.title = text == null
      ? `No price on ${formatDay(offset)}`
      : `${text} versus ${formatDay(offset)}`;
    changes.append(cell);
  }

  return el("div", { class: "quote" }, [
    el("span", { class: "bill", text: quote.billingLabel }),
    price,
    changes,
  ]);
}

function renderCards() {
  const root = document.getElementById("cards");
  clear(root);
  for (const card of benchmarkQuotes(model)) {
    const active = state.view === "gpu" && state.gpu === card.family;
    const article = el("article", { class: "card", "data-active": active ? "true" : "false" });
    const button = el("button", { type: "button", class: "text-btn", text: "Show chart" });
    button.addEventListener("click", () => showOnChart(card.family));
    article.append(el("div", { class: "card-h" }, [
      el("div", {}, [
        el("h3", { text: card.family }),
        el("p", { text: FAMILY_BLURB[card.family] || "Flagship" }),
      ]),
      button,
    ]));
    const grid = el("div", { class: "quotes" });
    grid.append(el("div", { class: "quote head" }, [
      el("span", { class: "bill", text: "Billing" }),
      el("span", { class: "px", text: "$/GPU-hr", title: "US dollars per GPU-hour" }),
      el("span", { class: "chgs" }, WINDOWS.map((window) => {
        const offset = addDays(model.latestDate, -window.days);
        return el("span", { class: "chg", text: window.short, title: `Versus ${formatDay(offset)}` });
      })),
    ]));
    let previous = null;
    for (const quote of card.quotes) {
      if (quote.provider !== previous) {
        const label = el("div", { class: "prov" });
        const pip = el("span", { class: "pip", "aria-hidden": "true" });
        pip.style.background = providerColor(quote.provider);
        label.append(pip, el("span", { text: quote.provider }));
        if (quote.region) label.append(el("span", { class: "region", text: quote.region }));
        grid.append(label);
        previous = quote.provider;
      }
      grid.append(quoteNode(quote));
    }
    if (!card.quotes.length) grid.append(el("p", { class: "empty", text: "No rows in the latest snapshot." }));
    article.append(grid);
    root.append(article);
  }
}

function showOnChart(family) {
  setChart({ view: "gpu", gpu: family });
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.getElementById("history").scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  document.querySelector("#chart svg")?.focus();
}

function seg(label, items, current, onPick) {
  const wrap = el("div", { class: "control-block" });
  wrap.append(el("span", { class: "control-label", text: label }));
  const group = el("div", { class: "seg", role: "group", "aria-label": label });
  for (const [value, text] of items) {
    const button = el("button", {
      type: "button",
      id: `seg-${label}-${value}`.toLowerCase().replace(/\s+/g, "-"),
      text,
      "aria-pressed": current() === value ? "true" : "false",
    });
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
  clear(root);
  const gpus = el("div", { class: "control-block", id: "gpu-switch" });
  gpus.append(el("span", { class: "control-label", text: "GPU" }));
  const gpuSeg = el("div", { class: "seg", role: "group", "aria-label": "Benchmark GPU" });
  for (const family of BENCHMARKS) {
    const button = el("button", { type: "button", id: `gpu-${family}`, text: family });
    button.addEventListener("click", () => setChart({ view: "gpu", gpu: family }));
    gpuSeg.append(button);
  }
  gpus.append(gpuSeg);
  const more = el("select", { id: "gpu-more", "aria-label": "Other GPUs" });
  more.append(el("option", { value: "", text: "Other GPUs" }));
  for (const family of model.families()) {
    if (!BENCHMARKS.includes(family)) more.append(el("option", { value: family, text: family }));
  }
  more.addEventListener("change", () => {
    if (more.value) setChart({ view: "gpu", gpu: more.value });
  });
  gpus.append(more);

  const providers = el("div", { class: "control-block", id: "provider-switch" });
  providers.append(el("span", { class: "control-label", text: "Provider" }));
  const providerSeg = el("div", { class: "seg", role: "group", "aria-label": "Provider" });
  for (const provider of model.providers()) {
    const button = el("button", { type: "button", id: `provider-${provider}`, text: provider });
    button.addEventListener("click", () => setChart({ view: "provider", provider }));
    providerSeg.append(button);
  }
  providers.append(providerSeg);

  const bills = el("div", { class: "control-block" });
  bills.append(el("span", { class: "control-label", text: "Billing" }));
  const checks = el("div", { class: "checks", role: "group", "aria-label": "Billing types" });
  for (const [id, label] of [["on-demand", "On-demand"], ["spot", "Spot"], ["low-priority", "Low priority"]]) {
    const button = el("button", { type: "button", id: `bill-${id}`, text: label });
    button.addEventListener("click", () => {
      setChart({ billing: { ...state.billing, [id]: !state.billing[id] } });
    });
    checks.append(button);
  }
  bills.append(checks);

  const scope = el("button", { type: "button", class: "toggle", id: "scope-all", text: "All configurations" });
  scope.addEventListener("click", () => setChart({ scope: state.scope === "all" ? "flagship" : "all" }));

  root.append(
    seg("View", [["gpu", "By GPU"], ["provider", "By provider"]], () => state.view, (view) => setChart({ view })),
    gpus,
    providers,
    bills,
    scope,
    seg("Axis", [["zero", "From $0"], ["fit", "Fit"]], () => state.axis, (axis) => setChart({ axis }, { resetHidden: false })),
  );
  updateControls();
}

function updateControls() {
  press("seg-view-gpu", state.view === "gpu");
  press("seg-view-provider", state.view === "provider");
  for (const family of BENCHMARKS) press(`gpu-${family}`, state.view === "gpu" && state.gpu === family);
  const more = document.getElementById("gpu-more");
  if (more) more.value = BENCHMARKS.includes(state.gpu) ? "" : state.gpu;
  const gpuSwitch = document.getElementById("gpu-switch");
  const providerSwitch = document.getElementById("provider-switch");
  if (gpuSwitch) gpuSwitch.hidden = state.view !== "gpu";
  if (providerSwitch) providerSwitch.hidden = state.view !== "provider";
  for (const provider of model.providers()) press(`provider-${provider}`, state.provider === provider);
  press("bill-on-demand", state.billing["on-demand"]);
  press("bill-spot", state.billing.spot);
  press("bill-low-priority", state.billing["low-priority"]);
  press("scope-all", state.scope === "all");
  press("seg-axis-zero", state.axis === "zero");
  press("seg-axis-fit", state.axis === "fit");
}

function setChart(patch, options = {}) {
  Object.assign(state, patch);
  if (options.resetHidden !== false) state.hidden = new Set();
  chart.hoverDate = null;
  updateControls();
  renderCards();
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
  const axis = state.axis === "zero" ? "Axis starts at $0." : "Axis is fitted to the lines on screen.";
  const scope = state.scope === "all" ? "All configurations." : "Flagship configurations.";
  const encoding = state.view === "provider"
    ? "Color is the GPU."
    : "Color is the provider.";
  const subject = state.view === "provider" ? `${state.provider} benchmark GPUs` : state.gpu;
  if (!count) return `Nothing to plot for ${subject}. ${encoding}`;
  return `${subject}, US dollars per GPU-hour. ${scope} ${axis} ${encoding} A dashed line is spot, a dotted line is low priority, and a solid line is on-demand.`;
}

function undrawnNote() {
  if (state.view !== "gpu" || state.scope !== "flagship") return "";
  const card = benchmarkQuotes(model).find((item) => item.family === state.gpu);
  if (!card) return "";
  const missing = card.quotes.filter((quote) => quote.price == null && state.billing[quote.billing]);
  if (!missing.length) return "";
  return `Not drawn, because the latest price is blank: ${missing.map((quote) => `${quote.provider} ${quote.billingLabel.toLowerCase()}`).join(", ")}.`;
}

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
  const rough = span / 4;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const residual = rough / mag;
  const nice = residual >= 7 ? 10 : residual >= 3 ? 5 : residual >= 1.5 ? 2 : 1;
  const step = nice * mag || 1;
  const start = Math.ceil(min / step - 1e-9) * step;
  const ticks = [];
  for (let value = start; value <= max + step * 1e-6 && ticks.length < 8; value += step) {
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
  return formatDay(iso, { short: true }).replace(/ \d{4}$/, "");
}

function labelIndexes(count, plotWidth) {
  if (count <= 1) return [0];
  const fit = Math.max(2, Math.min(6, Math.floor(plotWidth / 78)));
  const want = Math.min(count, fit);
  const set = new Set();
  for (let i = 0; i < want; i += 1) set.add(Math.round((i * (count - 1)) / (want - 1)));
  return [...set].sort((a, b) => a - b);
}

function ensureTooltip(frame) {
  let tip = frame.querySelector(".tooltip");
  if (!tip) {
    tip = el("div", { class: "tooltip", hidden: true });
    frame.append(tip);
  }
  return tip;
}

function drawChart(options = {}) {
  if (!model) return;
  const frame = document.getElementById("chart");
  const width = Math.round(frame.clientWidth);
  if (width < 40) {
    if (!frame.dataset.waited) {
      frame.dataset.waited = "1";
      requestAnimationFrame(() => drawChart(options));
    }
    return;
  }
  frame.dataset.waited = "";
  chart.lastWidth = width;
  const series = chartSeries();
  const visible = series.filter((item) => !state.hidden.has(item.id));
  document.getElementById("chart-caption").textContent = captionFor(series.length);
  document.getElementById("chart-footnote").textContent = undrawnNote();
  renderLegend(series, options.focusLegend || null);
  renderChartTable(series);

  const height = width < 640 ? 300 : 420;
  const margin = { top: 14, right: 12, bottom: 32, left: 52 };
  const plotLeft = margin.left;
  const plotRight = width - margin.right;
  const plotTop = margin.top;
  const plotBottom = height - margin.bottom;
  const plotW = Math.max(10, plotRight - plotLeft);
  const plotH = Math.max(10, plotBottom - plotTop);
  const calendar = model.calendar;
  const x = (date) => {
    const index = calendar.indexOf(date);
    if (calendar.length <= 1) return plotLeft + plotW / 2;
    return plotLeft + (index / (calendar.length - 1)) * plotW;
  };
  const domain = yDomain(series);
  const y = domain
    ? (value) => plotTop + (1 - (value - domain.min) / (domain.max - domain.min)) * plotH
    : () => plotBottom;

  const hadFocus = document.activeElement === frame.querySelector("svg");
  const tip = frame.querySelector(".tooltip");
  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    tabindex: "0",
    "aria-label": `${captionFor(series.length)} Arrow keys move the crosshair.`,
    "aria-describedby": "chart-help",
  });
  svg.style.width = "100%";
  svg.style.height = `${height}px`;

  if (!series.length || !domain) {
    const message = !series.length
      ? "No listed prices for this selection."
      : "Every series is hidden. Turn one back on in the legend.";
    const text = svgEl("text", {
      x: width / 2,
      y: height / 2,
      "text-anchor": "middle",
      fill: cssVar("--muted"),
      "font-size": "14",
      "font-family": "IBM Plex Sans, sans-serif",
    });
    text.textContent = message;
    svg.append(text);
  } else {
    const grid = svgEl("g");
    const plots = svgEl("g");
    const labels = svgEl("g");
    for (const tick of axisTicks(domain.min, domain.max)) {
      const yy = y(tick);
      grid.append(svgEl("line", {
        x1: plotLeft, x2: plotRight, y1: yy, y2: yy, stroke: cssVar("--chart-grid"),
      }));
      const label = svgEl("text", {
        x: plotLeft - 8,
        y: yy + 4,
        "text-anchor": "end",
        fill: cssVar("--muted"),
        "font-size": "11",
        "font-family": "IBM Plex Mono, ui-monospace, monospace",
      });
      label.textContent = formatTick(tick);
      labels.append(label);
    }
    labels.append(svgEl("line", {
      x1: plotLeft, x2: plotRight, y1: plotBottom, y2: plotBottom, stroke: cssVar("--line-strong"),
    }));
    for (const index of labelIndexes(calendar.length, plotW)) {
      const date = calendar[index];
      const label = svgEl("text", {
        x: x(date),
        y: plotBottom + 20,
        "text-anchor": index === 0 ? "start" : index === calendar.length - 1 ? "end" : "middle",
        fill: cssVar("--muted"),
        "font-size": "11",
        "font-family": "IBM Plex Mono, ui-monospace, monospace",
      });
      label.textContent = shortDate(date);
      labels.append(label);
    }
    for (const item of visible) {
      const color = seriesColor(item);
      const path = svgEl("path", {
        d: linePath(item.points, x, y),
        fill: "none",
        stroke: color,
        "stroke-width": item.variant ? 1.5 : 1.85,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "stroke-opacity": item.variant ? 0.8 : 1,
      });
      if (item.dash) path.setAttribute("stroke-dasharray", item.dash);
      plots.append(path);
      item.points.forEach((point, index) => {
        if (point.value == null) return;
        const prev = index > 0 ? item.points[index - 1].value : null;
        const next = index < item.points.length - 1 ? item.points[index + 1].value : null;
        const last = item.points.findLastIndex((entry) => entry.value != null) === index;
        if ((prev == null && next == null) || last) {
          plots.append(svgEl("circle", {
            cx: x(point.date).toFixed(2),
            cy: y(point.value).toFixed(2),
            r: last ? 3.1 : 2.6,
            fill: color,
            stroke: cssVar("--surface"),
            "stroke-width": "1.5",
          }));
        }
      });
    }
    svg.append(grid, plots, labels);
  }

  const hover = svgEl("g", { class: "hover" });
  svg.append(hover);
  const overlay = svgEl("rect", {
    x: plotLeft, y: plotTop, width: plotW, height: plotH, fill: "transparent",
  });
  overlay.style.cursor = "crosshair";
  svg.append(overlay);
  frame.replaceChildren(svg);
  const tooltip = tip || ensureTooltip(frame);
  if (!frame.contains(tooltip)) frame.append(tooltip);
  chart.geom = { width, height, calendar, x, y, plotLeft, plotRight, plotTop, plotBottom, series: visible };
  svg.addEventListener("keydown", onChartKey);
  if (chart.hoverDate && calendar.includes(chart.hoverDate)) paintHover(null, false);
  else clearHover();
  if (hadFocus) svg.focus();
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
  const { calendar, x } = chart.geom;
  let best = calendar[0];
  let bestDist = Infinity;
  for (const date of calendar) {
    const dist = Math.abs(x(date) - svgX);
    if (dist < bestDist) {
      best = date;
      bestDist = dist;
    }
  }
  return best;
}

function updateHover(event) {
  if (!chart.geom) return;
  const svg = document.querySelector("#chart svg");
  if (!svg) return;
  const point = clientToSvg(svg, event.clientX, event.clientY);
  if (point.x < chart.geom.plotLeft - 8 || point.x > chart.geom.plotRight + 8) {
    clearHover();
    return;
  }
  chart.hoverDate = nearestDate(point.x);
  paintHover(event, false);
}

function clearHover() {
  chart.hoverDate = null;
  const hover = document.querySelector("#chart .hover");
  if (hover) clear(hover);
  const tip = document.querySelector("#chart .tooltip");
  if (tip) tip.hidden = true;
}

function paintHover(event, announce) {
  const geom = chart.geom;
  const date = chart.hoverDate;
  const svg = document.querySelector("#chart svg");
  const hover = svg?.querySelector(".hover");
  const tip = document.querySelector("#chart .tooltip");
  if (!geom || !date || !hover || !tip) return;
  clear(hover);
  const xx = geom.x(date);
  hover.append(svgEl("line", {
    x1: xx, x2: xx, y1: geom.plotTop, y2: geom.plotBottom,
    stroke: cssVar("--faint"),
    "stroke-dasharray": "2 3",
  }));
  tip.replaceChildren(el("strong", { text: `${weekday(date)}, ${formatDay(date)}` }));
  const spoken = [];
  for (const series of geom.series) {
    const point = series.points.find((entry) => entry.date === date);
    if (point?.value != null) {
      hover.append(svgEl("circle", {
        cx: xx.toFixed(2),
        cy: geom.y(point.value).toFixed(2),
        r: "4",
        fill: seriesColor(series),
        stroke: cssVar("--surface"),
        "stroke-width": "1.5",
      }));
    }
    const row = el("div", { class: "tip-row" });
    const name = el("span", { class: "tip-name" });
    const dot = el("span", { class: "tip-dot", "aria-hidden": "true" });
    dot.style.background = seriesColor(series);
    name.append(dot, document.createTextNode(series.label));
    let valueText = "Not listed";
    if (!point || !point.inArchive) valueText = "No snapshot";
    else if (point.value != null) valueText = formatPrice(point.value);
    row.append(name, el("span", { class: "val", text: valueText }));
    tip.append(row);
    spoken.push(`${series.label} ${valueText}`);
  }
  tip.hidden = false;
  const frame = document.getElementById("chart");
  const frameRect = frame.getBoundingClientRect();
  const svgRect = svg.getBoundingClientRect();
  const scale = svgRect.width / geom.width;
  const clientX = svgRect.left + xx * scale;
  let left = clientX - frameRect.left + 14;
  let top = event ? event.clientY - frameRect.top - tip.offsetHeight / 2 : 18;
  if (left + tip.offsetWidth > frame.clientWidth - 8) left = clientX - frameRect.left - tip.offsetWidth - 14;
  left = Math.max(8, Math.min(left, frame.clientWidth - tip.offsetWidth - 8));
  top = Math.max(8, Math.min(top, frame.clientHeight - tip.offsetHeight - 8));
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
  if (announce) document.getElementById("chart-live").textContent = `${formatDay(date)}. ${spoken.join(". ")}`;
}

function onChartKey(event) {
  if (!chart.geom) return;
  const dates = chart.geom.calendar;
  let index = chart.hoverDate ? dates.indexOf(chart.hoverDate) : -1;
  if (event.key === "ArrowRight") index = Math.min(dates.length - 1, index < 0 ? 0 : index + 1);
  else if (event.key === "ArrowLeft") index = Math.max(0, index < 0 ? dates.length - 1 : index - 1);
  else if (event.key === "Home") index = 0;
  else if (event.key === "End") index = dates.length - 1;
  else if (event.key === "Escape") {
    clearHover();
    return;
  } else return;
  event.preventDefault();
  chart.hoverDate = dates[index];
  paintHover(null, true);
}

function lineSwatch(color, dash) {
  const svg = svgEl("svg", { class: "swatch", viewBox: "0 0 28 8", width: "28", height: "8", "aria-hidden": "true" });
  const line = svgEl("line", {
    x1: "1", x2: "27", y1: "4", y2: "4", stroke: color, "stroke-width": "2", "stroke-linecap": "round",
  });
  if (dash) line.setAttribute("stroke-dasharray", dash);
  svg.append(line);
  return svg;
}

function renderLegend(series, focusId) {
  const legend = document.getElementById("legend");
  clear(legend);
  legend.hidden = series.length === 0;
  for (const item of series) {
    const on = !state.hidden.has(item.id);
    const button = el("button", {
      type: "button",
      "aria-pressed": on ? "true" : "false",
      "aria-label": `${on ? "Hide" : "Show"} ${item.label}`,
    });
    if (focusId === item.id) button.dataset.restore = "1";
    button.append(lineSwatch(seriesColor(item), item.dash));
    button.append(el("span", { text: item.label }));
    button.append(el("span", { class: "px", text: item.latest == null ? "—" : formatPrice(item.latest) }));
    button.addEventListener("click", () => {
      if (state.hidden.has(item.id)) state.hidden.delete(item.id);
      else state.hidden.add(item.id);
      drawChart({ focusLegend: item.id });
    });
    legend.append(button);
  }
  if (state.hidden.size) {
    const reset = el("button", { type: "button", class: "text-btn", text: "Show all" });
    reset.addEventListener("click", () => {
      state.hidden = new Set();
      drawChart();
    });
    legend.append(reset);
  }
  if (focusId) legend.querySelector("[data-restore='1']")?.focus();
}

function renderChartTable(series) {
  const wrap = document.getElementById("chart-table");
  clear(wrap);
  if (!series.length) return;
  const table = el("table");
  table.append(el("caption", { class: "sr-only", text: "Prices plotted in the chart, one row per day." }));
  const head = el("tr");
  head.append(el("th", { scope: "col", text: "Date" }));
  for (const seriesItem of series) {
    head.append(el("th", { scope: "col", class: "num", text: seriesItem.label }));
  }
  table.append(el("thead", {}, [head]));
  const body = el("tbody");
  for (const date of model.calendar) {
    const row = el("tr");
    row.dataset.date = date;
    row.append(el("th", { scope: "row", text: formatDay(date, { short: true }) }));
    for (const seriesItem of series) {
      const point = seriesItem.points.find((entry) => entry.date === date);
      const cell = el("td", { class: "num" });
      cell.dataset.provider = seriesItem.provider;
      cell.dataset.billing = seriesItem.billing;
      cell.dataset.family = seriesItem.family;
      if (point?.value == null) {
        cell.classList.add("muted");
        cell.textContent = "—";
      } else {
        cell.textContent = formatPrice(point.value);
      }
      row.append(cell);
    }
    body.append(row);
  }
  table.append(body);
  wrap.append(table);
}

function buildTableData() {
  tableData = model.latestRows().map(({ id, row }) => {
    const changes = {};
    for (const window of WINDOWS) changes[window.id] = model.change(id, window.days);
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
      changes,
      notes: row.notes || "",
      source: row.source_url || "",
      fetched: row.fetched_at_pt || "",
      billingFull: row.billing || "",
    };
  });
}

function sortValue(item, key) {
  if (key === "1d" || key === "1w" || key === "1m" || key === "3m") return item.changes[key];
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
    else if (key === "billing") cmp = billingRank(av) - billingRank(bv);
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

function dashCell(label) {
  const cell = el("td", { class: "num muted" });
  cell.append(el("span", { "aria-hidden": "true", text: "—" }), el("span", { class: "sr-only", text: label }));
  return cell;
}

function renderTable() {
  const wrap = document.getElementById("table-wrap");
  const focusId = document.activeElement?.id && (document.activeElement.id.startsWith("info-") || document.activeElement.id.startsWith("sort-"))
    ? document.activeElement.id
    : null;
  const rows = filteredRows();
  document.getElementById("table-count").textContent = rows.length === tableData.length
    ? `${tableData.length} rows`
    : `${rows.length} of ${tableData.length} rows`;
  const table = el("table");
  table.append(el("caption", { class: "sr-only", text: `Latest prices on ${formatFetch(priceStamp)}` }));
  const head = el("tr");
  for (const column of COLUMNS) {
    const th = el("th", { scope: "col", class: column.numeric ? "num" : "" });
    const sorted = state.table.sort === column.key;
    th.setAttribute("aria-sort", sorted ? (state.table.dir === "asc" ? "ascending" : "descending") : "none");
    const mark = sorted ? (state.table.dir === "asc" ? " ↑" : " ↓") : "";
    const button = el("button", {
      type: "button",
      id: `sort-${column.key}`,
      text: `${column.label}${mark}`,
      title: column.title || `Sort by ${column.label}`,
    });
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
  if (!rows.length) {
    body.append(el("tr", {}, [el("td", { colspan: String(COLUMNS.length + 1), text: "No rows match." })]));
  }
  for (const item of rows) {
    const open = openDetails.has(item.id);
    const tr = el("tr");
    tr.append(el("td", { text: item.family }));
    tr.append(el("td", { text: item.provider }));
    tr.append(el("td", { class: "sku", text: item.sku, title: item.notes || item.billingFull }));
    tr.append(item.gpusText ? el("td", { class: "num", text: item.gpusText }) : dashCell("GPU count not listed"));
    tr.append(el("td", { text: item.billing, title: item.billingFull }));
    tr.append(item.region ? el("td", { text: item.region }) : dashCell("Region not recorded"));
    if (item.price == null) tr.append(dashCell("Not listed"));
    else tr.append(el("td", { class: "num", text: formatPrice(item.price) }));
    if (!item.instanceText) tr.append(dashCell("Instance price not listed"));
    else tr.append(el("td", { class: "num", text: item.instanceText }));
    for (const window of WINDOWS) {
      const text = formatPct(item.changes[window.id]);
      const direction = changeDirection(item.changes[window.id]);
      if (text == null) tr.append(dashCell(`No ${window.long} change`));
      else {
        const cell = el("td", { class: `num chg ${direction}`, text });
        tr.append(cell);
      }
    }
    const infoId = `info-${encodeURIComponent(item.id)}`;
    const info = el("button", {
      type: "button",
      class: "details-btn",
      id: infoId,
      text: open ? "Hide" : "Details",
      "aria-expanded": open ? "true" : "false",
    });
    info.addEventListener("click", () => {
      if (openDetails.has(item.id)) openDetails.delete(item.id);
      else openDetails.add(item.id);
      renderTable();
    });
    tr.append(el("td", {}, [info]));
    body.append(tr);
    if (open) {
      const detail = el("tr", { class: "detail-row" });
      const cell = el("td", { colspan: String(COLUMNS.length + 1) });
      const box = el("div", { class: "detail-body" });
      box.append(el("p", { text: item.billingFull }));
      box.append(item.notes
        ? el("p", { text: item.notes })
        : el("p", { class: "muted", text: "No notes on this row." }));
      const href = safeHttpUrl(item.source);
      const meta = el("p");
      if (href) {
        meta.append(el("a", { href, rel: "noopener noreferrer", target: "_blank", text: "Source" }));
        meta.append(document.createTextNode(` · ${item.fetched}`));
      } else {
        meta.textContent = item.fetched || "No source URL on this row.";
      }
      box.append(meta);
      cell.append(box);
      detail.append(cell);
      body.append(detail);
    }
  }
  table.append(body);
  wrap.replaceChildren(table);
  if (focusId) document.getElementById(focusId)?.focus();
}

function optionList(id, label, choices, current, onChange) {
  const wrap = el("label", { text: label });
  const select = el("select", { id, "aria-label": label });
  for (const choice of choices) {
    const allNames = { Provider: "All providers", GPU: "All GPUs", Billing: "All billing" };
    const [value, text] = Array.isArray(choice) ? choice : [choice, choice === "all" ? allNames[label] || "All" : choice];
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
  clear(root);
  const searchLabel = el("label", { text: "Filter" });
  const search = el("input", {
    type: "search",
    id: "table-search",
    placeholder: "SKU, provider, notes",
    "aria-label": "Filter the snapshot",
  });
  search.addEventListener("input", () => {
    state.table.q = search.value;
    renderTable();
  });
  searchLabel.append(search);
  root.append(
    searchLabel,
    optionList("table-provider", "Provider", ["all", ...model.providers()], state.table.provider, (value) => {
      state.table.provider = value;
      renderTable();
    }),
    optionList("table-gpu", "GPU", ["all", ...model.families()], state.table.gpu, (value) => {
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
  );
}

function boot() {
  readState();
  applyTheme(currentTheme(), { persist: false, redraw: false });
  document.getElementById("theme-toggle").addEventListener("click", () => {
    applyTheme(currentTheme() === "dark" ? "light" : "dark");
  });
  const frame = document.getElementById("chart");
  frame.addEventListener("pointermove", (event) => updateHover(event));
  frame.addEventListener("pointerdown", (event) => updateHover(event));
  frame.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") clearHover();
  });
  const observer = new ResizeObserver(() => {
    const width = Math.round(frame.clientWidth);
    if (model && width !== chart.lastWidth) drawChart();
  });
  observer.observe(frame);
  loadArchive().then((loaded) => {
    manifest = loaded.manifest;
    model = loaded.model;
    if (manifest.schema_version && manifest.schema_version !== 1) {
      document.getElementById("dateline-meta").textContent = `This page expects manifest schema 1 and found ${manifest.schema_version}.`;
    }
    if (!model.families().includes(state.gpu)) state.gpu = "H100";
    if (!model.providers().includes(state.provider)) state.provider = model.providers()[0];
    renderMeta();
    renderCards();
    renderControls();
    buildTableData();
    renderTableControls();
    renderTable();
    drawChart();
    syncUrl();
  }).catch(showError);
}

boot();
