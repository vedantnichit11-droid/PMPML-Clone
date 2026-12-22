// The page is served by the backend itself, so API calls use relative URLs.
// If you ever open index.html straight from disk (file://), fall back to localhost.
const API = location.protocol === "file:" ? "http://127.0.0.1:8000" : "";
const POLL_MS = 10000, DETAIL_MS = 10000;
const LABEL_ZOOM = 12, STOP_ZOOM = 15;      // when route numbers and stops appear on the map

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
// Roads, routes, stops and bus dots are drawn by the graphics chip in one picture, so they move
// together and stay sharp while you pinch. OpenFreeMap needs no key.
let map = null;
try {
  map = new maplibregl.Map({ container: "map", center: [73.8567, 18.5204], zoom: 12, minZoom: 8, maxPitch: 0,
    dragRotate: false, pitchWithRotate: false, touchPitch: false, renderWorldCopies: false, refreshExpiredTiles: false,
    clickTolerance: 6, attributionControl: { compact: false } });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
} catch (e) {                                  // lists, arrivals and trips still work without a map
  console.warn("No map:", e.message);
  map = null;
  $("map").textContent = "This browser can't draw the map.";
}

// What is on the map, by source. Kept here so it can be put back after a change of theme.
const EMPTY = { type: "FeatureCollection", features: [] };
const data = { near: EMPTY, lines: EMPTY, dots: EMPTY, stops: EMPTY, pin: EMPTY, me: EMPTY, buses: EMPTY };
let styled = false;                            // the map can only take data once its style is in
function feed(name, features) {
  if (!features.length && !data[name].features.length) return;
  data[name] = { type: "FeatureCollection", features };
  if (styled) map.getSource(name).setData(data[name]);
}
const point = (s, properties = {}) => ({ type: "Feature", properties, geometry: { type: "Point", coordinates: [s.lon, s.lat] } });

function addLayers() {
  styled = true;
  for (const name in data) map.addSource(name, { type: "geojson", data: data[name] });
  const fg = css("--fg"), bg = css("--bg"), brand = css("--brand"), halo = css("--halo");
  const status = ["match", ["get", "status"], "live", css("--live"), "delayed", css("--delayed"), css("--stale")];
  const old = ["==", ["get", "status"], "stale"], parked = ["==", ["get", "status"], "parked"];
  const round = { "line-join": "round", "line-cap": "round" };
  const dot = (id, source, radius, width, stroke, fill) => map.addLayer({ id, source, type: "circle",
    paint: { "circle-radius": radius, "circle-stroke-width": width, "circle-stroke-color": stroke, "circle-color": fill } });
  // a pale edge keeps the route readable on any map colour
  map.addLayer({ id: "line-edge", source: "lines", type: "line", layout: round, paint: { "line-color": halo, "line-width": 9, "line-opacity": 0.9 } });
  map.addLayer({ id: "line", source: "lines", type: "line", layout: round,
    paint: { "line-color": ["match", ["get", "leg"], 1, "#8a4fd3", brand], "line-width": 5 } });
  dot("dots", "dots", 3, 2, brand, bg);
  dot("stops", "stops", 5.5, 3, fg, bg);
  dot("pin", "pin", 9, 4, brand, bg);
  dot("me", "me", 6.5, 3, "#ffffff", "#1a73e8");
  // Every bus is a dot. A label covers the dot wherever there is room for one.
  for (const [id, source, zooms] of [["bus-dots-far", "near", { maxzoom: LABEL_ZOOM }], ["bus-dots", "buses", { minzoom: LABEL_ZOOM }]]) map.addLayer({ id, source, ...zooms, type: "circle", layout: { "circle-sort-key": ["-", 0, ["get", "order"]] }, paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 2.4, 12, 3.3, 14, 4.3],
    "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 10, 0.8, 12, 1.5],
    "circle-stroke-color": ["case", old, css("--stale"), halo],
    "circle-color": status, "circle-opacity": ["case", old, 0.25, parked, 0.7, 1] } });
  map.addLayer(busLabels);
}

// Street-map layers that draw nothing around Pune until you zoom in this far (checked zooms 8 to 12).
const CLOSE_ONLY = /^(landcover-(grass-park|sand)|waterway-(other|stream)|waterway-river-inter|building|tunnel-(service|motorway-link|minor|link|secondary|path)|aeroway-area|road_(area_)?pier|highway-(area|minor|path)|railway-(transit|service)|bridge-(minor|path)|water_name_point|poi_transit|label_c(ity_capital|ountry))/;

// Light unless the rider picks dark with the moon button.
let dark = store.get("dark", false), styleTry = 0, styleFailed = false;
function applyTheme() {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("theme").setAttribute("aria-pressed", dark);
}
async function drawBase() {
  if (!map) return;
  const mine = ++styleTry;
  let style;
  try {
    const res = await fetch(`https://tiles.openfreemap.org/styles/${dark ? "dark" : "bright"}`);
    if (!res.ok) throw new Error("status " + res.status);
    style = await res.json();
    styleFailed = false;
  } catch (e) {                                // no street map, but the buses can still be shown
    console.warn("No street map:", e.message);
    style = { version: 8, sources: {}, layers: [{ id: "background", type: "background", paint: { "background-color": css("--soft") } }] };
    styleFailed = true;
  }
  if (mine !== styleTry) return;
  // Each layer costs time on every frame, so leave out those that never show at these zooms or in Pune.
  style.layers = style.layers.filter(l => !(l.maxzoom <= 8) && !/glacier|ice.?shelf|shield.us|cablecar|disputed/.test(l.id));
  if (!dark) for (const l of style.layers) if (CLOSE_ONLY.test(l.id)) l.minzoom = Math.max(l.minzoom || 0, LABEL_ZOOM);
  styled = false;
  map.setStyle(style, { diff: false });
}
applyTheme();
map?.on("style.load", addLayers);
map?.on("error", e => console.warn("map:", e.error?.message));
drawBase();
addEventListener("online", () => { if (styleFailed) drawBase(); });
$("theme").onclick = () => {
  dark = !dark;
  store.set("dark", dark);
  applyTheme();
  newLabels();
  drawBase();
};

let buses = [], focus = {};                    // what to pick out: {bus}, {routeId} or {trip: [bus ids]}

// ---- bus labels ----
// Drawn inside the map's own picture. (A second canvas on top looks the same, but made a mid-range
// phone miss 20 to 30% of its frames.) Each label is a small finished image on one shared sheet.
const sprites = new Map(), SPRITES_KEPT = 500;
let sheet = null;                              // the shared sheet, on the graphics chip
let ink = {}, ranked = [], placed = [], placedFor = null;
function newLabels() {                         // after a change of colours or font
  sprites.clear();
  if (sheet) sheet.full = true;
  ink = {};
  for (const k of ["live", "delayed", "stale", "bg", "fg", "halo", "on-brand"]) ink[k] = css("--" + k);
  map?.triggerRepaint();
}
function labelPicture({ text, route, likely, status, dir, on }) {
  const k = on ? 1.32 : 1, font = `800 ${13.5 * k}px Mukta, system-ui, sans-serif`;
  const img = document.createElement("canvas"), scale = Math.min(3, Math.max(2, devicePixelRatio || 1)), g = img.getContext("2d", { willReadFrequently: true });
  g.font = font;                               // (that setting keeps this off the graphics chip, where making many small pictures froze the map)
  const tw = g.measureText(text).width, arrow = dir == null ? 0 : 16 * k;
  const w = Math.max(30 * k, tw + arrow + 17 * k), h = 24 * k, m = on ? 9 : 5;    // m: room for the shadow
  img.width = Math.ceil((w + 2 * m) * scale); img.height = Math.ceil((h + 2 * m) * scale);
  g.scale(scale, scale);
  const old = status === "stale", unknown = !route, plain = old || unknown;
  const pill = inset => { g.beginPath(); g.roundRect(m + inset, m + inset, w - 2 * inset, h - 2 * inset, h / 2 - inset); };
  if (on) { pill(-4); g.globalAlpha = 0.35; g.fillStyle = ink[status] || ink.stale; g.fill(); g.globalAlpha = 1; }
  if (!old) { g.shadowColor = "rgba(0,0,0,.35)"; g.shadowBlur = 4 * scale; g.shadowOffsetY = scale; }
  pill(0); g.fillStyle = plain ? ink.bg : ink.halo; g.fill();
  g.shadowColor = "transparent";
  if (plain) {
    pill(1); g.lineWidth = 2; g.strokeStyle = likely && !old ? ink[status] : ink.stale; if (unknown) g.setLineDash([4, 3]); g.stroke(); g.setLineDash([]);
  } else { pill(2); g.fillStyle = ink[status]; g.fill(); }
  const pen = plain ? (old ? ink.stale : likely ? ink[status] : ink.fg) : ink["on-brand"];
  const x = m + (w - tw - arrow) / 2, y = m + h / 2;
  if (arrow) {
    g.save(); g.translate(x + 6 * k, y); g.rotate(dir * Math.PI / 180); g.scale(k, k);
    g.strokeStyle = pen; g.lineWidth = 2.2; g.lineCap = g.lineJoin = "round";
    g.beginPath(); g.moveTo(0, 5); g.lineTo(0, -4.5); g.moveTo(-3.8, -0.8); g.lineTo(0, -4.6); g.lineTo(3.8, -0.8); g.stroke();
    g.restore();
  }
  g.font = font; g.fillStyle = pen; g.textBaseline = "middle"; g.fillText(text, x + arrow, y + k);
  return { img, w: img.width / scale, h: img.height / scale };
}

function spriteOf(b) {
  let s = sprites.get(b.key);
  if (!s) {
    if (sprites.size >= SPRITES_KEPT) sprites.delete(sprites.keys().next().value);
    sprites.set(b.key, s = labelPicture(b));
  }
  return s;
}
// While nothing is moving, make the pictures for buses in and around the view, so that
// dragging and pinching only have to place them.
const whenFree = window.requestIdleCallback || (f => setTimeout(() => f({ timeRemaining: () => 4 }), 60));
let preparing = 0;
function prepareLabels() {
  if (!map) return;
  const mine = ++preparing;
  if (map.getZoom() < LABEL_ZOOM - 0.7) return;        // too far out for labels: nothing to prepare
  const v = look(), x = (v.left + v.w / 2) / v.size, y = (v.top + v.h / 2) / v.size;
  const reach = Math.max(v.w, v.h) * 1.2 / v.size;
  const list = ranked.filter(b => Math.abs(b.mx - x) < reach && Math.abs(b.my - y) < reach && !sprites.has(b.key))
    .sort((a, b) => Math.hypot(a.mx - x, a.my - y) - Math.hypot(b.mx - x, b.my - y)).slice(0, 150);
  const step = free => {
    if (mine !== preparing) return;
    while (list.length && !map.isMoving() && free.timeRemaining() > 2) spriteOf(list.shift());
    if (list.length) whenFree(step);
  };
  whenFree(step);
}
map?.on("moveend", prepareLabels);

// The map is always flat and north up, so positions on screen are simple sums.
const mercY = lat => 0.5 - Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) / (2 * Math.PI);
function look() {
  const c = map.getCenter(), el = map.getCanvas(), size = 512 * 2 ** map.getZoom(), w = el.clientWidth, h = el.clientHeight;
  return { zoom: map.getZoom(), size, w, h, left: (c.lng / 360 + 0.5) * size - w / 2, top: mercY(c.lat) * size - h / 2 };
}
// Choose which buses get a label: most useful first, and only where it covers no other label.
// Looks a little past the edges, so labels are ready when the map is dragged.
function placeLabels(v) {
  const pad = map.isZooming() ? 0.1 : 0.4, padX = v.w * pad, padY = v.h * pad, cells = new Map();
  placed = [];
  placedFor = { zoom: v.zoom, x: v.left / v.size, y: v.top / v.size, padX: padX / v.size, padY: padY / v.size };
  for (const b of ranked) {
    if (!b.always && (b.parked || v.zoom < LABEL_ZOOM)) continue;      // parked buses stay plain dots
    const x = b.mx * v.size, y = b.my * v.size;
    if (x < v.left - padX || x > v.left + v.w + padX || y < v.top - padY || y > v.top + v.h + padY) continue;
    const half = (b.on ? 1.32 : 1) * (15 + 4 * b.text.length), near = [];
    for (let i = Math.floor((x - half) / 40); i <= Math.floor((x + half) / 40); i++) {
      for (let j = Math.floor((y - 13) / 40); j <= Math.floor((y + 13) / 40); j++) near.push(i * 1e7 + j);
    }
    if (near.some(k => cells.get(k)?.some(o => Math.abs(o.x - x) < half + o.half && Math.abs(o.y - y) < 25))) continue;
    for (const k of near) { if (!cells.has(k)) cells.set(k, []); cells.get(k).push({ x, y, half }); }
    placed.push(b);
  }
}
const SHEET_W = 2048, SHEET_H = 2048;
const busLabels = {
  id: "bus-labels", type: "custom",
  onAdd(_, gl) {
    const shader = (type, src) => {
      const x = gl.createShader(type);
      gl.shaderSource(x, "#version 300 es\n" + src);
      gl.compileShader(x);
      return x;
    };
    const program = gl.createProgram();
    gl.attachShader(program, shader(gl.VERTEX_SHADER, `in vec4 a; uniform vec2 screen; out vec2 uv;
      void main() { uv = a.zw / vec2(${SHEET_W}.0, ${SHEET_H}.0); gl_Position = vec4(a.x / screen.x * 2.0 - 1.0, 1.0 - a.y / screen.y * 2.0, 0.0, 1.0); }`));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, `precision mediump float; in highp vec2 uv; uniform sampler2D sheet; out vec4 colour;
      void main() { colour = texture(sheet, uv); }`));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return console.error("labels:", gl.getProgramInfoLog(program));
    const texture = gl.createTexture(), buffer = gl.createBuffer(), shape = gl.createVertexArray(), a = gl.getAttribLocation(program, "a");
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, SHEET_W, SHEET_H);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.LINEAR);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE);
    gl.bindVertexArray(shape);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(a);
    gl.vertexAttribPointer(a, 4, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    sheet = { program, texture, buffer, shape, screen: gl.getUniformLocation(program, "screen"), spots: new Map(), x: 0, y: 0, row: 0, full: false };
  },
  onRemove(_, gl) {
    if (!sheet) return;
    gl.deleteProgram(sheet.program); gl.deleteTexture(sheet.texture); gl.deleteBuffer(sheet.buffer); gl.deleteVertexArray(sheet.shape);
    sheet = null;
  },
  render(gl) {
    if (!sheet) return;
    const v = look(), W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, dpr = W / v.w, p = placedFor;
    if (!p || Math.abs(p.zoom - v.zoom) > (map.isMoving() ? 0.12 : 0)
      || Math.abs(p.x - v.left / v.size) > p.padX || Math.abs(p.y - v.top / v.size) > p.padY) placeLabels(v);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sheet.texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    let corners = this.corners(gl, v, dpr);
    if (sheet.full) {                          // start a fresh sheet with only the labels in use now
      Object.assign(sheet, { x: 0, y: 0, row: 0, full: false });
      sheet.spots.clear();
      corners = this.corners(gl, v, dpr);
    }
    if (!corners.length) return;
    gl.useProgram(sheet.program);
    gl.uniform2f(sheet.screen, W, H);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.STENCIL_TEST); gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(sheet.shape);
    gl.bindBuffer(gl.ARRAY_BUFFER, sheet.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.STREAM_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, corners.length / 4);
    gl.bindVertexArray(null);
  },
  // Two triangles per label: x, y on screen, then x, y on the sheet. All in real pixels, so text stays crisp.
  corners(gl, v, dpr) {
    const out = [], stopAt = performance.now() + (map.isMoving() ? 1 : 4);     // new pictures are spread over a few frames
    let later = false;
    for (let i = placed.length - 1; i >= 0 && !sheet.full; i--) {       // the chosen bus is first, so it is painted last
      const b = placed[i], x = b.mx * v.size - v.left, y = b.my * v.size - v.top;
      if (x < -60 || y < -30 || x > v.w + 60 || y > v.h + 30) continue;
      const ready = sprites.has(b.key) && sheet.spots.has(b.key);
      if (!ready && !b.on && performance.now() > stopAt) { later = true; continue; }
      const s = spriteOf(b);
      const w = s.img.width, h = s.img.height;
      let at = sheet.spots.get(b.key);
      if (!at) {
        if (sheet.x + w > SHEET_W) { sheet.x = 0; sheet.y += sheet.row + 1; sheet.row = 0; }
        if (sheet.y + h > SHEET_H) { sheet.full = true; break; }
        at = { x: sheet.x, y: sheet.y };
        gl.texSubImage2D(gl.TEXTURE_2D, 0, at.x, at.y, gl.RGBA, gl.UNSIGNED_BYTE, s.img);
        sheet.x += w + 1; sheet.row = Math.max(sheet.row, h);
        sheet.spots.set(b.key, at);
      }
      const l = Math.round((x - s.w / 2) * dpr), t = Math.round((y - s.h / 2) * dpr), r = l + s.w * dpr, d = t + s.h * dpr;
      const u = at.x, n = at.y, u2 = u + w, n2 = n + h;
      out.push(l, t, u, n, r, t, u2, n, l, d, u, n2, l, d, u, n2, r, t, u2, n, r, d, u2, n2);
    }
    if (later) map.triggerRepaint();
    return out;
  }
};
newLabels();
document.fonts?.load("800 14px Mukta").then(newLabels).catch(() => {});    // labels drawn before the font arrived

function drawBuses() {
  const showOld = store.get("stale", true), rank = { live: 0, delayed: 1, stale: 2, parked: 6 }, picked = !!focus.routeId || !!focus.trip;
  ranked = buses.filter(b => {
    if (focus.trip) return focus.trip.includes(b.id);
    if (focus.routeId) return b.route_id === focus.routeId || b.maybe.includes(focus.routeId);
    return b.id === focus.bus || showOld || b.status !== "stale";
  }).map(b => {
    const on = b.id === focus.bus, dir = b.heading == null || b.status === "stale" ? null : Math.round(b.heading / 10) * 10 % 360;
    const text = b.route || (b.likely || b.guess ? (b.likely || b.guess) + "?" : b.parked ? "P" : "?");
    return { ...b, on, dir, always: on || picked, order: on ? -1 : (b.route ? 0 : 3) + rank[b.status],
      text, key: [text, b.status, dir, on, !!b.likely].join("|"), mx: b.lon / 360 + 0.5, my: mercY(b.lat) };
  }).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  placedFor = null;
  feed("buses", ranked.map(busDot));
  drawNear();
  map?.triggerRepaint();
  prepareLabels();
}
const busDot = b => point(b, { id: b.id, status: b.status, order: b.order });

// Zoomed out, show only the buses around the middle of the map. A route or trip shows all of its own.
const NEAR_MAX = 200;
let nearShown = 0;                             // how many, or 0 when everything is shown
function drawNear() {
  if (!map) return;
  if (map.getZoom() >= LABEL_ZOOM || focus.routeId || focus.trip) {
    nearShown = 0;
    feed("near", focus.routeId || focus.trip ? ranked.map(busDot) : []);
    return showCounts();
  }
  const el = map.getCanvas(), w = el.clientWidth, h = el.clientHeight;
  const free = isPhone() ? [w, h - covered()] : [w - panel.offsetWidth, h];       // the part the card doesn't cover
  const c = map.unproject([w - free[0] / 2, free[1] / 2]);
  const kx = 111.32 * Math.cos(c.lat * Math.PI / 180), ky = 110.57;
  const reach = 0.44 * Math.min(...free) * 360 / (512 * 2 ** map.getZoom()) * kx;      // most of the visible map, in km
  const found = ranked.filter(b => !b.parked).map(b => [Math.hypot((b.lon - c.lng) * kx, (b.lat - c.lat) * ky), b])
    .filter(([km]) => km <= reach).sort((a, b) => a[0] - b[0]);
  const shown = found.slice(0, NEAR_MAX);
  const chosen = ranked.find(b => b.on);
  nearShown = shown.length;
  feed("near", [...shown.map(x => x[1]), ...(chosen && !shown.some(x => x[1] === chosen) ? [chosen] : [])].map(busDot));
  showCounts();
}
map?.on("moveend", drawNear);

// ---- taps ----
const box = (p, d) => [[p.x - d, p.y - d], [p.x + d, p.y + d]];
function nearest(p, d, ...layers) {
  let best = null, score = Infinity;
  for (const f of map.queryRenderedFeatures(box(p, d), { layers: layers.filter(x => map.getLayer(x)) })) {
    const q = map.project(f.geometry.coordinates), far = Math.hypot(q.x - p.x, q.y - p.y);
    if (far < score) { best = f; score = far; }
  }
  return best;
}
// Labels win over dots, and dots get a finger-sized target.
function busAt(p) {
  const v = look();
  let best = null, score = Infinity;
  for (const b of placed) {
    const s = sprites.get(b.key), dx = Math.abs(b.mx * v.size - v.left - p.x), dy = Math.abs(b.my * v.size - v.top - p.y);
    if (s && dx <= s.w / 2 && dy <= s.h / 2 && dx + dy < score) { best = b.id; score = dx + dy; }
  }
  return best || nearest(p, 10, "bus-dots", "bus-dots-far")?.properties.id;
}
let stopsShown = [], tip = null, tipFor = "";
function showTip(f) {
  const text = f?.properties.name || "";
  if (text === tipFor) return;
  tip?.remove();
  tipFor = text;
  if (text) tip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 10, className: "tip" })
    .setLngLat(f.geometry.coordinates).setText(text).addTo(map);
}
map?.on("click", e => {
  const id = busAt(e.point);
  if (id) return go("bus", { id });
  const s = nearest(e.point, 6, "stops");
  if (s) return go("stop", stopsShown[s.properties.i]);
  showTip(nearest(e.point, 8, "dots", "me"));
});
if (map && matchMedia("(hover: hover)").matches) {
  let waiting = false;
  map.on("mousemove", e => {
    if (waiting || map.isMoving()) return;
    waiting = true;
    requestAnimationFrame(() => {
      waiting = false;
      const bus = busAt(e.point), s = !bus && nearest(e.point, 2, "stops", "dots", "me");
      map.getCanvas().style.cursor = bus || s?.layer.id === "stops" ? "pointer" : "";
      showTip(s || null);
    });
  });
}

let stopArea = null, stopTry = 0;              // the area whose stops are already loaded
async function drawStops() {
  if (!map) return;
  const mine = ++stopTry;
  if (map.getZoom() < STOP_ZOOM) { stopArea = null; return feed("stops", []); }
  const b = map.getBounds();
  if (stopArea?.contains(b.getSouthWest()) && stopArea.contains(b.getNorthEast())) return;
  const dy = (b.getNorth() - b.getSouth()) * 0.4, dx = (b.getEast() - b.getWest()) * 0.4;
  const area = new maplibregl.LngLatBounds([b.getWest() - dx, b.getSouth() - dy], [b.getEast() + dx, b.getNorth() + dy]);
  try {
    const { stops } = await api("/stops", {
      min_lat: area.getSouth(), max_lat: area.getNorth(), min_lon: area.getWest(), max_lon: area.getEast() });
    if (mine !== stopTry) return;
    stopArea = stops.length < 400 ? area : null;       // 400 is the most the server sends
    stopsShown = stops;
    feed("stops", stops.map((s, i) => point(s, { i, name: s.name })));
  } catch (e) { console.error("stops:", e); }
}
map?.on("moveend", drawStops);

const isPhone = () => matchMedia("(max-width: 720px)").matches;
const covered = () => sheetSize() === "low" ? LOW_PX : innerHeight * MID;    // map hidden by the card on phones
function fit(points) {                         // points are [lat, lon]
  if (!map || !points.length) return;
  const lat = points.map(p => p[0]), lon = points.map(p => p[1]);
  map.fitBounds([[Math.min(...lon), Math.min(...lat)], [Math.max(...lon), Math.max(...lat)]], { maxZoom: 15, duration: 500, linear: true,
    padding: { top: 40, right: 30, left: isPhone() ? 30 : panel.offsetWidth + 50, bottom: isPhone() ? covered() + 20 : 30 } });
}
function centre(lat, lon, zoom) {              // keep clear of the part of the map the panel covers
  map?.easeTo({ center: [lon, lat], zoom, duration: 450, offset: isPhone() ? [0, -covered() / 2] : [panel.offsetWidth / 2, 0] });
}
// The route or trip being looked at. Shapes are lists of [lat, lon].
function drawOverlay({ lines = [], stops = [], pin } = {}) {
  showTip(null);
  feed("lines", lines.map((pts, leg) => ({ type: "Feature", properties: { leg },
    geometry: { type: "LineString", coordinates: pts.map(([lat, lon]) => [lon, lat]) } })));
  feed("dots", stops.map(s => point(s, { name: s.name })));
  feed("pin", pin ? [point(pin)] : []);
}

// ---- live updates wait for the finger ----
// Redrawing in the middle of a swipe is what makes a phone stutter.
let touching = false, lastTouch = 0, lastScroll = 0;
for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
  addEventListener(type, e => { touching = e.touches.length > 0; lastTouch = performance.now(); }, { passive: true, capture: true });
}
view.addEventListener("scroll", () => { lastScroll = performance.now(); }, { passive: true });
async function calm() {
  const busy = () => {
    const now = performance.now();
    return (touching && now - lastTouch < 3000) || now - lastTouch < 350 || now - lastScroll < 200 || map?.isMoving();
  };
  while (busy()) await new Promise(ok => setTimeout(ok, 90));
}

// ---------------- location ----------------
let me = null;
function locate() {
  return new Promise((ok, fail) => {
    if (!navigator.geolocation) return fail(new Error("This browser can't share your location."));
    navigator.geolocation.getCurrentPosition(p => {
      me = { lat: p.coords.latitude, lon: p.coords.longitude, name: "My location" };
      feed("me", [point(me, { name: "You are here" })]);
      ok(me);
    }, () => fail(new Error("Location is off or blocked. Allow it in your browser, or search for a stop.")),
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 });
  });
}
async function goToMe() {
  try {
    await locate();
    centre(me.lat, me.lon, 15);
    if (current.name === "home") render();
  } catch (e) { say(e.message, true); }
}
$("locate").onclick = goToMe;

function say(text, bad) { statusEl.textContent = text; statusEl.className = bad ? "err" : ""; sayUntil = Date.now() + 5000; }
let sayUntil = 0, counts = null;
function showCounts() {
  if (!counts || Date.now() <= sayUntil) return;
  statusEl.className = "";
  statusEl.textContent = nearShown ? `Showing the ${nearShown} buses in this area. Move the map, or zoom in.`
    : `${buses.length - counts[0] - counts[1]} more over 2 min old · ${counts[1]} parked`;
}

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
  drawOverlay();
  for (const b of document.querySelectorAll(".tabs button")) {
    if ((b.dataset.tab === "plan") === (next.name === "plan")) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  if (sheetSize() === "low") setSheet("mid");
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
// ---------------- the sliding card (phones) ----------------
// Three sizes: "low" (mostly map), "mid" (half and half), "full" (no map).
// The card is always full height and is slid up and down, never resized: the graphics chip can
// slide a finished picture at full speed, but a new height means laying out the page every frame.
const SIZES = ["low", "mid", "full"], LOW_PX = 122, MID = 0.54;      // same numbers as in style.css
const sheetSize = () => SIZES.find(c => panel.classList.contains(c)) || "mid";
function setSheet(size, ms = 260) {
  panel.style.setProperty("--snap", ms + "ms");
  panel.classList.remove(...SIZES);
  panel.classList.add(size);
  panel.style.transform = statusEl.style.transform = statusEl.style.opacity = "";
  if (map && map.getZoom() < LABEL_ZOOM) setTimeout(drawNear, ms + 80);        // the middle of the visible map has moved
  $("grip").setAttribute("aria-label", size === "full" ? "Shrink this panel" : "Expand this panel");
}

{
  let drag = null, justDragged = 0;
  const paint = d => {                       // y: how far down the card has been slid
    panel.style.transform = `translate3d(0,${d.y}px,0)`;
    statusEl.style.transform = `translate3d(0,${-d.y}px,0)`;      // the status line stays at the bottom of the screen
    statusEl.style.opacity = Math.max(0, Math.min(1, (d.h - d.y - 170) / 60));
  };
  const begin = (y, fromList) => { drag = isPhone() ? { from: y, last: y, t: performance.now(), v: 0, on: false, fromList } : null; };
  const move = y => {                        // returns true once the card, not the list, is what's moving
    if (!drag) return false;
    const d = drag;
    if (!d.on) {
      const up = d.from - y;
      if (Math.abs(up) < 7) return false;
      if (d.fromList) {                      // inside the list: scroll it, unless the card should move first
        const cardFirst = up > 0 ? sheetSize() !== "full" : view.scrollTop <= 0;
        if (!cardFirst) { drag = null; return false; }
      }
      d.on = true;
      d.from = y;                            // start from here, so the card doesn't jump
      d.h = panel.offsetHeight;
      d.y = d.start = new DOMMatrix(getComputedStyle(panel).transform).m42;     // may be caught in mid-slide
      panel.classList.add("dragging");
    }
    const now = performance.now();
    if (now > d.t) d.v = 0.7 * (y - d.last) / (now - d.t) + 0.3 * d.v;           // pixels per ms, down is positive
    d.last = y; d.t = now;
    d.y = Math.max(0, Math.min(d.h - LOW_PX, d.start + y - d.from));
    d.raf ||= requestAnimationFrame(() => { d.raf = 0; paint(d); });
    return true;
  };
  const end = () => {
    const d = drag;
    drag = null;
    if (!d?.on) return;
    cancelAnimationFrame(d.raf);
    justDragged = performance.now();
    paint(d);
    getComputedStyle(panel).transform;       // settle here first, so the slide starts from the finger
    panel.classList.remove("dragging");
    const at = { low: d.h - LOW_PX, mid: d.h * (1 - MID), full: 0 }, flick = justDragged - d.t < 80 && Math.abs(d.v) > 0.45;
    let size = SIZES.reduce((a, b) => Math.abs(at[b] - d.y) < Math.abs(at[a] - d.y) ? b : a);
    if (flick) size = d.v < 0 ? SIZES.find(k => at[k] < d.y) || "full" : [...SIZES].reverse().find(k => at[k] > d.y) || "low";
    const left = Math.abs(at[size] - d.y);   // carry on at about the speed the finger had
    setSheet(size, Math.round(flick ? Math.max(170, Math.min(340, 3 * left / Math.abs(d.v))) : Math.max(170, Math.min(300, 150 + left * 0.5))));
  };
  const touch = (el, fromList) => {
    el.addEventListener("touchstart", e => { if (e.touches.length === 1) begin(e.touches[0].clientY, fromList); else end(); }, { passive: true });
    el.addEventListener("touchmove", e => { if (move(e.touches[0].clientY) && e.cancelable) e.preventDefault(); }, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", end);
  };
  touch($("handle"), false);
  touch(view, true);
  $("grip").onclick = () => {                // a tap, or the keyboard
    if (performance.now() - justDragged > 300) setSheet({ low: "mid", mid: "full", full: "low" }[sheetSize()]);
  };
}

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
         <div class="key"><span><i class="k live"></i>Live</span><span><i class="k delayed"></i>2 to 5 min old</span><span><i class="k stale"></i>5 to 15 min old</span><span><i class="k parked"></i>Parked</span><span><b class="k35">35?</b>Probably a 35</span><span><b class="k35 weak">35?</b>Our best guess</span></div>`);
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
      drawOverlay({ pin: s });
      centre(s.lat, s.lon, 14);
      drawBuses();
    }
    const a = await api("/arrivals", { stops: s.stop_ids.join(",") });
    if (!first) await calm();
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
  if (b.parked) return b.parked.place ? `Parked at ${b.parked.place} depot. It hasn't moved for ${dur(b.parked.minutes * 60)} and has no route.`
    : `It hasn't moved for ${dur(b.parked.minutes * 60)} and has no route, so it is probably parked.`;
  if (b.likely) return `The feed doesn't say which route this is. This bus has run the ${b.likely} before and is driving along that route now, so it is probably a ${b.likely}. Check the board on the bus.`;
  if (b.guess) {
    const rest = b.maybe_routes.filter(x => x !== b.guess).slice(0, 5);
    return `The feed doesn't say which route this is. ${b.guess} is our best guess, from the road it is on and what similar buses run. Guesses like this are right about 7 times in 10, so check the board on the bus.${rest.length ? ` It could also be the ${rest.join(", ")}.` : ""}`;
  }
  if (b.route_source === "remembered") return "The feed stopped sending this bus's route number, so this is the last one it had.";
  if (b.route_source === "direction_corrected") return "This bus is driving the opposite way to what its tracker says, so we switched its direction.";
  if (!b.route) return "The feed doesn't say which route this bus is on." + (b.maybe_routes?.length ? ` The best matches for the road it is on, likeliest first: ${b.maybe_routes.slice(0, 5).join(", ")}${b.maybe_routes.length > 5 ? " and others" : ""}.` : "");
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
    if (!first) await calm();
    if (!alive()) return;
    if (first || s.drawn !== b.route_id) {
      s.drawn = b.route_id;
      drawOverlay(r ? { lines: [r.shape], stops: r.stops } : {});
      centre(b.lat, b.lon, Math.max(map?.getZoom() || 0, 14));
    }
    drawBuses();
    const said = store.get("said:" + b.id, {}), mine = Date.now() - said.t < 9e5 ? said.level : null;
    const why = busNote(b);
    put(BACK, `<h1><span class="badge${b.route ? "" : " off"}">${esc(b.route || (b.likely || b.guess ? (b.likely || b.guess) + "?" : b.parked ? "P" : "?"))}</span> ${esc(r ? "To " + r.to : b.parked ? "Parked" : b.likely ? "Probably a " + b.likely : b.guess ? "Could be a " + b.guess : b.route_desc || "Route unknown")}</h1>
      <span class="sub">Bus ${esc(b.id)}${b.ac ? " · AC" : ""} · <span class="${b.status === "live" ? "" : "late"}">seen ${ago(b.age_s)}</span></span>`,
      why && note(why),
      b.parked ? "" : head("How full is this bus?"),
      b.parked ? "" : `<p class="sub">${b.crowd ? `Riders say <b class="crowd-${b.crowd.level}">${CROWD[b.crowd.level]}</b> (${plural(b.crowd.reports, "report", "reports")}, latest ${ago(b.crowd.age_s)})` : "No rider reports in the last 15 minutes. On board? Tell others:"}</p>
       <div class="btns" id="crowd">${Object.entries(CROWD).map(([k, v]) =>
         `<button type="button" class="btn" data-level="${k}" aria-pressed="${mine === k}">${v}</button>`).join("")}</div>`,
      b.upcoming.length ? head("Next stops") : "",
      b.upcoming.length ? rows(b.upcoming, x => `<span class="grow">${esc(x.name)}</span><span class="eta">${eta(x.eta_s, b.age_s)}<small>${clock(x.eta_s)}</small></span>`,
        x => go("stop", { ...x, stop_ids: [x.stop_id], routes: [b.route] }), "line") : "",
      r ? '<div class="btns"><button type="button" class="btn" id="whole">See the whole route</button></div>'
        : b.likely || b.guess ? `<div class="btns"><button type="button" class="btn" id="whole">See route ${esc(b.likely || b.guess)}</button></div>` : "");
    if ($("whole")) $("whole").onclick = () => go("route", { id: b.route_id || b.maybe[0] });
    if ($("crowd")) $("crowd").onclick = async e => {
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
    if (!first) await calm();
    if (!alive()) return;
    if (first) {
      drawOverlay({ lines: [r.shape], stops: r.stops });
      fit(r.shape);
    }
    drawBuses();
    const at = {}, likely = r.possible.filter(b => b.likely).length, others = r.possible.length - likely;
    for (const b of r.buses) if (b.next_stop) at[b.next_stop.index] = (at[b.next_stop.index] || 0) + 1;
    const hm = t => new Date(2000, 0, 1, 0, 0, t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    put(BACK, `<h1><span class="badge">${esc(r.route)}</span> To ${esc(r.to)}</h1>
      <span class="sub">From ${esc(r.from)} · ${r.stops.length} stops · ${dist(r.length_m)}</span>
      <p><b>${plural(r.buses.length, "bus", "buses")}</b> on this route in this direction now</p>
      ${likely ? `<p class="note">${plural(likely, "more bus is", "more buses are")} probably a ${esc(r.route)}. Look for <b>${esc(r.route)}?</b> on the map.</p>` : ""}
      ${others ? `<p class="note">${plural(others, "more bus", "more buses")} with no route number ${others === 1 ? "is" : "are"} driving along this road. ${others === 1 ? "It" : "They"} could be a ${esc(r.route)} or another route. Look for the dashed labels on the map.</p>` : ""}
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
      if (!options.length) { drawOverlay(); return fill($("out"), note("No route found with one change or fewer. Try a bigger stop nearby.")); }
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
  focus = { trip: o ? o.steps.map(x => x.bus_id).filter(Boolean) : [] };
  drawBuses();
  const rides = o ? o.steps.filter(x => x.type === "bus") : [];
  drawOverlay({ lines: rides.map(x => x.path), stops: rides.flatMap(x => [x.from, x.to]) });
  if (o) fit([[trip.from.lat, trip.from.lon], [trip.to.lat, trip.to.lon], ...rides.flatMap(x => x.path)]);
}

// ---------------- live bus polling ----------------
let inFlight = false, timer = null;
async function refresh() {
  if (inFlight) return;
  inFlight = true;
  try {
    const latest = await api("/map");
    await calm();
    buses = latest.map(([id, lat, lon, age, route, route_id, heading, maybe, extra = ""]) =>
      ({ id, lat, lon, route, route_id, heading, maybe, parked: extra === "P", likely: extra[0] === "~" ? extra.slice(1) : null, guess: extra[0] === "?" ? extra.slice(1) : null,
        status: extra === "P" ? "parked" : age <= 120 ? "live" : age <= 300 ? "delayed" : "stale" }));
    drawBuses();
    const live = buses.filter(b => b.status === "live").length;
    counts = [live, buses.filter(b => b.parked).length];
    $("live").textContent = `${live.toLocaleString()} live`;
    showCounts();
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
