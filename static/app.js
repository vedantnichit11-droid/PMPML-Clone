// The page is served by the backend itself, so API calls use relative URLs.
// If you ever open index.html straight from disk (file://), fall back to localhost.
const API = location.protocol === "file:" ? "http://127.0.0.1:8000" : "";
const POLL_MS = 10000, DETAIL_MS = 10000;
const LABEL_ZOOM = 13, STOP_ZOOM = 16;      // when route numbers and stops appear on the map

const $ = id => document.getElementById(id);
const view = $("view"), panel = $("panel"), statusEl = $("status");
const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// Names come from third-party feeds, so escape them before putting them in HTML.
const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, params, options) {
  const q = params ? "?" + new URLSearchParams(params) : "";
  const r = await fetch(API + path + q, options);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof body.detail === "string" ? body.detail : "The server returned " + r.status);
  return body;
}

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } }
};

// ---------------- wording ----------------
const mins = s => Math.max(1, Math.round(s / 60));
const dur = s => { const m = mins(s); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const dist = m => m < 995 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`;
const ago = s => s < 90 ? `${Math.round(s)} s ago` : `${Math.round(s / 60)} min ago`;
const clock = s => new Date(Date.now() + s * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
// An old position is no basis for saying "Due": the bus may be held up or already gone.
const eta = (s, age = 0) => s >= 45 ? `${age > 300 ? "~" : ""}${mins(s)} min` : age > 120 ? "Soon?" : "Due";
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const CROWD = { seats: "Seats free", standing: "Standing room", packed: "Packed" };
const crowdTag = c => c ? ` · <span class="crowd-${c.level}">${CROWD[c.level]}</span>` : "";

// ---------------- map ----------------
const map = L.map("map", { preferCanvas: true, zoomControl: false, minZoom: 9 }).setView([18.5204, 73.8567], 13);
map.attributionControl.setPrefix(false);
L.control.zoom({ position: "topright" }).addTo(map);

// Vector map: drawn on the device, so it stays sharp at every zoom and on every screen.
// OpenFreeMap needs no key. If the browser can't do WebGL, fall back to picture tiles.
// Light unless the rider picks dark with the moon button.
let dark = store.get("dark", false);
function applyTheme() {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("theme").setAttribute("aria-pressed", dark);
}
applyTheme();
let base;
function drawBase() {
  base?.remove();
  try {
    if (!document.createElement("canvas").getContext("webgl2")) throw new Error("no WebGL");
    base = L.maplibreGL({ style: `https://tiles.openfreemap.org/styles/${dark ? "dark" : "bright"}`,
      attributionControl: false }).addTo(map);
    map.attributionControl.addAttribution('<a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>');
  } catch (e) {
    console.warn("Using picture tiles:", e.message);
    base = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
  }
}
drawBase();
$("theme").onclick = () => {
  dark = !dark;
  store.set("dark", dark);
  applyTheme();
  drawBase();
  for (const m of markers.values()) m.remove();      // map markers keep old colours, so redraw them
  markers.clear();
  drawBuses();
  drawStops();
  if (current.name !== "plan") show(current);
};

const overlay = L.layerGroup().addTo(map);     // the route or trip being looked at
const stopLayer = L.layerGroup().addTo(map);
const busLayer = L.layerGroup().addTo(map);
const markers = new Map();                     // bus id -> marker
let buses = [], focus = {};                    // what to pick out: {bus}, {routeId} or {trip: [bus ids]}

const ARROW = '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 11V1.5M2.2 5.2 6 1.4l3.8 3.8"/></svg>';
function busPill(b, on) {
  const turn = b.heading == null || b.status === "stale" ? "" : `<i style="transform:rotate(${b.heading}deg)">${ARROW}</i>`;
  return L.divIcon({ className: "", iconSize: [0, 0],
    html: `<div class="bus ${b.status}${on ? " on" : ""}${b.route ? "" : " unknown"}">${turn}${esc(b.route || "?")}</div>` });
}

// Every bus is on the map, but a number is only written where there is room for it:
// buses that would overlap a neighbour's label become dots until you zoom in.
function drawBuses() {
  const zoom = map.getZoom(), box = map.getBounds().pad(0.15), seen = new Set(), taken = new Map();
  const showOld = store.get("stale", true), picked = !!focus.routeId || !!focus.trip;
  const rank = { live: 0, delayed: 1, stale: 2 };
  const free = (p, w) => {                          // is this patch of screen still empty?
    const x0 = Math.floor((p.x - w) / 30), x1 = Math.floor((p.x + w) / 30), y0 = Math.floor((p.y - 13) / 30), y1 = Math.floor((p.y + 13) / 30);
    const near = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) near.push(x + "," + y);
    if (near.some(k => (taken.get(k) || []).some(([q, v]) => Math.abs(q.x - p.x) < w + v && Math.abs(q.y - p.y) < 25))) return false;
    for (const k of near) { if (!taken.has(k)) taken.set(k, []); taken.get(k).push([p, w]); }
    return true;
  };
  const list = buses.filter(b => {
    if (!box.contains([b.lat, b.lon])) return false;
    if (focus.trip) return focus.trip.includes(b.id);
    if (focus.routeId) return b.route_id === focus.routeId || b.maybe.includes(focus.routeId);
    return b.id === focus.bus || showOld || b.status !== "stale";
  }).sort((a, b) => (b.id === focus.bus) - (a.id === focus.bus) || !a.route - !b.route
    || rank[a.status] - rank[b.status] || (a.id < b.id ? -1 : 1));

  for (const b of list) {
    seen.add(b.id);
    const on = b.id === focus.bus;
    const fits = (picked || zoom >= LABEL_ZOOM || on) && free(map.project([b.lat, b.lon], zoom), 15 + 4 * (b.route || "?").length);
    const label = on || fits;
    const look = [label, b.status, b.route, on, label && b.heading != null && Math.round(b.heading / 10), label || zoom].join("|");
    let m = markers.get(b.id);
    if (m && m.look === look) { m.setLatLng([b.lat, b.lon]); continue; }
    if (m) m.remove();
    if (label) {
      m = L.marker([b.lat, b.lon], { title: b.route ? `Bus ${b.route}` : "Bus with no route number",
        zIndexOffset: on ? 1000 : 0, icon: busPill(b, on) });
    } else {
      const old = b.status === "stale";
      m = L.circleMarker([b.lat, b.lon], { radius: zoom < 12 ? 2.8 : zoom < 14 ? 4 : 5, weight: zoom < 12 ? 0.8 : 1.5,
        color: old ? css("--stale") : css("--halo"), fillColor: css("--" + b.status), fillOpacity: old ? 0.25 : 1 });
    }
    m.look = look;
    m.on("click", () => go("bus", { id: b.id }));
    m.addTo(busLayer);
    markers.set(b.id, m);
  }
  for (const [id, m] of markers) if (!seen.has(id)) { m.remove(); markers.delete(id); }
}

async function drawStops() {
  if (map.getZoom() < STOP_ZOOM) return stopLayer.clearLayers();
  const b = map.getBounds();
  try {
    const { stops } = await api("/stops", {
      min_lat: b.getSouth(), max_lat: b.getNorth(), min_lon: b.getWest(), max_lon: b.getEast() });
    stopLayer.clearLayers();
    if (map.getZoom() < STOP_ZOOM) return;
    for (const s of stops) {
      L.circleMarker([s.lat, s.lon], { radius: 7, weight: 3, color: css("--fg"), fillColor: css("--bg"), fillOpacity: 1 })
        .bindTooltip(esc(s.name)).on("click", () => go("stop", s)).addTo(stopLayer);
    }
  } catch (e) { console.error("stops:", e); }
}
map.on("moveend", () => { drawBuses(); drawStops(); });

const isPhone = () => matchMedia("(max-width: 720px)").matches;
function fit(points) {
  if (!points.length) return;
  map.fitBounds(L.latLngBounds(points), { maxZoom: 16, paddingTopLeft: [isPhone() ? 30 : panel.offsetWidth + 50, 40],
    paddingBottomRight: [30, isPhone() ? panel.offsetHeight + 20 : 30] });
}
function centre(lat, lon, zoom) {       // keep clear of the part of the map the panel covers
  const p = map.project([lat, lon], zoom);
  if (isPhone()) p.y += panel.offsetHeight / 2; else p.x -= panel.offsetWidth / 2;
  map.setView(map.unproject(p, zoom), zoom);
}
const stopDot = s => L.circleMarker([s.lat, s.lon], { radius: 4, weight: 2, color: css("--brand"),
  fillColor: css("--bg"), fillOpacity: 1 }).bindTooltip(esc(s.name));
const line = (pts, color) => L.layerGroup([        // a pale edge keeps the route readable on any map colour
  L.polyline(pts, { color: css("--halo"), weight: 9, opacity: 0.9, interactive: false }),
  L.polyline(pts, { color, weight: 5, interactive: false })]);
const routeLine = pts => line(pts, css("--brand"));

// ---------------- location ----------------
let me = null, meMarker;
function locate() {
  return new Promise((ok, fail) => {
    if (!navigator.geolocation) return fail(new Error("This browser can't share your location."));
    navigator.geolocation.getCurrentPosition(p => {
      me = { lat: p.coords.latitude, lon: p.coords.longitude, name: "My location" };
      meMarker?.remove();
      meMarker = L.circleMarker([me.lat, me.lon], { radius: 8, weight: 3, color: "#fff", fillColor: "#1a73e8", fillOpacity: 1 })
        .bindTooltip("You are here").addTo(map);
      ok(me);
    }, () => fail(new Error("Location is off or blocked. Allow it in your browser, or search for a stop.")),
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 });
  });
}
async function goToMe() {
  try {
    await locate();
    centre(me.lat, me.lon, 16);
    if (current.name === "home") render();
  } catch (e) { say(e.message, true); }
}
$("locate").onclick = goToMe;

function say(text, bad) { statusEl.textContent = text; statusEl.className = bad ? "err" : ""; sayUntil = Date.now() + 5000; }
let sayUntil = 0;

// ---------------- moving between screens ----------------
let current = { name: "home" }, trail = [], detailTimer, turn = 0;
const screens = {};

function go(name, data = {}, replace) {
  if (!replace) trail.push(current);
  show({ ...data, name, title: data.name });     // "title" keeps a stop's own name
}
function back() { show(trail.pop() || { name: "home" }); }

function show(next) {
  current = next;
  focus = {};
  overlay.clearLayers();
  for (const b of document.querySelectorAll(".tabs button")) {
    if ((b.dataset.tab === "plan") === (next.name === "plan")) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  panel.classList.remove("low");
  view.scrollTop = 0;
  view.innerHTML = '<p class="sub">Loading…</p>';
  render(true);
}

async function render(first) {
  clearTimeout(detailTimer);
  const mine = ++turn, scr = screens[current.name], alive = () => mine === turn;
  try { await scr.draw(current, first === true, alive); }
  catch (e) {
    console.error(e);
    if (alive() && first === true) put(BACK, note(e.message));
  }
  if (alive() && scr.live && !document.hidden) detailTimer = setTimeout(render, DETAIL_MS);
}

for (const b of document.querySelectorAll(".tabs button")) {
  b.onclick = () => { trail = []; show({ name: b.dataset.tab }); };
}
$("grip").onclick = () => {
  const c = panel.classList, was = c.contains("tall") ? "tall" : c.contains("low") ? "low" : "mid";
  c.remove("tall", "low");
  if (was === "mid") c.add("tall"); else if (was === "tall") c.add("low");
};

// ---------------- building blocks ----------------
const BACK = '<button type="button" class="back">‹ Back</button>';
const head = t => `<h2>${esc(t)}</h2>`;
const note = t => `<p class="note">${esc(t)}</p>`;

// Rows are buttons; each remembers what to do when pressed.
function rows(items, html, press, cls = "rows") {
  const list = document.createElement(cls === "line" ? "ol" : "ul");
  list.className = cls;
  for (const it of items) {
    const li = document.createElement("li"), b = document.createElement("button");
    b.type = "button"; b.className = "row"; b.innerHTML = html(it); b.onclick = () => press(it);
    li.append(b); list.append(li);
  }
  return list;
}
function fill(box, ...parts) {
  const f = document.createDocumentFragment();
  for (const p of parts) {
    if (typeof p === "string") { const t = document.createElement("template"); t.innerHTML = p; f.append(t.content); }
    else if (p) f.append(p);
  }
  box.replaceChildren(f);
}
function put(...parts) {        // swap the whole screen in one go, so refreshing never flickers
  const y = view.scrollTop;
  fill(view, ...parts);
  view.scrollTop = y;
  const b = view.querySelector(".back");
  if (b) b.onclick = back;
}
const stopRow = s => `<span class="grow"><span class="title">${esc(s.name)}</span><br><span class="sub">${
  s.distance_m != null ? dist(s.distance_m) + " away · " : ""}${esc(s.routes.slice(0, 7).join(", "))}${
  s.routes.length > 7 ? ` +${s.routes.length - 7} more` : ""}</span></span>`;
const routeRow = r => `<span class="badge">${esc(r.route)}</span><span class="grow">${esc(r.from)} <span class="sub">to</span> ${esc(r.to)}</span>`;

// ---------------- saved stops ----------------
const favs = () => store.get("favs", []);
const isFav = s => favs().some(x => x.stop_ids[0] === s.stop_ids[0]);
function toggleFav({ name, lat, lon, stop_ids, routes }) {
  const others = favs().filter(x => x.stop_ids[0] !== stop_ids[0]);
  store.set("favs", others.length < favs().length ? others : [{ name, lat, lon, stop_ids, routes }, ...others].slice(0, 20));
}

// ---------------- screen: home ----------------
screens.home = {
  async draw(s, first, alive) {
    put(`<label class="field">Find a bus or stop
           <input id="q" type="search" placeholder="e.g. 42 or Swargate" autocomplete="off" value="${esc(s.q || "")}"></label>
         <div id="found"></div><div id="idle"></div>
         <label class="check"><input id="stale" type="checkbox" ${store.get("stale", true) ? "checked" : ""}>
           Show buses not heard from for 5 to 15 min</label>
         <div class="key"><span><i class="k live"></i>Live</span><span><i class="k delayed"></i>2 to 5 min old</span><span><i class="k stale"></i>5 to 15 min old</span></div>`);
    $("stale").onchange = e => { store.set("stale", e.target.checked); drawBuses(); };
    drawBuses();

    const find = async () => {
      const q = (s.q || "").trim(), box = $("found");
      $("idle").hidden = !!q;
      if (!q) return box.replaceChildren();
      try {
        const r = await api("/search", { q });
        if (!alive() || q !== (s.q || "").trim()) return;
        if (!r.routes.length && !r.stops.length) {
          return fill(box, note(`Nothing matches “${q}”. Try a route number or part of a stop name.`));
        }
        fill(box, rows(r.routes, routeRow, x => go("route", { id: x.route_id })),
          rows(r.stops, stopRow, x => go("stop", x)));
      } catch (e) { say(e.message, true); }
    };
    let wait;
    $("q").oninput = e => { s.q = e.target.value; clearTimeout(wait); wait = setTimeout(find, 200); };
    find();

    const saved = favs(), parts = [];
    if (saved.length) parts.push(head("Saved stops"), rows(saved, stopRow, x => go("stop", x)));
    parts.push(head("Stops near you"));
    if (me) {
      const { stops } = await api("/nearby", { lat: me.lat, lon: me.lon });
      if (!alive()) return;
      parts.push(stops.length ? rows(stops, stopRow, x => go("stop", x)) : note("No bus stops within 700 m."));
    } else parts.push('<button type="button" class="btn" id="near">Use my location</button>');
    fill($("idle"), ...parts);
    if ($("near")) $("near").onclick = goToMe;
  }
};

// ---------------- screen: one stop ----------------
screens.stop = {
  live: true,
  async draw(s, first, alive) {
    const stop = { ...s, name: s.title };
    if (first) {
      L.circleMarker([s.lat, s.lon], { radius: 11, weight: 4, color: css("--brand"), fillColor: css("--bg"), fillOpacity: 1 }).addTo(overlay);
      centre(s.lat, s.lon, 15);
      drawBuses();
    }
    const a = await api("/arrivals", { stops: s.stop_ids.join(",") });
    if (!alive()) return;
    const moving = a.live.filter(b => !b.waiting), parked = a.live.filter(b => b.waiting);
    const row = b => `<span class="badge">${esc(b.route)}</span>
      <span class="grow"><span class="title">${esc(b.toward)}</span><br><span class="sub">${
        b.distance_m < 40 ? "At the stop" : (b.stops_away <= 1 ? "Next stop" : b.stops_away + " stops away") + ", " + dist(b.distance_m)}${b.ac ? " · AC" : ""}${crowdTag(b.crowd)}${
        b.age_s > 120 ? ` · <span class="late">seen ${ago(b.age_s)}</span>` : ""}</span></span>
      <span class="eta">${eta(b.eta_s, b.age_s)}<small>${clock(b.eta_s)}</small></span>`;
    const parts = [BACK, `<div class="head"><h1>${esc(stop.name)}</h1>
      <button type="button" class="star" aria-label="${isFav(s) ? "Remove from saved stops" : "Save this stop"}">${isFav(s) ? "★" : "☆"}</button></div>
      <div class="btns"><button type="button" class="btn" id="tripfrom">Trip from here</button><button type="button" class="btn" id="tripto">Trip to here</button></div>`];
    parts.push(moving.length ? rows(moving, row, b => go("bus", { id: b.bus_id })) : note("No moving bus is heading here right now."));
    if (parked.length) parts.push(head("Not moving right now"),
      '<p class="sub">On a break, held up or not left yet, so the arrival time isn\'t known.</p>',
      rows(parked, b => `<span class="badge">${esc(b.route)}</span><span class="grow"><span class="title">${esc(b.toward)}</span><br><span class="sub">${b.waiting === "start" ? "At its first stop" : "Stopped"}, ${dist(b.distance_m)} away${crowdTag(b.crowd)}</span></span>
        <span class="eta"><small>${mins(b.eta_s)} min after<br>it moves</small></span>`, b => go("bus", { id: b.bus_id })));
    if (a.timetable.length) parts.push(head("Timetable only"),
      '<p class="sub">Not seen live. These may be late or not running.</p>',
      rows(a.timetable, b => `<span class="badge off">${esc(b.route)}</span><span class="grow">${esc(b.toward)}</span>
        <span class="eta"><small>about ${clock(b.eta_s)}</small></span>`, b => go("route", { id: b.route_id })));
    if (a.no_info.length) parts.push(head("No bus in sight"),
      `<p class="sub">${esc([...new Set(a.no_info.map(x => x.route))].join(", "))}</p>`);
    put(...parts);
    view.querySelector(".star").onclick = () => { toggleFav(stop); render(); };
    $("tripfrom").onclick = () => { trip.from = stop; go("plan"); };
    $("tripto").onclick = () => { trip.to = stop; go("plan"); };
  }
};

// ---------------- screen: one bus ----------------
const routeCache = new Map();
async function routeOf(id) {
  if (!routeCache.has(id)) routeCache.set(id, await api("/routes/" + encodeURIComponent(id)));
  return routeCache.get(id);
}
function busNote(b) {
  if (b.route_source === "remembered") return "The feed stopped sending this bus's route number, so this is the last one it had.";
  if (b.route_source === "direction_corrected") return "This bus is driving the opposite way to what its tracker says, so we switched its direction.";
  if (!b.route) return "The feed doesn't say which route this bus is on." + (b.maybe_routes?.length ? ` It has been driving along the ${b.maybe_routes.length > 8 ? b.maybe_routes.slice(0, 8).join(", ") + " and other routes" : b.maybe_routes.join(", ")}.` : "");
  if (!b.route_id) return "We don't have a stop list for this route, so we can't predict its arrivals.";
  if (b.off_route_m > 150) return `This bus is ${dist(b.off_route_m)} away from its usual route, so arrival times are hidden.`;
  if (b.waiting) return `${b.waiting === "start" ? "Waiting at its first stop" : "This bus has been standing still for a few minutes"}. The times below assume it moves now.`;
  return "";
}
screens.bus = {
  live: true,
  async draw(s, first, alive) {
    focus = { bus: s.id };
    const b = await api("/buses/" + encodeURIComponent(s.id));
    const r = b.route_id ? await routeOf(b.route_id) : null;
    if (!alive()) return;
    if (first || s.drawn !== b.route_id) {
      overlay.clearLayers();
      s.drawn = b.route_id;
      if (r) { routeLine(r.shape).addTo(overlay); r.stops.forEach(x => stopDot(x).addTo(overlay)); }
      centre(b.lat, b.lon, Math.max(map.getZoom(), 15));
    }
    drawBuses();
    const said = store.get("said:" + b.id, {}), mine = Date.now() - said.t < 9e5 ? said.level : null;
    const why = busNote(b);
    put(BACK, `<h1><span class="badge">${esc(b.route || "?")}</span> ${esc(r ? "To " + r.to : b.route_desc || "Route unknown")}</h1>
      <span class="sub">Bus ${esc(b.id)}${b.ac ? " · AC" : ""} · <span class="${b.status === "live" ? "" : "late"}">seen ${ago(b.age_s)}</span></span>`,
      why && note(why),
      head("How full is this bus?"),
      `<p class="sub">${b.crowd ? `Riders say <b class="crowd-${b.crowd.level}">${CROWD[b.crowd.level]}</b> (${plural(b.crowd.reports, "report", "reports")}, latest ${ago(b.crowd.age_s)})` : "No rider reports in the last 15 minutes. On board? Tell others:"}</p>
       <div class="btns" id="crowd">${Object.entries(CROWD).map(([k, v]) =>
         `<button type="button" class="btn" data-level="${k}" aria-pressed="${mine === k}">${v}</button>`).join("")}</div>`,
      b.upcoming.length ? head("Next stops") : "",
      b.upcoming.length ? rows(b.upcoming, x => `<span class="grow">${esc(x.name)}</span><span class="eta">${eta(x.eta_s, b.age_s)}<small>${clock(x.eta_s)}</small></span>`,
        x => go("stop", { ...x, stop_ids: [x.stop_id], routes: [b.route] }), "line") : "",
      r ? '<div class="btns"><button type="button" class="btn" id="whole">See the whole route</button></div>' : "");
    if (r) $("whole").onclick = () => go("route", { id: b.route_id });
    $("crowd").onclick = async e => {
      const level = e.target.dataset?.level;
      if (!level) return;
      let client = store.get("client");
      if (!client) {
        client = [...crypto.getRandomValues(new Uint8Array(12))].map(x => x.toString(16).padStart(2, "0")).join("");
        store.set("client", client);
      }
      try {
        await api(`/buses/${encodeURIComponent(b.id)}/crowd`, null, { method: "POST",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ level, client }) });
        store.set("said:" + b.id, { level, t: Date.now() });
        say("Thanks! Other riders can see your report.");
        if (alive()) render();
      } catch (err) { say(err.message, true); }
    };
  }
};

// ---------------- screen: one route ----------------
screens.route = {
  live: true,
  async draw(s, first, alive) {
    focus = { routeId: s.id };
    const r = await api("/routes/" + encodeURIComponent(s.id));
    if (!alive()) return;
    if (first) {
      routeLine(r.shape).addTo(overlay);
      r.stops.forEach(x => stopDot(x).addTo(overlay));
      fit(r.shape);
    }
    drawBuses();
    const at = {};
    for (const b of r.buses) if (b.next_stop) at[b.next_stop.index] = (at[b.next_stop.index] || 0) + 1;
    const hm = t => new Date(2000, 0, 1, 0, 0, t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    put(BACK, `<h1><span class="badge">${esc(r.route)}</span> To ${esc(r.to)}</h1>
      <span class="sub">From ${esc(r.from)} · ${r.stops.length} stops · ${dist(r.length_m)}</span>
      <p><b>${plural(r.buses.length, "bus", "buses")}</b> on this route in this direction now</p>
      ${r.possible.length ? `<p class="note">${plural(r.possible.length, "more bus", "more buses")} with no route number ${r.possible.length === 1 ? "is" : "are"} driving along this road. ${r.possible.length === 1 ? "It" : "They"} could be a ${esc(r.route)} or another route. Look for <b>?</b> on the map.</p>` : ""}
      ${r.reverse_id ? '<button type="button" class="btn" id="rev">Other direction</button>' : ""}`,
      rows(r.stops.map((x, i) => ({ ...x, n: at[i + 1] })), x => `<span class="grow">${esc(x.name)}</span>${
        x.n ? `<span class="sub"><b>${plural(x.n, "bus", "buses")} arriving</b></span>` : ""}`,
        x => go("stop", { ...x, stop_ids: [x.stop_id], routes: [r.route] }), "line"),
      r.starts.length ? `<h2>Timetable from ${esc(r.from)}</h2><p class="sub">${r.starts.map(hm).join(", ")}</p>
        <p class="sub">The published data often leaves out afternoon and evening buses.</p>` : "");
    if (r.reverse_id) $("rev").onclick = () => go("route", { id: r.reverse_id }, true);
  }
};

// ---------------- screen: plan a trip ----------------
const trip = { from: null, to: null };
const WAIT = {
  live: w => w < 60 ? "bus arrives as you get there" : `wait about ${dur(w)} (live bus)`,
  timetable: w => `wait about ${dur(w)} (timetable only)`,
  estimate: w => `wait about ${dur(w)} (a guess from how often it runs)`,
  unknown: () => "no bus seen on this route right now"
};
screens.plan = {
  async draw(s, first, alive) {
    const field = (k, label, hint) => `<label class="field">${label}
      <input id="${k}" type="search" autocomplete="off" placeholder="${hint}" value="${esc(trip[k]?.name || "")}"></label><div id="${k}-list"></div>`;
    put(`<h1>Plan a trip</h1><p class="sub">Leaving now</p>`, field("from", "From", "Stop name"), field("to", "To", "Stop name"),
      `<div class="btns"><button type="button" class="btn" id="here">Start from my location</button><button type="button" class="btn" id="swap">Swap</button></div>
       <button type="button" class="btn main" id="search">Find buses</button><div id="out" aria-live="polite"></div>`);
    let options = [], open = 0;

    const list = () => {
      if (!options.length) { overlay.clearLayers(); return fill($("out"), note("No route found with one change or fewer. Try a bigger stop nearby.")); }
      const cards = options.map((o, n) => {
        const rides = o.steps.filter(x => x.type === "bus"), isOpen = n === open, el = document.createElement("div");
        el.className = "trip"; el.dataset.open = isOpen;
        el.innerHTML = `<button type="button" aria-expanded="${isOpen}"><span class="sum">
            <span class="chain">${rides.map(x => `<span class="badge">${esc(x.route)}</span>`).join("<span>›</span>")}</span>
            <b>${o.total_s ? "About " + dur(o.total_s) : "Time unknown"}</b></span>
          <span class="sub">${o.total_s ? `Arrive around ${clock(o.total_s)} · ` : ""}${o.changes ? "1 change" : "No changes"} · ${WAIT[rides[0].wait_kind](rides[0].wait_s)}</span></button>
          ${isOpen ? `<ol class="steps">${o.steps.filter(x => x.type === "bus" || x.distance_m > 20).map(x => x.type === "walk"
            ? `<li>Walk ${dist(x.distance_m)} (${dur(x.seconds)})${x.change ? " to change buses" : ""}</li>`
            : `<li>Take <b>${esc(x.route)}</b> towards ${esc(x.toward)} from <b>${esc(x.from.name)}</b>: ${WAIT[x.wait_kind](x.wait_s)}.<br>
               <span class="sub">Ride ${plural(x.stops, "stop", "stops")}, about ${dur(x.ride_s)}. Get off at <b>${esc(x.to.name)}</b>.</span></li>`).join("")}</ol>` : ""}`;
        el.querySelector("button").onclick = () => { open = isOpen ? -1 : n; list(); };
        return el;
      });
      fill($("out"), ...cards);
      drawTrip(options[open]);
    };

    const search = async () => {
      try {
        for (const k of ["from", "to"]) {
          if (trip[k]) continue;                       // typed a name without picking from the list
          const q = $(k).value.trim(), hit = q && (await api("/search", { q })).stops[0];
          if (!alive()) return;
          if (!hit) {
            fill($("out"), note(`Choose where you're ${k === "from" ? "starting from" : "going"}.`));
            return $(k).focus();
          }
          trip[k] = hit; $(k).value = hit.name; $(k + "-list").replaceChildren();
        }
        fill($("out"), '<p class="sub">Checking live buses…</p>');
        const r = await api("/plan", { from_lat: trip.from.lat, from_lon: trip.from.lon, to_lat: trip.to.lat, to_lon: trip.to.lon });
        if (!alive()) return;
        options = r.options; open = 0;
        list();
        $("out").scrollIntoView({ block: "start" });
      } catch (e) { if (alive()) fill($("out"), note(e.message)); }
    };

    for (const k of ["from", "to"]) {
      let wait;
      $(k).oninput = e => {
        trip[k] = null;
        clearTimeout(wait);
        wait = setTimeout(async () => {
          const q = e.target.value.trim(), box = $(k + "-list");
          if (!q) return box?.replaceChildren();
          try {
            const { stops } = await api("/search", { q });
            if (!alive() || trip[k] || e.target.value.trim() !== q) return;
            fill(box, stops.length ? rows(stops.slice(0, 6), stopRow, x => {
              trip[k] = x; $(k).value = x.name; box.replaceChildren();
              if (trip.from && trip.to) search();
            }, "rows suggest") : note("No stop with that name."));
          } catch (err) { say(err.message, true); }
        }, 200);
      };
    }
    $("here").onclick = async () => {
      try {
        trip.from = await locate();
        if (!alive()) return;
        $("from").value = trip.from.name; $("from-list").replaceChildren();
        if (trip.to) search();
      } catch (e) { say(e.message, true); }
    };
    $("swap").onclick = () => { [trip.from, trip.to] = [trip.to, trip.from]; render(true); };
    $("search").onclick = search;
    if (trip.from && trip.to) search();
  }
};
function drawTrip(o) {
  overlay.clearLayers();
  focus = { trip: o ? o.steps.map(x => x.bus_id).filter(Boolean) : [] };
  drawBuses();
  if (!o) return;
  const all = [[trip.from.lat, trip.from.lon], [trip.to.lat, trip.to.lon]], colours = [css("--brand"), "#8a4fd3"];
  o.steps.filter(x => x.type === "bus").forEach((x, i) => {
    line(x.path, colours[i]).addTo(overlay);
    stopDot(x.from).addTo(overlay);
    stopDot(x.to).addTo(overlay);
    all.push(...x.path);
  });
  fit(all);
}

// ---------------- live bus polling ----------------
let inFlight = false, timer = null;
async function refresh() {
  if (inFlight) return;
  inFlight = true;
  try {
    buses = (await api("/map")).map(([id, lat, lon, age, route, route_id, heading, maybe]) =>
      ({ id, lat, lon, route, route_id, heading, maybe, status: age <= 120 ? "live" : age <= 300 ? "delayed" : "stale" }));
    drawBuses();
    const live = buses.filter(b => b.status === "live").length;
    $("live").textContent = `${live.toLocaleString()} live`;
    if (Date.now() > sayUntil) {
      statusEl.className = "";
      statusEl.textContent = `${buses.length - live} more with a position over 2 min old`;
    }
  } catch (e) {
    console.error(e);
    say("Can't reach the server. Trying again…", true);
  } finally { inFlight = false; }
}
function start() { if (!timer) { refresh(); timer = setInterval(refresh, POLL_MS); } }
function stop() { clearInterval(timer); timer = null; clearTimeout(detailTimer); }
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return stop();
  start();
  if (screens[current.name].live) render();
});

show(current);
start();

// Lets people install the app, and opens it instantly next time.
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(e => console.warn("No offline support:", e));
