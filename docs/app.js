/* house-recon web UI: address normalization via the U.S. Census Bureau
 * geocoder (the page's only network call — pasted text never leaves the
 * browser), then the recon.js engine, then the report renderer. */

"use strict";

// County adapters shipped in the CLI, keyed by county FIPS (GEOID).
const CLI_COUNTY_ADAPTERS = { "39017": "butler-oh (Butler County, OH)" };

// County Worker (workers/county): fetches the county auditor record with
// CORS so this page can use it. Set after `wrangler deploy`, e.g.
// "https://house-recon-county.<account>.workers.dev". The ?county_worker=
// URL param overrides it (handy for local `wrangler dev` testing).
const COUNTY_WORKER_DEFAULT = "https://house-recon-county.county.workers.dev";
const COUNTY_WORKER_URL = ((new URLSearchParams(location.search)
  .get("county_worker")) || COUNTY_WORKER_DEFAULT).replace(/\/+$/, "");
// County GEOID -> Worker route, loaded from the Worker's own registry so the
// page never hard-codes a county list.
let countyRoutes = null;
async function loadCountyRoutes() {
  countyRoutes = {};
  if (!COUNTY_WORKER_URL) return;
  try {
    const res = await fetch(`${COUNTY_WORKER_URL}/counties`);
    const data = await res.json();
    for (const c of (data && data.counties) || []) {
      if (c.geoid && c.route) countyRoutes[c.geoid] = c.route;
    }
  } catch { /* county feature silently unavailable */ }
}
const countyRoutesReady = loadCountyRoutes();

const $ = id => document.getElementById(id);
const state = { address: null, zip: null, countySections: null,
                countyMeta: null, zpid: null, soldWindow: "6mo",
                soldRetried: false };

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function setStatus(el, msg, isErr) {
  el.textContent = msg;
  el.classList.toggle("err", !!isErr);
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// ---------- Census geocoder ----------

const CENSUS_BASE = "https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress";

function censusJsonp(q) {
  return new Promise((resolve, reject) => {
    const cb = "hrCensusCb" + Date.now();
    const script = document.createElement("script");
    const timer = setTimeout(() => { cleanup(); reject(new Error("timeout")); }, 12000);
    function cleanup() {
      clearTimeout(timer); delete window[cb]; script.remove();
    }
    window[cb] = data => { cleanup(); resolve(data); };
    script.src = `${CENSUS_BASE}?address=${encodeURIComponent(q)}` +
      "&benchmark=Public_AR_Current&vintage=Current_Current&layers=Counties" +
      `&format=jsonp&callback=${cb}`;
    script.onerror = () => { cleanup(); reject(new Error("jsonp failed")); };
    document.head.appendChild(script);
  });
}

async function censusLookup(q) {
  // The Census geocoder sends no CORS headers; JSONP is its browser transport.
  const data = await censusJsonp(q);
  const matches = (data.result && data.result.addressMatches) || [];
  return matches.map(m => {
    const geo = m.geographies || {};
    const countyKey = Object.keys(geo).find(k => k.includes("Counties"));
    const county = countyKey && geo[countyKey] && geo[countyKey][0];
    const zipM = (m.matchedAddress || "").match(/\b(\d{5})(?:-\d{4})?\s*$/);
    const c = m.coordinates || {};
    return {
      address: m.matchedAddress,
      zip: zipM ? zipM[1] : null,
      coords: (typeof c.y === "number" && typeof c.x === "number")
        ? { lat: c.y, lon: c.x, source: "census" } : null,
      county: county
        ? { name: county.NAME || county.BASENAME, geoid: county.GEOID }
        : null,
    };
  });
}

// ---------- step 1: address ----------

function marketUrl(zip) { return `https://www.redfin.com/zipcode/${zip}/housing-market`; }
function soldUrl(zip, window) {
  return `https://www.redfin.com/zipcode/${zip}/filter/include=sold-` +
    `${window || "6mo"},property-type=house`;
}

function setOpenLink(id, href) {
  const a = $(id);
  a.href = href;
  a.removeAttribute("aria-disabled");
  refreshAttention();
}

function applyZip(zip) {
  if (!zip) return;
  state.zip = zip;
  setOpenLink("open-market", marketUrl(zip));
  setOpenLink("open-sold", soldUrl(zip));
  $("ex-market").textContent = `redfin.com/zipcode/${zip}/housing-market`;
  $("ex-sold").textContent =
    `redfin.com/zipcode/${zip}/filter/include=sold-6mo,property-type=house`;
}

function renderMatches(matches) {
  const box = $("addr-matches");
  box.innerHTML = "";
  matches.forEach((m, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "match";
    const adapter = m.county && CLI_COUNTY_ADAPTERS[m.county.geoid];
    const auto = m.county && COUNTY_WORKER_URL && countyRoutes &&
      countyRoutes[m.county.geoid];
    btn.innerHTML = `${esc(m.address)}<span class="county">${
      m.county ? esc(m.county.name) : "county unknown"}${
      auto ? " — ✅ county record fetched automatically"
           : adapter ? ` — ✅ CLI county adapter: ${esc(adapter)}`
                     : " — no county adapter yet (browser analysis unaffected)"}</span>`;
    btn.addEventListener("click", () => selectMatch(m, btn));
    box.appendChild(btn);
    if (matches.length === 1 && i === 0) selectMatch(m, btn);
  });
}

// ---------- county record via the Worker ----------

const STREET_SUFFIXES = new Set([
  "st", "street", "ave", "avenue", "dr", "drive", "rd", "road", "ln", "lane",
  "ct", "court", "cir", "circle", "blvd", "boulevard", "way", "pl", "place",
  "trl", "trail", "pike", "hwy", "ter", "terrace"]);

const STREET_DIRECTIONS = new Set([
  "n", "s", "e", "w", "ne", "nw", "se", "sw",
  "north", "south", "east", "west"]);

function splitStreetAddress(addr) {
  const first = addr.split(",")[0].trim();
  const m = first.match(/^(\d+)\s+(.+)$/);
  if (!m) return null;
  const tokens = m[2].split(/\s+/);
  while (tokens.length > 1 && STREET_SUFFIXES.has(
      tokens[tokens.length - 1].toLowerCase().replace(/\.$/, ""))) {
    tokens.pop();
  }
  const street = tokens.join(" ");
  // County portals search street names begins-with, and most index the
  // direction separately — so "S High St" finds nothing while "High" hits.
  // Try the fuller form first, then progressively barer ones.
  const variants = [street];
  if (tokens.length > 1 &&
      STREET_DIRECTIONS.has(tokens[0].toLowerCase().replace(/\.$/, ""))) {
    variants.push(tokens.slice(1).join(" "));
  }
  return { number: m[1], variants };
}

async function fetchCountyRecord(address, county) {
  const status = $("county-status");
  state.countySections = null;
  state.countyMeta = null;
  await countyRoutesReady;
  const route = county && countyRoutes[county.geoid];
  if (!route || !COUNTY_WORKER_URL) { setStatus(status, ""); return; }
  const parts = splitStreetAddress(address);
  if (!parts) return;
  setStatus(status, `🏛 Fetching the ${county.name} auditor record ` +
    "(owner, transfers, values, taxes)…");
  try {
    let data = null;
    for (const street of parts.variants) {
      const res = await fetch(`${COUNTY_WORKER_URL}/${route}` +
        `?number=${encodeURIComponent(parts.number)}` +
        `&street=${encodeURIComponent(street)}`);
      data = await res.json();
      if (data.ok) break;
    }
    if (data.ok && data.sections) {
      state.countySections = data.sections;
      state.countyMeta = { name: data.name || county.name,
                           state: data.state || null,
                           matches: data.matches || 1 };
      setStatus(status, `🏛 ${state.countyMeta.name} record fetched ✓` +
        (state.countyMeta.matches > 1
          ? ` (closest of ${state.countyMeta.matches} matches — check the ` +
            "owner/address in the report)"
          : "") +
        " — it will appear in the report" +
        (state.countyMeta.state === "OH" ? " with an Ohio tax projection." : "."));
    } else {
      setStatus(status, "🏛 County record unavailable (" +
        (data.detail || data.error || "no data") +
        ") — analysis continues without it.");
    }
  } catch {
    setStatus(status,
      "🏛 County lookup unreachable — analysis continues without it.");
  }
}

// ---------- aerial view of the lot ----------

// Public-domain orthoimagery (USDA NAIP) from USGS The National Map. No key,
// no account; the request carries only the map extent around the house.
const AERIAL_EXPORT =
  "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/export";
const AERIAL_WIDTHS = { close: 240, wide: 640 };   // metres of ground across
// The imagery is about 0.6 m per pixel at best. Asking for more pixels than
// that makes the service fall back to a much coarser level, so request at
// most ~0.5 m per pixel and let the browser scale the image up smoothly.
const AERIAL_MIN_MPP = 0.5;

function aerialUrl(lat, lon, groundWidth, maxW = 960) {
  const w = Math.min(maxW, Math.round(groundWidth / AERIAL_MIN_MPP));
  const h = Math.round(w * 560 / 960);
  const R = 6378137;
  const x = R * lon * Math.PI / 180;
  const y = R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
  const halfW = groundWidth / 2 / Math.cos(lat * Math.PI / 180);
  const halfH = halfW * h / w;
  const bbox = [x - halfW, y - halfH, x + halfW, y + halfH]
    .map(v => v.toFixed(1)).join(",");
  return `${AERIAL_EXPORT}?bbox=${bbox}&bboxSR=3857&imageSR=3857` +
    `&size=${w},${h}&format=jpg&f=image`;
}

function streetViewUrl(c) {
  return "https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=" +
    `${c.lat.toFixed(6)},${c.lon.toFixed(6)}`;
}

function satelliteUrl(c) {
  return "https://www.google.com/maps/@?api=1&map_action=map&basemap=satellite" +
    `&zoom=20&center=${c.lat.toFixed(6)},${c.lon.toFixed(6)}`;
}

// The suggester returns its best match, which can be a different unit or a
// neighbour: only trust its map point when the house number and zip agree.
function sameHouse(md, address) {
  const num = (address || "").trim().match(/^\d+[A-Za-z]?/);
  const zip = (address || "").match(/\b(\d{5})(?:-\d{4})?\s*$/);
  return !!(num && md.streetNumber &&
    String(md.streetNumber).toLowerCase() === num[0].toLowerCase() &&
    (!zip || !md.zipCode || String(md.zipCode) === zip[1]));
}

const AERIAL_NOTES = {
  census: "Centred on the address's estimated spot along the street, so the " +
          "house may sit a little off the ring.",
  zillow: "Centred on the house's map point.",
};

function setAerialZoom(zoom) {
  const c = state.coords;
  if (!c) return;
  state.aerialZoom = zoom;
  const frame = $("aerial-frame");
  const img = $("aerial-img");
  frame.classList.add("loading");
  frame.classList.remove("failed");
  img.onload = () => frame.classList.remove("loading");
  img.onerror = () => { frame.classList.remove("loading"); frame.classList.add("failed"); };
  img.src = aerialUrl(c.lat, c.lon, AERIAL_WIDTHS[zoom]);
  document.querySelectorAll("#aerial [data-zoom]").forEach(b =>
    b.setAttribute("aria-pressed", String(b.dataset.zoom === zoom)));
}

function showAerial(coords) {
  const box = $("aerial");
  if (!box) return;
  if (!coords) {
    // Keep a precise point already shown for this address.
    if (!state.coords || state.coords.address !== state.address) {
      state.coords = null;
      box.classList.add("hidden");
    }
    return;
  }
  const prev = state.coords;
  if (prev && prev.address === state.address && prev.source === "zillow" &&
      coords.source === "census") return;
  state.coords = { ...coords, address: state.address };
  box.classList.remove("hidden");
  $("aerial-note").textContent = AERIAL_NOTES[coords.source] || "";
  $("sv-link").href = streetViewUrl(coords);
  $("gm-link").href = satelliteUrl(coords);
  setAerialZoom(state.aerialZoom || "wide");
}

function aerialReportHtml() {
  const c = state.coords;
  if (!c || c.address !== state.address) return "";
  return `<h2>From above</h2><figure class="aerial-report">` +
    `<div class="aerial-frame"><img alt="Aerial view of the lot" src="${esc(aerialUrl(c.lat, c.lon, AERIAL_WIDTHS.wide))}">` +
    `<span class="aerial-ring" aria-hidden="true"></span></div>` +
    `<figcaption>${esc(AERIAL_NOTES[c.source] || "")} ` +
    `<a href="${esc(streetViewUrl(c))}" target="_blank" rel="noopener">Street View ↗</a> · ` +
    `<a href="${esc(satelliteUrl(c))}" target="_blank" rel="noopener">Google Maps satellite ↗</a> · ` +
    `Imagery: USDA NAIP via USGS The National Map (public domain).</figcaption></figure>`;
}

// Resolve the house's zpid via Zillow's public address suggester (CORS-open)
// so the listing URL is the canonical /homedetails/{zpid}_zpid/ page. The
// search-URL fallback breaks for off-market homes and for users whose saved
// Zillow filters hide the listing from search results.
async function resolveZpid(address) {
  state.zpid = null;
  try {
    const res = await fetch(
      "https://www.zillowstatic.com/autocomplete/v3/suggestions?q=" +
      encodeURIComponent(address) + "&resultTypes=allAddress&resultCount=1");
    const data = await res.json();
    const md = data && data.results && data.results[0] &&
      data.results[0].metaData;
    if (md && typeof md.lat === "number" && typeof md.lng === "number" &&
        address === state.address && sameHouse(md, address)) {
      showAerial({ lat: md.lat, lon: md.lng, source: "zillow" });
    }
    if (md && md.zpid) {
      state.zpid = md.zpid;
      setOpenLink("open-listing",
        `https://www.zillow.com/homedetails/${md.zpid}_zpid/`);
      $("ex-listing").textContent =
        `zillow.com/homedetails/${md.zpid}_zpid/`;
    }
  } catch { /* fall back to the search URL already set */ }
}

function listingUrl() {
  return state.zpid
    ? `https://www.zillow.com/homedetails/${state.zpid}_zpid/`
    : (state.address
        ? `https://www.zillow.com/homes/${slugify(state.address)}_rb/`
        : null);
}

function selectMatch(m, btn) {
  document.querySelectorAll(".match.selected")
    .forEach(el => el.classList.remove("selected"));
  if (btn) btn.classList.add("selected");
  state.address = m.address;
  showAerial(m.coords);
  state.soldWindow = "6mo";
  state.soldRetried = false;
  fetchCountyRecord(m.address, m.county);
  state.zpidReady = resolveZpid(m.address);
  $("addr-input").value = m.address;
  setOpenLink("open-listing",
    `https://www.zillow.com/homes/${slugify(m.address)}_rb/`);
  $("ex-listing").textContent =
    `zillow.com/homedetails/${slugify(m.address)}/…`;
  if (m.zip) applyZip(m.zip);
  setStatus($("addr-status"),
    "Address confirmed. Now use each Open ↗ button in step 2: copy that " +
    "page's text (Ctrl+A, Ctrl+C) and paste it into the matching box.");
  validatePastes();
}

async function findAddress() {
  const q = $("addr-input").value.trim();
  const status = $("addr-status");
  $("addr-matches").innerHTML = "";
  state.address = null;
  showAerial(null);
  if (q.length < 8) {
    setStatus(status, "Type a full street address, city, and state.", true);
    return;
  }
  setStatus(status, "Looking up address (U.S. Census geocoder)…");
  try {
    const matches = await censusLookup(q);
    if (!matches.length) {
      setStatus(status,
        "No exact match found. Check the spelling/number, or continue — " +
        "paste the listing in step 2 and analysis still works.", true);
      return;
    }
    setStatus(status, matches.length === 1
      ? "One match found:" : `${matches.length} matches — pick the right one:`);
    renderMatches(matches);
  } catch (e) {
    setStatus(status,
      "Address lookup unreachable right now. No problem — paste the listing " +
      "text in step 2 and analysis still works.", true);
  }
}

// ---------- step 2: paste validation & guidance ----------

// The #1 mistake: pasting the page's URL instead of the page's text.
function pastedUrl(text) {
  const t = text.trim();
  if (!t || t.length > 400 || t.split(/\s+/).length > 3) return null;
  const m = t.match(/(?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}\/\S*/i);
  if (!m) return null;
  return m[0].startsWith("http") ? m[0] : "https://" + m[0];
}

const URL_FIX = "click the page so it's focused, press Ctrl+A (the whole " +
  "page highlights — that's right), Ctrl+C, then come back and paste here.";

function urlPasteMessage(url, openId) {
  // Make the mistaken paste useful: aim the Open button at their URL.
  setOpenLink(openId, url);
  $(openId).classList.add("attn");
  return "✗ That's the page's link (URL), not its text — this page can't " +
    "download other websites (browsers forbid it). I pointed the Open ↗ " +
    "button at your link: click it, then on that page " + URL_FIX;
}

function setPasteState(id, cls, msg) {
  const el = $(id);
  el.className = "pastestate" + (cls ? " " + cls : "");
  el.textContent = msg || "";
}

function validateListing() {
  const text = $("paste-listing").value;
  if (!text.trim()) { setPasteState("state-listing", "", ""); return; }
  const url = pastedUrl(text);
  if (url) {
    const zipM = url.match(/(\d{5})(?:[/_-]|$)/);
    if (zipM && !state.zip) applyZip(zipM[1]);
    const slug = url.match(/(?:homedetails|homes)\/([A-Za-z0-9-]+)/);
    if (slug && !$("addr-input").value.trim()) {
      $("addr-input").value = slug[1].replace(/-/g, " ").replace(/_rb$/, "");
    }
    setPasteState("state-listing", "err", urlPasteMessage(url, "open-listing"));
    return;
  }
  const z = parseZillowText(text);
  const events = parsePriceHistoryBlock(text).length;
  if (!z.price && !events) {
    setPasteState("state-listing", "err",
      "✗ No price or price history found in that text. Make sure you're on " +
      "the house's own page (URL like zillow.com/homedetails/…), scroll it " +
      "to the bottom once so everything loads, then " + URL_FIX);
    return;
  }
  const bits = [];
  if (z.price) bits.push(fmtMoney(z.price));
  if (z.beds) bits.push(z.beds + " bd");
  if (z.sqft) bits.push(z.sqft + " sqft");
  bits.push(events + " price-history events");
  if (!events) {
    setPasteState("state-listing", "warn",
      `⚠ Found ${bits.join(" · ")} — but no “Price history” section. ` +
      "Zillow loads it as you scroll: scroll that page to the bottom, then " +
      "re-copy. (Analysis still runs; the timeline will be thin.)");
  } else {
    setPasteState("state-listing", "ok", `✓ Listing text detected: ${bits.join(" · ")}`);
  }
}

function validateMarket() {
  const text = $("paste-market").value;
  if (!text.trim()) { setPasteState("state-market", "", ""); return; }
  const url = pastedUrl(text);
  if (url) {
    const zipM = url.match(/zipcode\/(\d{5})/);
    if (zipM && !state.zip) applyZip(zipM[1]);
    setPasteState("state-market", "err", urlPasteMessage(url, "open-market"));
    return;
  }
  const m = parseMarketText(text);
  if (!Object.keys(m).length) {
    setPasteState("state-market", "err",
      "✗ No market stats in that text — expected the page at " +
      `redfin.com/zipcode/${state.zip || "YOURZIP"}/housing-market. ` +
      "Open it, then " + URL_FIX);
    return;
  }
  const bits = [];
  if (m.sale_to_list_pct) bits.push(`sale-to-list ${m.sale_to_list_pct}%`);
  if (m.median_dom) bits.push(`median ${m.median_dom} days on market`);
  if (m.label) bits.push(m.label);
  setPasteState("state-market", "ok", `✓ Market stats found: ${bits.join(" · ")}`);
}

function validateSold() {
  const text = $("paste-sold").value;
  if (!text.trim()) { setPasteState("state-sold", "", ""); return; }
  const url = pastedUrl(text);
  if (url) {
    const zipM = url.match(/zipcode\/(\d{5})/);
    if (zipM && !state.zip) applyZip(zipM[1]);
    setPasteState("state-sold", "err", urlPasteMessage(url, "open-sold"));
    return;
  }
  if (!state.zip) {
    setPasteState("state-sold", "warn",
      "⚠ Need the ZIP to match sold rows — pick the address in step 1 first.");
    return;
  }
  const rows = parseSoldComps(text, state.zip);
  if (!rows.length) {
    setPasteState("state-sold", "err",
      `✗ No sold rows with ZIP ${state.zip} found — expected the page at ` +
      `redfin.com/zipcode/${state.zip}/filter/include=sold-6mo,property-type=house. ` +
      "Scroll through the results once, then " + URL_FIX);
    return;
  }
  const withSqft = rows.filter(r => r.sqft).length;
  setPasteState("state-sold", "ok",
    `✓ ${rows.length} sold comps parsed (${withSqft} with sqft)`);
}

// ---------- clipboard auto-fill ----------

let lastOpened = null;   // which Open ↗ was clicked last: listing|market|sold
let lastClip = "";       // last clipboard text we already handled

// The bookmarklet and the extension prefix grabbed text with a marker line
// carrying the source URL, so we can route and enrich without guessing.
const GRAB_MARK = "[house-recon page grab] url: ";

function grabMarkUrl(text) {
  if (!text || !text.startsWith(GRAB_MARK)) return null;
  const nl = text.indexOf("\n");
  return text.slice(GRAB_MARK.length, nl === -1 ? undefined : nl).trim();
}

function kindFromUrl(url) {
  if (!url) return null;
  if (/housing-market/i.test(url)) return "market";
  if (/include=sold/i.test(url)) return "sold";
  if (/homedetails|zillow\.com\/homes\//i.test(url)) return "listing";
  return null;
}

// Absorb what a grab-marker URL tells us (zip, address slug) into state.
function absorbGrabUrl(url) {
  if (!url) return;
  const zipM = url.match(/zipcode\/(\d{5})/) ||
    url.match(/-(\d{5})(?:[/_]|$)/) || url.match(/\b(\d{5})\b(?!.*\d{5})/);
  if (zipM && !state.zip) applyZip(zipM[1]);
  const slug = url.match(/homedetails\/([A-Za-z0-9-]+)/);
  if (slug && !$("addr-input").value.trim()) {
    $("addr-input").value = slug[1].replace(/-/g, " ");
  }
}

// Recognize which page a copied text came from, so it lands in the right box.
function classifyPaste(text) {
  const marked = kindFromUrl(grabMarkUrl(text));
  if (marked) return marked;
  if (text.includes("Price history") || text.includes("What's special")
      || /zestimate/i.test(text)) return "listing";
  const soldMarks = (text.match(/\bSOLD\s+[A-Z]{3}\b/gi) || []).length;
  if (soldMarks >= 3 || /include=sold/i.test(text)) return "sold";
  if (Object.keys(parseMarketText(text)).length >= 2) return "market";
  if (parseZillowText(text).price && /\bbeds?\b/i.test(text)) return "listing";
  return null;
}

function revealManual() {
  const d = $("manual-mode");
  if (d && !d.open) d.open = true;
}

function fillBox(kind, txt, note, reveal) {
  $("paste-" + kind).value = txt;
  absorbGrabUrl(grabMarkUrl(txt));
  validatePastes();
  if (reveal) revealManual();
  if (note) setStatus($("analyze-status"), note);
}

async function tryAutoFill() {
  // Only read the clipboard once the user is mid-flow (clicked an Open ↗
  // link or confirmed an address) — never on a cold first visit.
  if (document.hidden || (!lastOpened && !state.address)) return;
  if (!(navigator.clipboard && navigator.clipboard.readText)) return;
  let txt;
  try { txt = await navigator.clipboard.readText(); } catch { return; }
  if (!txt || txt === lastClip || txt.trim().length < 300 || pastedUrl(txt)) return;
  const kind = classifyPaste(txt) || lastOpened;
  if (!kind) return;
  const box = $("paste-" + kind);
  lastClip = txt;
  if (box.value === txt) return;
  if (box.value.trim() &&
      !confirm(`Replace what's in the "${kind}" box with the page you just copied?`)) return;
  fillBox(kind, txt, `Auto-filled the ${kind} box from your clipboard ✓ — ` +
    (kind === "listing" ? "hit Analyze, or add the optional pages first."
                        : "copy the next page, or hit Analyze."), true);
}

async function clipButton(kind) {
  try {
    const txt = await navigator.clipboard.readText();
    if (!txt || !txt.trim()) throw new Error("empty");
    lastClip = txt;
    fillBox(kind, txt);
  } catch {
    setPasteState("state-" + kind, "warn",
      "⚠ Clipboard access was blocked — click the box and press Ctrl+V instead.");
  }
}

function refreshAttention() {
  // Pulse an enabled Open ↗ button while its paste box is still empty.
  for (const [openId, boxId] of [["open-listing", "paste-listing"],
                                 ["open-market", "paste-market"],
                                 ["open-sold", "paste-sold"]]) {
    const btn = $(openId);
    const enabled = !btn.hasAttribute("aria-disabled");
    btn.classList.toggle("attn", enabled && !$(boxId).value.trim());
  }
}

function validatePastes() {
  validateListing();
  validateMarket();
  validateSold();
  refreshAttention();
}

// ---------- step 3: analyze + render ----------

function currentAddress(listingText) {
  if (state.address) return state.address;
  const typed = $("addr-input").value.trim();
  if (typed) return typed;
  const first = (listingText.split("\n").find(l => l.trim()) || "").trim();
  return first.slice(0, 90) || "unknown address";
}

function currentZip(address) {
  if (state.zip) return state.zip;
  const m = address.match(/\b(\d{5})(?:-\d{4})?\s*$/);
  return m ? m[1] : null;
}

function analyze() {
  const listingText = $("paste-listing").value;
  const status = $("analyze-status");
  validatePastes();
  if (!listingText.trim()) {
    setStatus(status, "Paste the listing page's text first (box 1 above).", true);
    return;
  }
  if (pastedUrl(listingText)) {
    setStatus(status,
      "Box 1 contains a link, not the page's text. Click Open listing ↗, and " +
      "on the page that opens press Ctrl+A then Ctrl+C, then paste that here. " +
      "This page can't download the link for you — browsers forbid it.", true);
    return;
  }
  const z = parseZillowText(listingText);
  if (!z.price && !parsePriceHistoryBlock(listingText).length) {
    setStatus(status,
      "That text doesn't look like a listing page (no price or price history " +
      "found), so the report would be empty. See the note under box 1.", true);
    return;
  }
  const address = currentAddress(listingText);
  const result = analyzeAll({
    address,
    listingText,
    marketText: $("paste-market").value,
    soldText: $("paste-sold").value,
    zipCode: currentZip(address),
    countySections: state.countySections,
    countyName: state.countyMeta && state.countyMeta.name,
    countyState: state.countyMeta && state.countyMeta.state,
  });
  setStatus(status, "");
  renderReport(result);
  window.lastResult = result;
  $("panel-report").classList.remove("hidden");
  $("panel-report").scrollIntoView({ behavior: "smooth" });
  maybeWidenSoldWindow(result);
}

// Thin sold comps (rural zips, slow markets): offer — or, with the
// extension, just fetch — the 1-year sold window instead of 6 months.
function maybeWidenSoldWindow(result) {
  const n = result.comps ? result.comps.n : 0;
  if (n >= 5 || state.soldWindow !== "6mo" || !state.zip) return;
  state.soldWindow = "1yr";
  const wideUrl = soldUrl(state.zip, "1yr");
  setOpenLink("open-sold", wideUrl);
  $("ex-sold").textContent =
    `redfin.com/zipcode/${state.zip}/filter/include=sold-1yr,property-type=house`;
  if (ext.present && !ext.busy && !state.soldRetried &&
      $("paste-sold").value.trim()) {
    state.soldRetried = true;
    ext.busy = true;
    ext.ok = 0;
    ext.total = 1;
    ext.done = 0;
    setFetchBusy(true);
    renderExtProgress(`Only ${n} sold comp${n === 1 ? "" : "s"} in 6 months ` +
      "— fetching the 1-year window…");
    setPasteState("state-sold", "warn",
      `⏳ Only ${n} sold comp${n === 1 ? "" : "s"} in 6 months — fetching ` +
      "the 1-year window…");
    window.postMessage({ type: "hr-fetch",
      jobs: [{ kind: "sold", url: wideUrl }] }, window.location.origin);
  } else if (n > 0) {
    setPasteState("state-sold", "warn",
      `⚠ Only ${n} sold comp${n === 1 ? "" : "s"} in 6 months — the value ` +
      "estimate is weak. Open sold search ↗ now points at the 1-year window; " +
      "copy that page in and re-analyze.");
  }
}

function tableHtml(headers, rows) {
  return `<table><thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join("")}` +
    `</tr></thead><tbody>${rows.map(r =>
      `<tr>${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

function plural(n, word) { return `${n} ${word}${n === 1 ? "" : "s"}`; }

// The at-a-glance card: key numbers, the first red flags and the offer
// ladder as bars. Used at the top of every report and, on the demo house,
// as the landing page's preview (opts.sample).
function scorecardHtml(r, opts = {}) {
  const z = r.zillow, a = r.analysis, H = [];
  const comma = (r.address || "").indexOf(",");
  const street = comma > 0 ? r.address.slice(0, comma) : (r.address || "This house");
  if (opts.sample) {
    H.push(`<div class="sc-head"><span class="sc-addr">${esc(street)}</span>` +
      `<span class="sc-tag">Sample · fictional</span></div>`);
  }

  const cuts = a.price_cuts || {};
  const est = a.comp_value_estimate;
  const gap = a.value_gap_pct;
  const mot = a.motivation || { score: 0, reasons: [] };
  const score = Math.round(mot.score || 0);
  const tile = (label, value, sub, subCls) =>
    `<div class="tile"><span class="t-label">${label}</span>` +
    `<span class="t-value">${value}</span>` +
    `<span class="t-sub${subCls ? " " + subCls : ""}">${sub}</span></div>`;
  H.push(`<div class="tiles">`);
  H.push(tile("Asking", z.price ? fmtMoney(z.price) : "n/a",
    cuts.cuts && cuts.cuts.length
      ? `${cuts.pct_from_peak}% below peak ask` : "no price cuts found"));
  H.push(tile("Sold-comps value", est ? fmtMoney(est.value) : "n/a",
    gap === null || gap === undefined
      ? (est ? "no asking price to compare" : "add sold comps to value it")
      : `ask is ${Math.abs(gap)}% ${gap >= 0 ? "above" : "below"}`,
    gap > 0 ? "up" : gap < 0 ? "down" : ""));
  H.push(tile("Time on market", `${a.cumulative_market_days}<small> days</small>`,
    `${plural(a.relist_count, "relist")} · ${plural(a.failed_pendings, "failed pending")}`));
  H.push(`<div class="tile"><span class="t-label">Seller motivation</span>` +
    `<span class="t-value">${score}<small>/100</small></span>` +
    `<div class="meter" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, score))}%"></i></div></div>`);
  H.push(`</div>`);

  const flags = a.red_flags || [];
  const show = opts.sample ? 3 : 4;
  H.push(`<div class="sc-block"><p class="sc-title">Red flags <span>${flags.length} found</span></p><ul class="sc-flags">`);
  if (!flags.length) H.push(`<li class="none">None detected automatically.</li>`);
  for (const f of flags.slice(0, show)) H.push(`<li>${esc(f)}</li>`);
  if (flags.length > show) {
    H.push(`<li class="more">+ ${flags.length - show} more ${opts.sample ? "in the full report" : "below"}</li>`);
  }
  H.push(`</ul></div>`);

  const ladder = a.offer_ladder || [];
  H.push(`<div class="sc-block"><p class="sc-title">Offer ladder <span>` +
    (ladder.length ? `${esc((a.ladder_anchoring || {}).mode || "heuristic")} anchoring · est. acceptance odds` : "") +
    `</span></p>`);
  if (ladder.length) {
    let best = 0;
    ladder.forEach((rung, i) => {
      if (rung.expected_savings > ladder[best].expected_savings) best = i;
    });
    H.push(`<div class="ladder">`);
    ladder.forEach((rung, i) => {
      const odds = rung.acceptance_probability_pct;
      H.push(`<div class="rung${i === best ? " best" : ""}">` +
        `<span class="r-offer">${fmtMoney(rung.offer)}</span>` +
        `<span class="r-pct">${rung.pct_of_list}%</span>` +
        `<span class="r-bar" aria-hidden="true"><i style="width:${odds}%"></i></span>` +
        `<span class="r-odds">~${odds}%</span></div>`);
    });
    H.push(`</div><p class="ladder-note">Shaded: the best expected savings ` +
      `(${fmtMoney(ladder[best].expected_savings)}, odds × discount). Estimates, not predictions.</p>`);
  } else {
    H.push(`<p class="ladder-note">Unavailable: no asking price was found.</p>`);
  }
  H.push(`</div>`);
  return H.join("");
}

function renderHeroPreview() {
  const box = $("hero-preview");
  if (!box || typeof DEMO_ZILLOW_TEXT === "undefined") return;
  try {
    const r = analyzeAll({ address: DEMO_ADDRESS, listingText: DEMO_ZILLOW_TEXT,
      marketText: DEMO_MARKET_TEXT, soldText: DEMO_SOLD_TEXT, zipCode: DEMO_ZIP });
    box.innerHTML = scorecardHtml(r, { sample: true });
  } catch (err) {
    box.innerHTML = `<p class="preview-empty">Sample unavailable: ${esc(err.message)}</p>`;
  }
}

function renderReport(r) {
  const z = r.zillow, a = r.analysis, H = [];
  H.push(`<h1>${esc(r.address)}</h1>`);
  H.push(`<p class="genline">Generated ${r.generated} in your browser` +
    (r.county ? `, with the ${esc(r.county.county || "county")} record` : "") +
    `. The <a href="https://github.com/Reggie-Reuss/house-recon#the-command-line-version">command-line version</a> ` +
    `adds listing photos, map captures and an optional AI review.</p>`);
  H.push(`<div class="scorecard">${scorecardHtml(r)}</div>`);

  const snap = [
    ["Asking price", fmtMoney(z.price)],
    ["Beds / Baths", esc(`${z.beds || "n/a"} / ${z.baths || "n/a"}`)],
    ["Square feet", esc(z.sqft || "n/a")],
    ["Year built", esc(z.year_built || "n/a")],
    ["Lot", z.lot_acres ? esc(z.lot_acres) + " acres" : "n/a"],
    ["$ / sqft", z.price_per_sqft ? "$" + esc(z.price_per_sqft) : "n/a"],
    ["MLS #", esc(z.mls || "n/a")],
    ["Date on market", esc(z.date_on_market || "n/a")],
    ["Tax assessed value", fmtMoney(z.tax_assessed)],
    ["Annual tax (listed)", fmtMoney(z.annual_tax)],
  ];
  const naCount = snap.filter(([, v]) => String(v).includes("n/a")).length;
  if (naCount >= 6) {
    H.push(`<div class="flag">⚠ ${naCount} of ${snap.length} listing fields ` +
      `could not be parsed from the pasted text — the copy probably caught ` +
      `only part of the page. Go back to the listing, scroll it to the ` +
      `bottom once (Zillow loads sections as you scroll), press ` +
      `Ctrl+A then Ctrl+C, and analyze again.</div>`);
  }
  H.push("<h2>Snapshot</h2>");
  H.push(tableHtml(["Field", "Value"], snap));
  H.push(aerialReportHtml());

  H.push("<h2>Timeline</h2>");
  H.push(tableHtml(["Date", "Event", "Price", "Source"],
    a.timeline.length
      ? a.timeline.map(ev => [esc(ev.date), esc(ev.event),
          ev.price ? fmtMoney(ev.price) : "", esc(ev.source || "")])
      : [["n/a", "no events captured", "", ""]]));
  const cuts = a.price_cuts || {};
  H.push("<ul>");
  H.push(`<li>Cumulative days on market: <b>${a.cumulative_market_days}</b></li>`);
  H.push(`<li>Re-lists after first listing: <b>${a.relist_count}</b></li>`);
  H.push(`<li>Price cuts: ${cuts.cuts && cuts.cuts.length
    ? esc(cuts.cuts.map(c => `${c.date}: ${fmtMoney(c.from)} → ${fmtMoney(c.to)}`).join("; ")) +
      ` (total <b>${fmtMoney(cuts.total_cut)}</b>, ${cuts.pct_from_peak}% off peak)`
    : "none detected"}</li>`);
  H.push(`<li>Failed pendings: <b>${a.failed_pendings}</b></li>`);
  H.push(`<li>Flip indicator: ${a.flip_flag ? "<b>" + esc(a.flip_flag) + "</b>" : "none"}</li>`);
  H.push("</ul>");

  H.push("<h2>Red flags</h2>");
  H.push(a.red_flags.length
    ? a.red_flags.map(f => `<div class="flag">${esc(f)}</div>`).join("")
    : `<div class="okflag">None detected automatically.</div>`);

  H.push("<h2>Offer strategy</h2>");
  if (r.market) {
    const bits = [];
    if (r.market.label) bits.push(esc(r.market.label));
    if (r.market.sale_to_list_pct) bits.push(`median sale-to-list ${r.market.sale_to_list_pct}%`);
    if (r.market.median_dom) bits.push(`median ${r.market.median_dom} days on market`);
    if (r.market.median_sale_price) bits.push(`median sale ${fmtMoney(r.market.median_sale_price)}`);
    H.push(`<p><b>Zip market temperature:</b> ${bits.join("; ")}</p>`);
  }
  const est = a.comp_value_estimate;
  if (est) {
    const gapTxt = a.value_gap_pct !== null
      ? `; ask is ${a.value_gap_pct >= 0 ? "+" : ""}${a.value_gap_pct}% vs this estimate` : "";
    H.push(`<p><b>Sold-comps value estimate:</b> ${fmtMoney(est.value)} ` +
      `($${est.ppsf}/sqft median of ${est.basis === "similar" ? est.n_similar : est.n_all} ` +
      `${est.basis === "similar" ? "similar-size " : ""}sold comps)${gapTxt}</p>`);
  }
  if (a.offer_ladder.length) {
    H.push(`<p><b>Seller-motivation score:</b> ${a.motivation.score}/100 ` +
      `<span class="caveat">(listing signals only — ${esc(a.motivation.partial)})</span></p>`);
    if (a.motivation.reasons.length) {
      H.push("<ul>" + a.motivation.reasons.map(x => `<li>${esc(x)}</li>`).join("") + "</ul>");
    }
    H.push(`<p><b>Ladder anchoring (${esc(a.ladder_anchoring.mode)}):</b></p>`);
    H.push("<ul>" + a.ladder_anchoring.notes.map(n => `<li>${esc(n)}</li>`).join("") + "</ul>");
    H.push(tableHtml(["Offer", "% of list", "Est. acceptance odds", "Expected savings"],
      a.offer_ladder.map(rung => [fmtMoney(rung.offer), rung.pct_of_list + "%",
        "~" + rung.acceptance_probability_pct + "%", fmtMoney(rung.expected_savings)])));
    H.push(`<p class="caveat">Calibrated estimates from public listing signals — ` +
      `not a fitted statistical model (<a href="https://github.com/Reggie-Reuss/house-recon/blob/main/VALIDATION.md">validation</a>). ` +
      `Refine with your agent.</p>`);
  } else {
    H.push(`<p class="caveat">(no list price captured — offer ladder unavailable)</p>`);
  }

  if (z.tax_history.length) {
    H.push("<h2>Tax history (listing)</h2>");
    H.push(tableHtml(["Year", "Taxes", "Change", "Assessment"],
      z.tax_history.map(t => [t.year, fmtMoney(t.taxes),
        t.change_pct !== null ? t.change_pct + "%" : "", fmtMoney(t.assessment)])));
  }
  if (r.comps && r.comps.rows.length) {
    H.push(`<h2>Sold comps <span class="caveat">(${r.comps.n} parsed)</span></h2>`);
    H.push(tableHtml(["Price", "Beds", "Sqft", "$/sqft", "Address"],
      r.comps.rows.slice(0, 15).map(c => [fmtMoney(c.price), c.beds ?? "",
        c.sqft ? c.sqft.toLocaleString("en-US") : "n/a",
        c.ppsf ? "$" + c.ppsf : "n/a", esc(c.address)])));
  }

  if (r.county) {
    const c = r.county;
    H.push(`<h2>County record: ${esc(c.county)}</h2>`);
    H.push(tableHtml(["Field", "Value"], [
      ["Owner", esc(c.owner || "n/a")],
      ["Parcel", esc(c.parcel_id || "n/a")],
      ["Land use", esc(c.land_use || "n/a")],
      ["Acres", esc(c.acres || "n/a")],
      ["Taxing district", esc(c.district || "n/a")],
      ["Current annual tax", fmtMoney(c.tax_total)],
      ["Effective rate", c.effective_rate != null
        ? esc(c.effective_rate + " mills") : "n/a"],
      ["Permits on file", String(c.permits_count)],
    ]));
    if (c.transfers.length) {
      H.push("<h3>Transfers</h3>");
      H.push(tableHtml(["Date", "Amount"], c.transfers.map(t =>
        [esc(t.date), t.amount ? fmtMoney(t.amount) : "(no consideration)"])));
    }
    if (c.values.length) {
      H.push("<h3>Value history (county)</h3>");
      H.push(tableHtml(["Year", "Appraised (100%)", "Assessed (35%)"],
        c.values.slice(0, 6).map(v =>
          [String(v.year), fmtMoney(v.appraised), fmtMoney(v.assessed)])));
    }
    if (a.tax_projection) {
      H.push(`<p><b>Ohio tax projection at asking price:</b> ` +
        `~${fmtMoney(a.tax_projection)}/yr after reappraisal to the sale price` +
        (c.tax_total ? ` (current: ${fmtMoney(c.tax_total)}/yr)` : "") +
        `</p>`);
    }
  }

  H.push("<h2>Data gaps</h2>");
  H.push(r.gaps.length
    ? "<ul>" + r.gaps.map(g => `<li>${esc(g)}</li>`).join("") + "</ul>"
    : "<ul><li>None.</li></ul>");
  H.push(`<p class="caveat">Automated analysis of the page text you supplied; ` +
    `data may be stale, incomplete, or mis-parsed. Verify everything ` +
    `independently before any purchase decision. Not professional advice.</p>`);

  $("report").innerHTML = H.join("\n");
}

function downloadMd() {
  if (!window.lastResult) return;
  const md = buildReportMd(window.lastResult);
  const blob = new Blob([md], { type: "text/markdown" });
  const aEl = document.createElement("a");
  aEl.href = URL.createObjectURL(blob);
  aEl.download = slugify(window.lastResult.address || "house") + "-report.md";
  aEl.click();
  URL.revokeObjectURL(aEl.href);
}

function loadDemo() {
  $("addr-input").value = DEMO_ADDRESS;
  state.address = DEMO_ADDRESS;
  showAerial(null);   // fictional address: no real place to show
  state.countySections = null;
  state.countyMeta = null;
  state.zpid = null;
  state.soldWindow = "6mo";
  state.soldRetried = true;   // demo data is synthetic — never re-fetch
  setStatus($("county-status"), "");
  applyZip(DEMO_ZIP);
  setOpenLink("open-listing",
    `https://www.zillow.com/homes/${slugify(DEMO_ADDRESS)}_rb/`);
  $("paste-listing").value = DEMO_ZILLOW_TEXT;
  $("paste-market").value = DEMO_MARKET_TEXT;
  $("paste-sold").value = DEMO_SOLD_TEXT;
  revealManual();
  validatePastes();
  setStatus($("analyze-status"),
    "Synthetic demo data loaded (fictional address — see examples/make_demo.py).");
  analyze();
}

// ---------- bookmarklet ----------

function installBookmarklet() {
  const a = $("bookmarklet");
  if (!a || typeof hrPageGrab !== "function") return;
  a.href = "javascript:(" + encodeURIComponent(hrPageGrab.toString()) + ")()";
  // Clicking it here would grab THIS page — it's meant for the bookmarks bar.
  a.addEventListener("click", e => {
    e.preventDefault();
    setStatus($("analyze-status"),
      "Drag the 🏠 Grab page link up to your bookmarks bar (Ctrl+Shift+B " +
      "shows the bar). Then on any listing page, click it once — come back " +
      "here and the box fills itself.");
  });
}

// ---------- companion extension (optional) ----------

const ext = { present: false, busy: false, ok: 0, total: 0, done: 0 };

const KIND_LABELS = { listing: "the listing page",
                      market: "the market page",
                      sold: "the sold-comps search" };

// Visible, animated progress while pages load out of sight in the
// extension's minimized window.
function renderExtProgress(msg) {
  const s = $("ext-status");
  s.classList.remove("err");
  s.innerHTML = `<span class="spinner" aria-hidden="true"></span> ` +
    `${esc(msg)}${ext.total > 1 ? ` <b>(${ext.done}/${ext.total} done)</b>` : ""}`;
}

function setFetchBusy(busy) {
  const b = $("ext-fetch");
  b.disabled = busy;
  b.textContent = busy ? "⏳ Fetching…" : "⚡ Fetch pages automatically";
}

function extUrls() {
  const urls = {};
  const lu = listingUrl();
  if (lu) urls.listing = lu;
  if (state.zip) {
    urls.market = marketUrl(state.zip);
    urls.sold = soldUrl(state.zip, state.soldWindow);
  }
  return urls;
}

async function startAutoFetch() {
  if (!ext.present || ext.busy) return;
  const status = $("ext-status");
  // If the canonical-listing-URL lookup is still in flight, wait for it —
  // otherwise a fast click fetches the filter-sensitive search URL.
  if (state.zpidReady) { try { await state.zpidReady; } catch {} }
  const urls = extUrls();
  if (!urls.listing) {
    setStatus(status,
      "Do step 1 first — type the address and click Find address. Then I " +
      "know which pages to fetch.", true);
    return;
  }
  const jobs = Object.entries(urls).map(([kind, url]) => ({ kind, url }));
  ext.busy = true;
  ext.ok = 0;
  ext.total = jobs.length;
  ext.done = 0;
  setFetchBusy(true);
  renderExtProgress("Loading pages quietly in your browser — " +
    "10–30 seconds…");
  for (const j of jobs) setPasteState("state-" + j.kind, "warn", "⏳ Fetching…");
  window.postMessage({ type: "hr-fetch", jobs }, window.location.origin);
}

function handleExtMessage(d) {
  if (d.type === "hr-ext-hello") {
    if (ext.present) return;
    ext.present = true;
    const install = $("ext-install"), ready = $("ext-ready");
    if (install) install.classList.add("hidden");
    if (ready) ready.classList.remove("hidden");
    setStatus($("ext-status"), "");   // clear any post-install refresh prompt
    return;
  }
  if (d.type === "hr-fetch-status") {
    if (d.kind) {
      setPasteState("state-" + d.kind, "warn", "⏳ " + d.msg);
      if (ext.busy) {
        renderExtProgress(`Fetching ${KIND_LABELS[d.kind] || d.kind}…`);
      }
    } else {
      setStatus($("ext-status"), d.msg);
    }
    return;
  }
  if (d.type === "hr-fetch-result") {
    ext.done += 1;
    if (ext.busy && ext.done < ext.total) {
      renderExtProgress(`Got ${KIND_LABELS[d.kind] || d.kind} ✓ — next page…`);
    }
    if (d.ok && d.text) {
      ext.ok += 1;
      lastClip = d.text;               // don't double-handle via auto-fill
      fillBox(d.kind, d.text);
    } else if (d.captcha) {
      setPasteState("state-" + d.kind, "err",
        "⚠ The site showed a human check — I've opened that tab for you. " +
        "Complete the check there (you're a real visitor, it passes), then " +
        "click Fetch pages again.");
    } else {
      revealManual();
      setPasteState("state-" + d.kind, "err",
        "✗ Couldn't fetch this page automatically (" + (d.error || "unknown") +
        "). Use Open ↗ and copy it by hand — analysis is unaffected.");
    }
    return;
  }
  if (d.type === "hr-fetch-done") {
    ext.busy = false;
    setFetchBusy(false);
    if (ext.ok > 0 && $("paste-listing").value.trim()) {
      setStatus($("ext-status"),
        `Fetched ${ext.ok} page${ext.ok > 1 ? "s" : ""} ✓ — analyzing…`);
      analyze();
    } else if (ext.ok > 0) {
      setStatus($("ext-status"),
        `Fetched ${ext.ok} page(s) — the listing still needs a manual copy.`);
    } else {
      setStatus($("ext-status"),
        "Automatic fetch didn't get through — the manual Open ↗ + copy flow " +
        "below always works.", true);
    }
  }
}

window.addEventListener("message", e => {
  if (e.source !== window || !e.data || typeof e.data !== "object") return;
  if (typeof e.data.type !== "string" || !e.data.type.startsWith("hr-")) return;
  handleExtMessage(e.data);
});

const validateDebounced = debounce(validatePastes, 350);
$("addr-find").addEventListener("click", findAddress);
$("addr-input").addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); findAddress(); }
});
$("analyze").addEventListener("click", analyze);
$("download-md").addEventListener("click", downloadMd);
$("load-demo").addEventListener("click", loadDemo);
if ($("hero-demo")) $("hero-demo").addEventListener("click", loadDemo);
document.querySelectorAll("#aerial [data-zoom]").forEach(b =>
  b.addEventListener("click", () => setAerialZoom(b.dataset.zoom)));
for (const kind of ["listing", "market", "sold"]) {
  $("paste-" + kind).addEventListener("input", validateDebounced);
  $("open-" + kind).addEventListener("click", () => { lastOpened = kind; });
}
document.querySelectorAll(".clip").forEach(btn =>
  btn.addEventListener("click", () => clipButton(btn.dataset.target)));
window.addEventListener("focus", tryAutoFill);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) tryAutoFill();
});
$("ext-fetch").addEventListener("click", startAutoFetch);

// Browsers don't inject content scripts into tabs that were open before an
// extension was installed. If the user clicks an install button and comes
// back to this tab without the extension announcing itself, tell them the
// one thing they need: refresh.
let installClicked = false;
for (const id of ["install-chrome", "install-edge"]) {
  const el = $(id);
  if (el) el.addEventListener("click", () => { installClicked = true; });
}
window.addEventListener("focus", () => {
  if (!installClicked || ext.present) return;
  const s = $("ext-status");
  s.innerHTML = "Installed the extension? " +
    '<button class="btn small" id="post-install-refresh" type="button">' +
    "Refresh this page</button> to activate it.";
  const b = document.getElementById("post-install-refresh");
  if (b) b.addEventListener("click", () => location.reload());
});

installBookmarklet();
renderHeroPreview();
// If the extension's content script loaded before us, ask it to re-announce.
window.postMessage({ type: "hr-ext-ping" }, window.location.origin);
