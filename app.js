import {
  BENCHMARKS,
  WINDOWS,
  addDays,
  benchmarkQuotes,
  buildModel,
  compareRef,
  defaultWindowId,
  describeChange,
  describeGroupChange,
  fetchSortKey,
  formatAvg,
  formatDay,
  formatDayCompact,
  formatUsd,
  formatUtc,
  groupAverage,
  groupHistory,
  latestFetchRows,
  numberOrNull,
  parseCsv,
  usdParts,
  weekday,
  windowById,
  windowStatus,
} from "./logic.js";

const FAMILY_BLURB = { H100: "Hopper", H200: "Hopper", B200: "Blackwell", B300: "Blackwell Ultra" };
const SPARK = { tiny: { width: 64, height: 30 }, narrow: { width: 88, height: 30 }, wide: { width: 150, height: 32 } };
// A sparkline is never scaled tighter than this share of its price, so a 1% wobble stays small.
const MIN_RANGE = 0.1;

const VIEW_KEY = "gpu-index-view";

// vs: a window id or a picked YYYY-MM-DD day. gpus: the GPUs shown, or null for all.
// closed: GPU groups folded to their header.
const state = { vs: null, open: new Set(), gpus: null, closed: new Set() };
const wide = window.matchMedia("(min-width: 720px)");
const tiny = window.matchMedia("(max-width: 359px)");
let model = null;
let manifest = null;
let historyReady = false;
let loadedDays = [];

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of [].concat(children)) {
    if (child == null || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function svgEl(name, attrs = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) node.setAttribute(key, String(value));
  }
  return node;
}

function asset(path) {
  return new URL(path, document.baseURI).href;
}

function safeHttpUrl(raw) {
  try {
    const url = new URL(String(raw || "").trim().replace(/ /g, "%20"));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/* ---------- view state ---------- */

function gpuList(raw) {
  const list = [].concat(raw || []).flatMap((item) => String(item).split(",")).map((item) => item.trim().toUpperCase());
  const known = BENCHMARKS.filter((family) => list.includes(family));
  return known.length && known.length < BENCHMARKS.length ? new Set(known) : null;
}

function readState() {
  const params = new URLSearchParams(location.search);
  state.vs = params.get("vs");
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(VIEW_KEY) || "{}") || {};
  } catch {
    saved = {};
  }
  state.gpus = params.has("gpu") ? gpuList(params.get("gpu")) : gpuList(saved.gpus);
  state.closed = new Set(BENCHMARKS.filter((family) => [].concat(saved.closed || []).includes(family)));
}

// The filter is in the URL so a link can be shared; filter and folded groups are also kept on this device.
function saveView() {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify({ gpus: state.gpus ? [...state.gpus] : null, closed: [...state.closed] }));
  } catch {
    // Private mode or storage disabled: the view just isn't remembered.
  }
}

function syncUrl() {
  const url = new URL(location.href);
  if (state.vs === defaultWindowId(manifest.dates)) url.searchParams.delete("vs");
  else url.searchParams.set("vs", state.vs);
  if (state.gpus) url.searchParams.set("gpu", [...state.gpus].join(","));
  else url.searchParams.delete("gpu");
  const next = url.pathname + url.search + url.hash;
  if (next !== location.pathname + location.search + location.hash) history.replaceState(null, "", next);
}

/* ---------- loading ---------- */

async function fetchDay(date) {
  const file = await fetch(asset(`data/snapshots/${date}.csv`), { cache: "no-cache" });
  if (!file.ok) throw new Error(`data/snapshots/${date}.csv returned ${file.status}`);
  return { date, rows: latestFetchRows(parseCsv(await file.text())) };
}

// Today, the window days, and a picked day from the link are enough for prices and changes, so they
// load first. The rest of the archive only feeds the sparklines.
async function loadArchive(onFirst) {
  const response = await fetch(asset("data/manifest.json"), { cache: "no-cache" });
  if (!response.ok) throw new Error(`data/manifest.json returned ${response.status}`);
  const body = await response.json();
  if (!body || !Array.isArray(body.dates) || body.dates.length === 0) throw new Error("data/manifest.json has no dates");
  const dates = [...new Set(body.dates)].sort();
  const latest = dates.at(-1);
  const listed = new Set(dates);
  const picked = compareRef(state.vs, dates);
  const firstDates = [latest, ...WINDOWS.map((window) => addDays(latest, -window.days)), picked?.thenDate].filter((date) => listed.has(date));
  const first = await Promise.all([...new Set(firstDates)].map(fetchDay));
  loadedDays = first;
  onFirst({ manifest: body, dates, model: buildModel(first) });
  const loaded = new Set(first.map((day) => day.date));
  const rest = await Promise.all(dates.filter((date) => !loaded.has(date)).map(fetchDay));
  loadedDays = [...loadedDays, ...rest.filter((day) => !loadedDays.some((have) => have.date === day.date))];
  return { manifest: body, dates, model: buildModel(loadedDays) };
}

// A day picked before the whole archive has arrived is fetched on its own.
async function ensureDay(date) {
  if (model.present.has(date) || !manifest.dates.includes(date)) return;
  const day = await fetchDay(date);
  if (!loadedDays.some((have) => have.date === date)) loadedDays = [...loadedDays, day];
  model = buildModel(loadedDays);
}

function showError(error) {
  const text = `The price archive didn’t load. Serve this folder over HTTP (opening the file directly will not work). ${error.message || ""}`.trim();
  const root = document.getElementById("prices");
  if (!model) {
    root.removeAttribute("aria-busy");
    root.replaceChildren(el("p", { class: "banner", text }));
    document.getElementById("dateline").textContent = "unavailable";
  } else {
    root.prepend(el("p", { class: "banner", text: `Price history didn’t load, so the sparklines are empty. ${error.message || ""}`.trim() }));
  }
}

/* ---------- comparison window ---------- */

function firstDate() {
  return manifest?.dates?.[0] ?? null;
}

function currentRef() {
  return compareRef(state.vs, manifest.dates) || compareRef(defaultWindowId(manifest.dates), manifest.dates);
}

function cards() {
  return benchmarkQuotes(model, [currentRef()]);
}

let noteTimer = 0;

function showNote(text, { sticky = false } = {}) {
  const note = document.getElementById("vs-note");
  clearTimeout(noteTimer);
  note.textContent = text;
  note.hidden = !text;
  if (text && !sticky) noteTimer = setTimeout(() => renderNote(), 4000);
}

// A picked day keeps a line under the switch naming the snapshot it compares with.
function renderNote() {
  const ref = currentRef();
  if (ref.kind !== "date") return showNote("");
  const picked = formatDay(ref.requested);
  showNote(ref.nearest
    ? `No snapshot on ${picked}, so comparing with the nearest earlier one: ${weekday(ref.thenDate)} ${ref.long}.`
    : `Comparing with ${weekday(ref.thenDate)} ${ref.long}.`, { sticky: true });
}

function setWindow(id) {
  const status = windowStatus(id, manifest.dates);
  if (!status.enabled) {
    showNote(`${windowById(id).long} ago is ${formatDay(status.thenDate)}, before the archive starts on ${formatDay(firstDate())}.`);
    return;
  }
  if (state.vs === id) return;
  state.vs = id;
  renderSwitch();
  renderTable();
  syncUrl();
}

async function setDay(day) {
  const ref = compareRef(day, manifest.dates);
  if (!ref) {
    showNote(`Pick a day from ${formatDay(firstDate())} to ${formatDay(addDays(model.latestDate, -1))}.`);
    renderSwitch();
    return;
  }
  state.vs = day;
  try {
    await ensureDay(ref.thenDate);
  } catch (error) {
    showError(error);
  }
  renderSwitch();
  renderTable();
  syncUrl();
}

function renderSwitch() {
  const ref = currentRef();
  for (const button of document.querySelectorAll("#bar [data-window]")) {
    const id = button.dataset.window;
    const status = windowStatus(id, manifest.dates);
    button.setAttribute("aria-pressed", ref.kind === "window" && ref.id === id ? "true" : "false");
    button.setAttribute("aria-disabled", status.enabled ? "false" : "true");
    button.querySelector(".why").textContent = status.enabled ? "" : `(${status.note})`;
    button.title = status.enabled ? `Compare with ${formatDay(status.thenDate)}` : `${windowById(id).long} ago: ${status.note}`;
  }
  const input = document.getElementById("pick-date");
  input.min = firstDate();
  input.max = addDays(model.latestDate, -1);
  input.value = ref.kind === "date" ? ref.requested : "";
  const pick = document.getElementById("pick-btn");
  pick.setAttribute("aria-pressed", ref.kind === "date" ? "true" : "false");
  const pickedDay = ref.kind === "date" ? formatDayCompact(ref.requested, model.latestDate) : "";
  pick.querySelector(".long").textContent = pickedDay || "Pick date";
  pick.setAttribute("aria-label", pickedDay ? `Pick date, ${pickedDay} picked` : "Pick date");
  pick.title = `Compare with any day from ${formatDay(firstDate())} to ${formatDay(input.max)}`;
  renderNote();
}

// Touch screens tap the transparent date input itself, which opens the native picker everywhere.
// With a mouse or keyboard, the button opens it.
function openPicker() {
  const input = document.getElementById("pick-date");
  try {
    input.showPicker();
  } catch {
    input.focus();
  }
}

/* ---------- pieces ---------- */

function priceNode(value) {
  const parts = usdParts(value, 4);
  if (!parts) {
    return el("span", { class: "px na" }, [
      el("span", { "aria-hidden": "true", text: "—" }),
      el("span", { class: "sr-only", text: "No price listed" }),
    ]);
  }
  const node = el("span", { class: "px", text: parts.text });
  if (parts.pad) node.append(el("span", { class: "pad", "aria-hidden": "true", text: parts.pad }));
  return node;
}

// "▼ 4.2% cheaper than 1 week ago (was $3.5912 on 9 Dec)". The words carry the direction; the arrow repeats it.
function changeNode(d, tag = "span") {
  const node = el(tag, { class: `chg ${d.direction}` });
  if (d.arrow) node.append(el("span", { class: "chg-arrow", "aria-hidden": "true", text: d.arrow }));
  node.append(el("strong", { text: d.main }));
  if (d.since) node.append(`, ${d.since}`);
  if (d.vs) node.append(` ${d.vs}`);
  if (d.was) node.append(" ", el("span", { class: "chg-was", text: `(${d.was})` }));
  return node;
}

function changeLine(comparison, window, tag = "span") {
  return changeNode(describeChange(comparison, window, { firstDate: firstDate(), refDate: model.latestDate }), tag);
}

function historyStats(points) {
  let low = null;
  let high = null;
  let missing = 0;
  for (const point of points) {
    if (point.value == null) {
      missing += 1;
      continue;
    }
    if (!low || point.value < low.value) low = point;
    if (!high || point.value > high.value) high = point;
  }
  return { low, high, missing };
}

function scaleFor(points, top, bottom) {
  const { low, high } = historyStats(points);
  if (!low) return null;
  const span = Math.max(high.value - low.value, high.value * MIN_RANGE) || 1;
  const mid = (high.value + low.value) / 2;
  const min = mid - span / 2;
  return (value) => bottom - ((value - min) / span) * (bottom - top);
}

// Breaks the line wherever a day has no price. A lone priced day between gaps becomes a dot.
function linePath(points, x, y, from = 0) {
  let d = "";
  const dots = [];
  for (let i = from; i < points.length; i += 1) {
    const value = points[i].value;
    if (value == null) continue;
    const prev = i > from ? points[i - 1].value : null;
    const next = i + 1 < points.length ? points[i + 1].value : null;
    if (prev == null) {
      if (next == null) dots.push([x(i), y(value)]);
      else d += `M${x(i).toFixed(1)} ${y(value).toFixed(1)}`;
    } else {
      d += `L${x(i).toFixed(1)} ${y(value).toFixed(1)}`;
    }
  }
  return { d, dots };
}

function drawLine(svg, points, x, y, cls, from = 0) {
  const { d, dots } = linePath(points, x, y, from);
  if (d) svg.append(svgEl("path", { d, class: cls }));
  for (const [cx, cy] of dots) svg.append(svgEl("circle", { cx, cy, r: 1.6, class: `${cls} dot` }));
}

function historyLabel(points, { subject = "Price history", format = formatUsd } = {}) {
  const { low, high, missing } = historyStats(points);
  const span = `${formatDay(points[0].date, { short: true })} to ${formatDay(points.at(-1).date, { short: true })}`;
  if (!low) return `${subject}, ${span}: no price listed.`;
  const priced = points.length - missing;
  if (priced === 1) return `${subject}: only ${formatDay(low.date, { short: true })} so far, ${format(low.value)}.`;
  const range = low.value === high.value
    ? `${format(low.value)} throughout`
    : `low ${format(low.value)} on ${formatDayCompact(low.date, model.latestDate)}, high ${format(high.value)} on ${formatDayCompact(high.date, model.latestDate)}`;
  const gaps = missing ? `, no value on ${missing} ${missing === 1 ? "day" : "days"}` : "";
  return `${subject}, ${span}: ${range}${gaps}.`;
}

// thenDate gets a ring; with a direction, the stretch since thenDate is drawn in that direction's colour.
function sparkline(points, { label, thenDate, direction = null, tooltip = false }) {
  const size = wide.matches ? SPARK.wide : tiny.matches ? SPARK.tiny : SPARK.narrow;
  const box = el("span", { class: "spark-box", style: `width:${size.width}px;height:${size.height}px` });
  if (tooltip && label) box.title = label;
  if (!historyReady) {
    box.classList.add("pending");
    return box;
  }
  const svg = svgEl("svg", {
    class: "spark",
    width: size.width,
    height: size.height,
    viewBox: `0 0 ${size.width} ${size.height}`,
    role: "img",
    "aria-label": label,
  });
  const pad = 3.5;
  const y = scaleFor(points, pad, size.height - pad);
  if (!y) {
    svg.append(svgEl("line", { x1: pad, x2: size.width - pad, y1: size.height / 2, y2: size.height / 2, class: "spark-empty" }));
    box.append(svg);
    return box;
  }
  const step = points.length > 1 ? (size.width - pad * 2) / (points.length - 1) : 0;
  const x = (i) => (points.length > 1 ? pad + i * step : size.width / 2);
  drawLine(svg, points, x, y, "spark-line");
  const thenIndex = points.findIndex((point) => point.date === thenDate);
  if (thenIndex >= 0 && points[thenIndex].value != null) {
    if (direction) drawLine(svg, points, x, y, `spark-since ${direction}`, thenIndex);
    svg.append(svgEl("circle", { cx: x(thenIndex), cy: y(points[thenIndex].value), r: 2.6, class: "spark-then" }));
  }
  const last = points.at(-1);
  if (last.value != null) svg.append(svgEl("circle", { cx: x(points.length - 1), cy: y(last.value), r: 2.4, class: "spark-now" }));
  box.append(svg);
  return box;
}

function quoteSparkline(quote, comparison) {
  if (!historyReady) return sparkline([], {});
  const points = model.pointsFor(quote.id);
  const moved = comparison.status === "cheaper" || comparison.status === "pricier";
  return sparkline(points, { label: historyLabel(points), thenDate: comparison.thenDate, direction: moved ? comparison.status : null });
}

/* ---------- table ---------- */

function visibleCards() {
  return cards().filter((card) => !state.gpus || state.gpus.has(card.family));
}

function renderTable() {
  const root = document.getElementById("prices");
  root.removeAttribute("aria-busy");
  const window = currentRef();
  const table = el("table", { class: "prices", role: "table" });
  table.append(el("caption", {
    class: "sr-only",
    text: `Cloud GPU prices in US dollars per GPU-hour on ${formatDay(model.latestDate)}, grouped by GPU, with the change since ${window.ago} and each row’s daily price history. Each GPU heading shows the average price and can fold its rows away; each row has a button that shows details and a larger chart.`,
  }));
  table.append(el("thead", { role: "rowgroup" }, el("tr", { role: "row" }, [
    el("th", { scope: "col", role: "columnheader", class: "name", text: "Provider and pricing" }),
    el("th", { scope: "col", role: "columnheader", class: "px-h", text: "$/GPU-hr" }),
    el("th", { scope: "col", role: "columnheader", class: "chg-h", text: `Change vs ${window.ago}` }),
    el("th", { scope: "col", role: "columnheader", class: "spark-h", text: `Since ${formatDayCompact(firstDate(), model.latestDate)}` }),
  ])));
  for (const card of visibleCards()) {
    const closed = state.closed.has(card.family);
    table.append(groupHead(card, window, closed));
    const rows = el("tbody", { role: "rowgroup", class: "group-rows", id: `g-rows-${card.family}` });
    for (const quote of card.quotes) rows.append(...quoteRows(quote, window));
    rows.hidden = closed;
    table.append(rows);
  }
  root.replaceChildren(table);
}

function avgNode(text) {
  const label = el("span", { class: "avg-label", text: "avg" });
  return [label, " ", text ? el("span", { class: "px", text }) : priceNode(null)];
}

// The heading's change is a direct same-quotes comparison and the line is chained day by day, so the
// stretch since the compared day is only coloured when both point the same way.
function groupSparkline(card, group) {
  if (!historyReady) return sparkline([], {});
  const points = groupHistory(model, card);
  const then = points.find((point) => point.date === group.thenDate)?.value ?? null;
  const now = points.at(-1)?.value ?? null;
  const agrees = then != null && now != null
    && ((group.status === "cheaper" && now < then) || (group.status === "pricier" && now > then));
  const history = historyLabel(points, { subject: `${card.family} average`, format: (value) => formatAvg(value) });
  const index = group.avg == null
    ? ""
    : ` Same-quotes index anchored to today’s ${formatAvg(group.avg)} average: each day moves only by the quotes priced on both days.`;
  return sparkline(points, {
    label: `${history}${index}`,
    tooltip: true,
    thenDate: group.thenDate,
    direction: agrees ? group.status : null,
  });
}

function foldLabel(card, closed) {
  return closed ? `Show ${card.quotes.length}` : "Hide";
}

function chevron() {
  const svg = svgEl("svg", { class: "g-chev", width: 18, height: 18, viewBox: "0 0 18 18", "aria-hidden": "true", focusable: "false" });
  svg.append(svgEl("path", { d: "M4.5 7l4.5 4.5L13.5 7" }));
  return svg;
}

// A filled bar so a GPU reads as a section, not as another row. The whole bar folds the group;
// the average, its change and its sparkline stay visible when folded.
// "avg $5.12 · ▼ 3.1% cheaper than 1 week ago (was $5.28)".
function groupHead(card, window, closed) {
  const group = groupAverage(card, window.id);
  const d = describeGroupChange(group, window, { firstDate: firstDate(), refDate: model.latestDate });
  const toggle = el("button", {
    type: "button",
    class: "g-btn",
    id: `g-${card.family}`,
    "aria-expanded": closed ? "false" : "true",
    "aria-controls": `g-rows-${card.family}`,
  }, [
    el("span", { class: "g-act", text: foldLabel(card, closed) }),
    el("span", { class: "sr-only", text: ` ${card.family} rows` }),
    chevron(),
  ]);
  toggle.addEventListener("click", () => toggleGroup(card));
  const quotes = `${group.count} ${group.count === 1 ? "quote" : "quotes"}`;
  return el("tbody", { role: "rowgroup", class: "group-head" }, el("tr", { role: "row", class: closed ? "group-h closed" : "group-h" },
    el("th", { colspan: 4, scope: "rowgroup", role: "rowheader", class: "g-cell" }, [
      el("span", { class: "g-title" }, [
        el("span", { class: "g-name", text: card.family }),
        el("span", { class: "blurb", text: FAMILY_BLURB[card.family] || "" }),
      ]),
      el("span", { class: "g-meta", text: group.count ? `avg of ${quotes}` : "no prices today" }),
      el("span", { class: "g-avg" }, avgNode(d.level)),
      el("span", { class: "g-chg" }, changeNode(d)),
      el("span", { class: "g-spark" }, groupSparkline(card, group)),
      toggle,
    ])));
}

const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

function toggleGroup(card) {
  const family = card.family;
  const closing = !state.closed.has(family);
  if (closing) state.closed.add(family);
  else state.closed.delete(family);
  saveView();
  const button = document.getElementById(`g-${family}`);
  button.setAttribute("aria-expanded", closing ? "false" : "true");
  button.querySelector(".g-act").textContent = foldLabel(card, closing);
  const head = button.closest(".group-h");
  // The bar squares its bottom corners onto the rows while they show, so it rounds them only once they are gone.
  if (!closing) head.classList.remove("closed");
  fold(document.getElementById(`g-rows-${family}`), closing, () => head.classList.toggle("closed", state.closed.has(family)));
}

// Animates from whatever height the rows have right now, so a second tap mid-animation reverses smoothly.
function fold(node, closing, done) {
  const from = node.hidden ? 0 : node.getBoundingClientRect().height;
  for (const animation of node.getAnimations?.() ?? []) animation.cancel();
  node.hidden = false;
  if (!closing) redrawOpenCharts();
  const to = closing ? 0 : node.getBoundingClientRect().height;
  const finish = () => {
    node.style.overflow = "";
    node.hidden = closing;
    done();
  };
  if (reduceMotion.matches || !node.animate) {
    finish();
    return;
  }
  node.style.overflow = "hidden";
  const animation = node.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 220, easing: "ease-out" });
  animation.onfinish = finish;
}

function renderFilters() {
  for (const button of document.querySelectorAll("#filters [data-gpu]")) {
    const gpu = button.dataset.gpu;
    const on = gpu === "all" ? !state.gpus : Boolean(state.gpus?.has(gpu));
    button.setAttribute("aria-pressed", on ? "true" : "false");
  }
}

// From "All", a GPU chip shows only that GPU; further chips add to or remove from the selection.
function setFilter(gpu) {
  if (gpu === "all") {
    state.gpus = null;
  } else {
    const next = new Set(state.gpus || []);
    if (next.has(gpu)) next.delete(gpu);
    else next.add(gpu);
    state.gpus = gpuList([...next]);
  }
  saveView();
  renderFilters();
  renderTable();
  syncUrl();
}

function detailId(quote) {
  return `d-${quote.family}-${quote.provider}-${quote.billing}`.replace(/[^A-Za-z0-9-]/g, "");
}

function quoteRows(quote, window) {
  const comparison = quote.comparisons[window.id];
  const open = state.open.has(quote.id);
  const id = detailId(quote);
  const toggle = el("button", {
    type: "button",
    class: "row-btn",
    "aria-expanded": open ? "true" : "false",
    "aria-controls": id,
  }, [
    el("span", { class: "prov", text: quote.provider }),
    el("span", { class: "type" }, [quote.billingLabel, el("span", { class: "chev", "aria-hidden": "true", text: "›" })]),
    el("span", { class: "sr-only", text: `, ${quote.family}. ${open ? "Hide" : "Show"} details and chart` }),
  ]);
  toggle.addEventListener("click", () => toggleRow(quote));
  const row = el("tr", { role: "row", class: open ? "row open" : "row" }, [
    el("th", { scope: "row", role: "rowheader", class: "name" }, toggle),
    el("td", { role: "cell", class: "px-c" }, priceNode(quote.price)),
    el("td", { role: "cell", class: "chg-c" }, changeLine(comparison, window)),
    el("td", { role: "cell", class: "spark-c" }, quoteSparkline(quote, comparison)),
  ]);
  if (!open) return [row];
  return [row, detailRow(quote, window, id)];
}

function toggleRow(quote) {
  if (state.open.has(quote.id)) state.open.delete(quote.id);
  else state.open.add(quote.id);
  renderTable();
  document.querySelector(`[aria-controls="${detailId(quote)}"]`)?.focus({ preventScroll: true });
}

/* ---------- expanded row ---------- */

function detailRow(quote, window, id) {
  const cell = el("td", { role: "cell", colspan: 4 });
  const chartBox = el("div", { class: "big", "data-id": quote.id });
  const readout = el("p", { class: "readout", "aria-live": "polite" });
  cell.append(chartBox, readout);

  const facts = el("dl", { class: "facts" });
  const add = (term, value) => facts.append(el("div", {}, [el("dt", { text: term }), el("dd", {}, value)]));
  add("Listing", `${quote.sku}${quote.gpuCount ? ` · ${quote.gpuCount} GPUs` : ""}`);
  if (quote.region) add("Region", quote.region);
  const changes = el("ul", { class: "changes" });
  const listed = new Set();
  const addChange = (comparison, ref) => {
    const line = changeLine(comparison, ref, "li");
    if (listed.has(line.textContent)) return;
    listed.add(line.textContent);
    changes.append(line);
  };
  for (const item of WINDOWS) {
    if (windowStatus(item.id, manifest.dates).enabled) addChange(quote.comparisons[item.id], item);
  }
  if (window.kind === "date") addChange(quote.comparisons[window.id], window);
  add("Changes", changes);
  const instance = numberOrNull(quote.row.price_usd_per_instance_hour);
  if (instance != null) add("Per instance", `${formatUsd(instance)} per hour`);
  const href = safeHttpUrl(quote.row.source_url);
  if (href) add("Source", el("a", { href, rel: "noopener noreferrer", text: new URL(href).hostname.replace(/^www\./, "") }));
  cell.append(facts);

  requestAnimationFrame(() => drawBig(chartBox, readout, quote, quote.comparisons[window.id]));
  return el("tr", { role: "row", class: "detail", id }, cell);
}

function readoutText(point, latest) {
  const day = `${weekday(point.date).slice(0, 3)} ${formatDay(point.date, { short: true })}`;
  if (point.value != null) return `${day}: ${formatUsd(point.value)}${latest ? " (latest)" : ""}`;
  return `${day}: no price${point.inArchive ? " listed" : " (no snapshot that day)"}`;
}

function drawBig(box, readout, quote, comparison) {
  if (!box.isConnected) return;
  if (!historyReady) {
    box.replaceChildren(el("p", { class: "loading", text: "The chart appears when the price history has loaded." }));
    return;
  }
  const points = model.pointsFor(quote.id);
  const width = Math.max(240, Math.round(box.clientWidth));
  const height = wide.matches ? 190 : 160;
  const m = { top: 12, right: 74, bottom: 28, left: 4 };
  const y = scaleFor(points, m.top, height - m.bottom);
  const svg = svgEl("svg", {
    class: "big-chart",
    width,
    height,
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    tabindex: 0,
    "aria-label": `${quote.provider} ${quote.family} ${quote.billingLabel.toLowerCase()}. ${historyLabel(points)} Use the left and right arrow keys to read each day.`,
  });
  box.replaceChildren(svg);
  const latestIndex = points.length - 1;
  readout.textContent = readoutText(points[latestIndex], true);
  if (!y) {
    svg.append(svgEl("text", { x: m.left, y: height / 2, class: "axis" })).textContent = "No price listed in the archive.";
    return;
  }
  const plotRight = width - m.right;
  const step = points.length > 1 ? (plotRight - m.left - 4) / (points.length - 1) : 0;
  const x = (i) => m.left + 2 + i * step;
  const { low, high } = historyStats(points);
  const guides = low.value === high.value ? [high] : [high, low];
  for (const point of guides) {
    const gy = y(point.value);
    svg.append(svgEl("line", { x1: m.left, x2: plotRight, y1: gy, y2: gy, class: "guide" }));
    const label = svgEl("text", { x: plotRight + 6, y: gy + 4, class: "axis" });
    label.textContent = formatUsd(point.value);
    svg.append(label);
  }
  for (const [i, anchor] of [[0, "start"], [latestIndex, "end"]]) {
    const label = svgEl("text", { x: anchor === "start" ? m.left : plotRight, y: height - 6, "text-anchor": anchor, class: "axis" });
    label.textContent = formatDayCompact(points[i].date, model.latestDate);
    svg.append(label);
  }
  drawLine(svg, points, x, y, "big-line");
  const thenIndex = points.findIndex((point) => point.date === comparison.thenDate);
  if (thenIndex >= 0 && points[thenIndex].value != null) {
    if (comparison.status === "cheaper" || comparison.status === "pricier") {
      drawLine(svg, points, x, y, `big-since ${comparison.status}`, thenIndex);
    }
    svg.append(svgEl("circle", { cx: x(thenIndex), cy: y(points[thenIndex].value), r: 3.5, class: "spark-then" }));
  }
  if (points[latestIndex].value != null) {
    svg.append(svgEl("circle", { cx: x(latestIndex), cy: y(points[latestIndex].value), r: 3.5, class: "spark-now" }));
  }

  const cross = svgEl("line", { y1: m.top - 6, y2: height - m.bottom, class: "cross", visibility: "hidden" });
  const dot = svgEl("circle", { r: 4, class: "cross-dot", visibility: "hidden" });
  svg.append(cross, dot);
  let selected = null;
  const select = (i) => {
    selected = i == null ? null : Math.max(0, Math.min(latestIndex, i));
    if (selected == null) {
      cross.setAttribute("visibility", "hidden");
      dot.setAttribute("visibility", "hidden");
      readout.textContent = readoutText(points[latestIndex], true);
      return;
    }
    const point = points[selected];
    cross.setAttribute("x1", x(selected));
    cross.setAttribute("x2", x(selected));
    cross.setAttribute("visibility", "visible");
    if (point.value != null) {
      dot.setAttribute("cx", x(selected));
      dot.setAttribute("cy", y(point.value));
      dot.setAttribute("visibility", "visible");
    } else {
      dot.setAttribute("visibility", "hidden");
    }
    readout.textContent = readoutText(point, selected === latestIndex);
  };
  const indexAt = (event) => {
    const rect = svg.getBoundingClientRect();
    return step ? Math.round((event.clientX - rect.left - m.left - 2) / step) : 0;
  };
  svg.addEventListener("pointerdown", (event) => select(indexAt(event)));
  svg.addEventListener("pointermove", (event) => {
    if (event.pointerType === "mouse" || event.buttons) select(indexAt(event));
  });
  svg.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") select(null);
  });
  svg.addEventListener("keydown", (event) => {
    const keys = { ArrowLeft: -1, ArrowRight: 1 };
    if (event.key in keys) select((selected ?? latestIndex) + keys[event.key]);
    else if (event.key === "Home") select(0);
    else if (event.key === "End") select(latestIndex);
    else if (event.key === "Escape") select(null);
    else return;
    event.preventDefault();
  });
}

/* ---------- header ---------- */

function isoInstant(stamp) {
  const m = String(stamp).match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) (PST|PDT)$/);
  return m ? `${m[1]}T${m[2]}${m[3] === "PDT" ? "-07:00" : "-08:00"}` : null;
}

function renderMeta() {
  const stamp = model.latestRows()[0]?.row.fetched_at_pt || manifest.latest_fetch_pt || "";
  const day = stamp.slice(0, 10);
  const time = document.getElementById("dateline");
  time.textContent = day ? `${weekday(day).slice(0, 3)} ${formatDay(day, { short: true })}, ${stamp.slice(11)}` : stamp;
  const iso = isoInstant(stamp);
  if (iso) time.setAttribute("datetime", iso);
  const ageHours = (Date.now() - fetchSortKey(stamp)) / 3.6e6;
  const stale = document.getElementById("stale");
  stale.hidden = !(ageHours > 36);
  if (!stale.hidden) stale.textContent = ` · no new prices for ${Math.floor(ageHours / 24)} days`;
  const csv = `data/snapshots/${model.latestDate}.csv`;
  for (const idName of ["csv-link", "csv-link-2"]) document.getElementById(idName).href = csv;
  document.getElementById("first-day").textContent = formatDay(firstDate());
  document.getElementById("footer-meta").textContent = `${manifest.dates.length} daily snapshots · manifest written ${formatUtc(manifest.updated_at)}`;
  document.title = `GPU Price Index — prices as of ${formatDay(model.latestDate)}`;
}

/* ---------- boot ---------- */

function redrawOpenCharts() {
  for (const row of document.querySelectorAll("tr.detail")) {
    if (row.closest("[hidden]")) continue;
    const quote = cards().flatMap((card) => card.quotes).find((item) => item.id === row.querySelector(".big")?.dataset.id);
    if (quote) drawBig(row.querySelector(".big"), row.querySelector(".readout"), quote, quote.comparisons[currentRef().id]);
  }
}

function boot() {
  readState();
  for (const button of document.querySelectorAll("#bar [data-window]")) {
    button.addEventListener("click", () => setWindow(button.dataset.window));
  }
  document.getElementById("pick-btn").addEventListener("click", openPicker);
  document.getElementById("pick-date").addEventListener("change", (event) => {
    if (event.target.value) setDay(event.target.value);
  });
  for (const button of document.querySelectorAll("#filters [data-gpu]")) {
    button.addEventListener("click", () => setFilter(button.dataset.gpu));
  }
  renderFilters();
  for (const query of [wide, tiny]) query.addEventListener("change", () => model && renderTable());
  let lastWidth = 0;
  new ResizeObserver(([entry]) => {
    const width = Math.round(entry.contentRect.width);
    if (model && historyReady && width !== lastWidth) redrawOpenCharts();
    lastWidth = width;
  }).observe(document.getElementById("prices"));

  loadArchive((first) => {
    manifest = { ...first.manifest, dates: first.dates };
    model = first.model;
    if (!compareRef(state.vs, manifest.dates)) state.vs = defaultWindowId(manifest.dates);
    renderMeta();
    renderSwitch();
    renderTable();
  }).then((loaded) => {
    manifest = { ...loaded.manifest, dates: loaded.dates };
    model = loaded.model;
    historyReady = true;
    renderTable();
    syncUrl();
  }).catch(showError);
}

boot();
