"""The fixed part of the bus system: routes, stops, route lines, search.

In this GTFS feed every route_id is one direction with exactly one stop pattern,
so a route_id is all we need to know which stops a bus will serve.
"""
import difflib
import math
import re
from collections import defaultdict
from pathlib import Path

import numpy as np
import pandas as pd

ROUTE_RE = re.compile(r"^(.*?)(UP|DOWN)?$")
DIR_MAP = {"DOWN": 0, "UP": 1}


def hav(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = (math.sin((p2 - p1) / 2) ** 2
         + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2)
    return 2 * 6371000 * math.asin(math.sqrt(a))


def parse_route(raw):
    """'42DOWN' -> ('42', 0). Ring routes such as '82RING' have no direction."""
    raw = (raw or "").strip().upper()
    if not raw:
        return None, None
    m = ROUTE_RE.match(raw)
    return m.group(1).strip(), DIR_MAP.get(m.group(2))


def norm(text):
    return " ".join(re.findall(r"[a-z0-9]+", (text or "").lower()))


class RouteGeom:
    """Flat-earth geometry for one route direction (fine over a city-sized area)."""
    def __init__(self, stops, shape):
        self.stops = stops
        pts = np.array(shape, dtype=float).reshape(-1, 2)   # [lat, lon]
        if len(pts) < 2:                                    # no line in the feed: join the stops
            pts = np.array([[s["lat"], s["lon"]] for s in stops], dtype=float).reshape(-1, 2)
        self.ok = len(pts) >= 2
        self.stop_along = np.array([])
        self.length = 0.0
        if not self.ok:
            return
        self.lat0, self.lon0 = float(pts[:, 0].mean()), float(pts[:, 1].mean())
        self.kx = 111320.0 * math.cos(math.radians(self.lat0))
        self.ky = 110540.0
        self.x = (pts[:, 1] - self.lon0) * self.kx
        self.y = (pts[:, 0] - self.lat0) * self.ky
        self.dx, self.dy = np.diff(self.x), np.diff(self.y)
        self.len2 = self.dx ** 2 + self.dy ** 2
        self.seglen = np.sqrt(self.len2)
        self.cum = np.concatenate([[0.0], np.cumsum(self.seglen)[:-1]])
        self.length = float(self.seglen.sum())

        # place each stop along the line, in order (a stop never sits before the previous one)
        sa, prev_along, prev_stop = [], 0.0, None
        for stp in stops:
            if prev_stop is None:
                lo, hi = 0.0, 5000.0
            else:
                gap = hav(prev_stop["lat"], prev_stop["lon"], stp["lat"], stp["lon"])
                lo, hi = prev_along - 1.0, prev_along + max(3000.0, 3 * gap + 500.0)
            res = self.project(stp["lat"], stp["lon"], lo, hi) or self.project(stp["lat"], stp["lon"])
            a = max(res[0] if res else prev_along, prev_along)
            sa.append(a)
            prev_along, prev_stop = a, stp
        self.stop_along = np.array(sa)

    def project(self, lat, lon, lo=None, hi=None):
        """Nearest point on the line -> (metres along the line, metres off the line)."""
        px = (lon - self.lon0) * self.kx
        py = (lat - self.lat0) * self.ky
        with np.errstate(divide="ignore", invalid="ignore"):
            t = ((px - self.x[:-1]) * self.dx + (py - self.y[:-1]) * self.dy) / self.len2
        t = np.where(self.len2 > 0, np.clip(t, 0.0, 1.0), 0.0)
        d = np.hypot(px - (self.x[:-1] + t * self.dx), py - (self.y[:-1] + t * self.dy))
        along = self.cum + t * self.seglen
        if lo is not None:
            d = np.where((along >= lo) & (along <= hi), d, np.inf)
        i = int(np.argmin(d))
        if not np.isfinite(d[i]):
            return None
        return float(along[i]), float(d[i])


def apply_overrides(stops, path):
    """stop_overrides.csv: hand-made corrections to stop names or positions."""
    if not path.exists():
        return stops
    fixes = pd.read_csv(path, dtype=str, encoding="utf-8-sig").fillna("")
    fixes.columns = [c.strip().lower() for c in fixes.columns]
    if "stop_id" not in fixes.columns:
        raise ValueError("stop_overrides.csv needs a first line 'stop_id,new_name,lat,lon'; "
                         f"found columns: {list(fixes.columns)}")
    stops = stops.set_index("stop_id")
    for _, r in fixes.iterrows():
        sid = str(r["stop_id"]).strip()
        if sid not in stops.index:
            print(f"stop_overrides: unknown stop_id {sid}")
            continue
        if r.get("new_name", "").strip():
            stops.loc[sid, "stop_name"] = r["new_name"].strip()
        if r.get("lat", "").strip() and r.get("lon", "").strip():
            stops.loc[sid, ["stop_lat", "stop_lon"]] = [r["lat"].strip(), r["lon"].strip()]
    return stops.reset_index()


ACRONYMS = ("PMT PMC PCMC PMPML MIDC TCS MIT COEP BRT ITI HP BP NDA MSEB MSEDCL JSPM RTO CNG LIC GPO NCL HDFC SBI "
            "DSK DP KSB DY PDCC MES IAT DRDO AFMC IISER SNDT ESI ST JK II III IV").split()
ACRONYM_RE = re.compile(r"\b(" + "|".join(ACRONYMS) + r")\b", re.I)


def tidy(name):
    """'Tcs Maan  Metro /Phata' -> 'TCS Maan Metro / Phata'"""
    name = re.sub(r"\s*/\s*", " / ", name or "")
    return ACRONYM_RE.sub(lambda m: m.group().upper(), re.sub(r"\s+", " ", name).strip())


def to_seconds(hms):
    h, m, s = hms.split(":")
    return int(h) * 3600 + int(m) * 60 + int(s)


class Network:
    def __init__(self, routes, stops):
        """routes: {route_id: {route, direction_id, stops: [stop_id], shape, starts: [seconds]}}
        stops: {stop_id: {stop_id, name, lat, lon}}"""
        self.stops = stops
        self.routes = {}
        self.by_name = {}                       # ("42", 0) -> route_id
        self.at_stop = defaultdict(list)        # stop_id -> [(route_id, position in route)]
        for rid, r in routes.items():
            sl = [stops[x] for x in r["stops"]]
            geom = RouteGeom(sl, r["shape"])
            if not geom.ok or len(sl) < 2:
                continue
            self.routes[rid] = {"route_id": rid, "route": r["route"], "direction_id": r["direction_id"],
                                "stops": sl, "shape": r["shape"], "starts": sorted(r["starts"]),
                                "geom": geom, "from": sl[0]["name"], "to": sl[-1]["name"]}
            self.by_name[(r["route"], r["direction_id"])] = rid
            for i, s in enumerate(sl):
                self.at_stop[s["stop_id"]].append((rid, i))

        # nearest-stop lookups on a flat grid in metres
        self.sid = [s for s in stops if s in self.at_stop]
        self.kx = 111320.0 * math.cos(math.radians(float(np.mean([stops[s]["lat"] for s in self.sid]))))
        self.xy = np.array([self._xy(stops[s]["lat"], stops[s]["lon"]) for s in self.sid])
        self._near = {}
        self._build_places()

    def _xy(self, lat, lon):
        return lon * self.kx, lat * 110540.0

    @classmethod
    def load(cls, d: Path, overrides: Path):
        need = ["routes.txt", "trips.txt", "stops.txt", "stop_times.txt", "shapes.txt"]
        if any(not (d / n).exists() for n in need):
            raise SystemExit(f"GTFS files missing from {d}. Run:  python setup_data.py")
        routes = pd.read_csv(d / "routes.txt", dtype=str)
        trips = pd.read_csv(d / "trips.txt", dtype=str)
        stops = apply_overrides(pd.read_csv(d / "stops.txt", dtype=str), overrides)
        st = pd.read_csv(d / "stop_times.txt", dtype=str,
                         usecols=["trip_id", "stop_id", "stop_sequence", "departure_time"])
        st["seq"] = st.stop_sequence.astype(int)

        firsts = st[st.seq == 1].merge(trips[["trip_id", "route_id"]], on="trip_id")
        starts = {k: [to_seconds(x) for x in g] for k, g in firsts.groupby("route_id").departure_time}
        rep = trips.drop_duplicates("route_id")
        pat = {k: list(g) for k, g in st[st.trip_id.isin(set(rep.trip_id))]
               .sort_values(["trip_id", "seq"]).groupby("trip_id").stop_id}
        sh = pd.read_csv(d / "shapes.txt", dtype=str)
        sh["seq"] = sh.shape_pt_sequence.astype(int)
        sh = sh.sort_values(["shape_id", "seq"])
        shape = {k: [[float(a), float(b)] for a, b in zip(g.shape_pt_lat, g.shape_pt_lon)]
                 for k, g in sh.groupby("shape_id")}

        names = routes.set_index("route_id").route_short_name.str.strip().str.upper()
        rd = {r.route_id: {"route": names[r.route_id],
                           "direction_id": int(r.direction_id) if pd.notna(r.direction_id) else 0,
                           "stops": pat[r.trip_id], "shape": shape.get(r.shape_id, []),
                           "starts": starts.get(r.route_id, [])}
              for r in rep.itertuples()}
        sd = {r.stop_id: {"stop_id": r.stop_id, "name": tidy(r.stop_name),
                          "lat": float(r.stop_lat), "lon": float(r.stop_lon)}
              for r in stops.itertuples()}
        return cls(rd, sd)

    # ---------------- lookups ----------------
    def key_for(self, route_id, raw_name):
        """Live record -> our route_id. Prefer the ID; fall back to the name."""
        rid = str(route_id or "").strip()
        return rid if rid in self.routes else self.by_name.get(parse_route(raw_name))

    def sibling(self, rid):
        """The same route in the other direction."""
        r = self.routes[rid]
        return self.by_name.get((r["route"], 1 - r["direction_id"]))

    def nearby(self, lat, lon, radius):
        """[(stop_id, metres)] nearest first."""
        x, y = self._xy(lat, lon)
        d = np.hypot(self.xy[:, 0] - x, self.xy[:, 1] - y)
        idx = np.flatnonzero(d <= radius)
        return [(self.sid[i], float(d[i])) for i in idx[np.argsort(d[idx])]]

    def walkable(self, sid, radius=250):
        """Stops close enough to change buses at."""
        if sid not in self._near:
            s = self.stops[sid]
            self._near[sid] = self.nearby(s["lat"], s["lon"], radius)
        return self._near[sid]

    def candidates(self, points, max_off=60, min_move=1000):
        """Routes a bus could be on, judging only by its recent (lat, lon) points, oldest first."""
        def close(p):
            return {rid for sid, _ in self.nearby(p[0], p[1], 600) for rid, _ in self.at_stop[sid]}
        out = []
        for rid in close(points[0]) & close(points[-1]):
            geom = self.routes[rid]["geom"]
            pr = [geom.project(*p) for p in points]
            steps = [b[0] - a[0] for a, b in zip(pr, pr[1:])]
            if (max(o for _, o in pr) <= max_off and sum(steps) >= min_move and min(steps) > -100):
                out.append(rid)
        return out

    def fits(self, rid, points, max_off=100, share=0.9, min_move=700):
        """Has a bus been driving along this one route? Looser than candidates(), because it is only
        used for routes the bus is known to have run before."""
        pr = [self.routes[rid]["geom"].project(*p) for p in points]
        steps = [b[0] - a[0] for a, b in zip(pr, pr[1:])]
        return (sum(o <= max_off for _, o in pr) >= share * len(pr) and pr[-1][1] <= max_off
                and sum(steps) >= min_move and min(steps) > -150)

    def loose_candidates(self, points):
        """For a bus that candidates() can't place, for example because of a diversion."""
        a, b = ({rid for sid, _ in self.nearby(p[0], p[1], 700) for rid, _ in self.at_stop[sid]}
                for p in (points[0], points[-1]))
        return [rid for rid in a & b if self.fits(rid, points)]

    # ---------------- search ----------------
    def _build_places(self):
        """Stops with the same name close together (two sides of a road) become one place."""
        by = defaultdict(list)
        for s in self.sid:
            by[norm(self.stops[s]["name"])].append(self.stops[s])
        self.places, self.place_of = [], {}
        for key, items in by.items():
            groups = []
            for s in items:
                for g in groups:
                    if hav(g[0]["lat"], g[0]["lon"], s["lat"], s["lon"]) <= 500:
                        g.append(s)
                        break
                else:
                    groups.append([s])
            for g in groups:
                p = {"name": g[0]["name"], "norm": key, "words": key.split(),
                     "lat": sum(s["lat"] for s in g) / len(g), "lon": sum(s["lon"] for s in g) / len(g),
                     "stop_ids": [s["stop_id"] for s in g],
                     "routes": sorted({self.routes[r]["route"] for s in g
                                       for r, _ in self.at_stop[s["stop_id"]]})}
                self.places.append(p)
                for s in g:
                    self.place_of[s["stop_id"]] = p
        self.vocab = sorted({w for p in self.places for w in p["words"] if len(w) > 2})

    @staticmethod
    def public(p):
        return {k: p[k] for k in ("name", "lat", "lon", "stop_ids", "routes")}

    def _match(self, options, q, limit):
        """options: for each typed word, the spellings accepted for it."""
        joined, hits = q.replace(" ", ""), []
        for p in self.places:
            score = 0.0
            for spellings in options:
                best = 0
                for w in spellings:
                    if w in p["words"]:
                        best = 3
                        break
                    if any(x.startswith(w) for x in p["words"]):
                        best = max(best, 2)
                    elif len(w) >= 3 and w in p["norm"]:
                        best = max(best, 1)
                if not best:
                    score = 0.0
                    break
                score += best
            if not score and len(joined) >= 5 and joined in p["norm"].replace(" ", ""):
                score = 2.5                                  # "shivajinagar" = "Shivaji Nagar"
            if score:
                score += 4 * (p["norm"] == q) + 1.5 * p["norm"].startswith(q)
                score += min(len(p["routes"]), 40) / 20      # busier stops first
                hits.append((score, p))
        hits.sort(key=lambda t: (-t[0], len(t[1]["norm"])))
        return [p for _, p in hits[:limit]]

    def search_stops(self, q, limit=12):
        q = norm(q)
        words = q.split()
        if not words:
            return []
        hits = self._match([[w] for w in words], q, limit)
        if not hits:                            # a typo or another spelling: accept close words
            hits = self._match([[w] + difflib.get_close_matches(w, self.vocab, n=3, cutoff=0.75)
                                for w in words], q, limit)
        return [self.public(p) for p in hits]

    def search_routes(self, q, limit=8):
        q = re.sub(r"\s+", "", q or "").upper()
        if not q:
            return []
        rs = [r for r in self.routes.values() if r["route"].startswith(q)]
        rs.sort(key=lambda r: (r["route"] != q, len(r["route"]), r["route"], r["direction_id"]))
        return [{"route_id": r["route_id"], "route": r["route"], "from": r["from"], "to": r["to"]}
                for r in rs[:limit]]
