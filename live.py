"""Live buses: clean up GPS records, work out where each bus is on its route, predict arrivals."""
import json
import math
import time
from bisect import bisect_left
from collections import Counter, defaultdict, deque

import numpy as np

from network import hav, parse_route

# ---- tunables: based on one night log and one Sunday-morning log; recheck with a weekday log ----
MAX_JUMP_KMH = 100      # reject points implying more than this vs last accepted
MIN_DT_S = 10           # short timestamp gaps are unreliable: never use less than this
SLACK_M = 30            # GPS noise allowance
CLUSTER_M = 200         # rejected points this close together count as one pending cluster
REANCHOR_N = 4          # a pending cluster needs this many records...
REANCHOR_S = 120        # ...spanning this many seconds, with no good record in between
LIVE_S, STALE_S = 120, 300
MAX_AGE_S = 900         # the live feed itself drops a bus after about 15 min of silence
HISTORY_N = 40
OFF_ROUTE_M = 150       # farther than this from the route line = treated as off route
REMEMBER_S = 90 * 60    # keep using a bus's last route this long after the feed blanks it
                        # (only while the bus stays on that route's line)
WRONG_WAY_M = 500       # driven this far backwards along the line = really on the other direction
FLIP_KEEP_S = 600       # after a restart, trust an earlier direction correction only this long
END_M = 150             # this close to the end of the line = trip finished

# ---- arrival prediction ----
TYPICAL_KMH = 18.0      # average including stops and traffic; see scripts/eta_check.py
TYPICAL_WEIGHT_S = 600  # how many seconds of the bus's own movement count as much as TYPICAL_KMH
TRACK_S = 900           # how much of the bus's own movement to look at
MAX_ETA_S = 90 * 60
PARKED_S, PARKED_M = 150, 40   # moved less than this for this long = don't promise an arrival
DEPOT_M = 250           # a depot reaches about this far from its middle
STILL_M = 120           # moving less than this is GPS drift or shuffling about in the yard
DEPOT_STILL_S = 600     # no route, and still for this long at a depot = parked
GUESS_SURE = 0.7        # show a guess on the map only if its share of the score is above this
STILL_LONG_S = 30 * 60  # no route, and still for this long anywhere else = parked too
IST_S = 19800           # India is UTC+5:30 all year


def num(x):
    try:
        v = float(x)
        return v if math.isfinite(v) else None
    except (TypeError, ValueError):
        return None


def day_seconds(now):
    """Seconds since midnight in Pune."""
    return (now + IST_S) % 86400


class Live:
    def __init__(self, net, habits=None, depots=()):
        self.net, self.habits, self.depots = net, habits, list(depots)      # depots: (name, lat, lon)
        self.numbers = defaultdict(list)                                    # route number -> its route_ids
        for rid, r in net.routes.items():
            self.numbers[r["route"]].append(rid)
        self.saved_still = {}   # bus -> [since, lat, lon] it was standing still, from before a restart
        self.state = {}
        self.proj_errors, self.last_proj_error = 0, None
        self.saved = {}         # bus -> (route_id, time, corrected route_id or None), from before a restart

    # ---------------- memory that survives a restart ----------------
    def save(self, path):
        data = {b: (*s["last_route"], s["flipped"] and s["flipped"][1])
                for b, s in self.state.items() if s["last_route"]}
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps({**self.saved, **data}))
        tmp.replace(path)                   # never leaves a half-written file
        still = path.with_name("last_still.json")
        tmp = still.with_suffix(".tmp")
        tmp.write_text(json.dumps({b: [s["still"], s["hist"][-1]["ts"]] for b, s in self.state.items() if s["hist"]}))
        tmp.replace(still)

    def restore(self, path):
        try:
            data = json.loads(path.read_text())
            self.saved = {b: (r, t, o) for b, (r, t, o) in data.items()
                          if r in self.net.routes and (o is None or o in self.net.routes)
                          and time.time() - t <= REMEMBER_S}
        except (OSError, ValueError, TypeError, AttributeError):
            self.saved = {}                 # first run, or a damaged file: start fresh
        try:
            data = json.loads(path.with_name("last_still.json").read_text())
            self.saved_still = {b: a for b, (a, seen) in data.items()
                                if time.time() - seen <= MAX_AGE_S and len(a) == 3}
        except (OSError, ValueError, TypeError, AttributeError):
            self.saved_still = {}

    @staticmethod
    def blank(s):
        return not (s["meta"].get("route") or "").strip()

    # ---------------- buses the feed leaves blank ----------------
    @staticmethod
    def trail(h, metres):
        """The last stretch a bus drove, about this long: 10 or so (lat, lon) points, oldest first.
        A whole history often includes a turn at the end of a trip, and then it fits no route."""
        d, i = 0.0, len(h) - 1
        while i > 0 and d < metres:
            d += hav(h[i]["lat"], h[i]["lon"], h[i - 1]["lat"], h[i - 1]["lon"])
            i -= 1
        if d < 1000 or hav(h[i]["lat"], h[i]["lon"], h[-1]["lat"], h[-1]["lon"]) < 600:
            return None
        p = [(x["lat"], x["lon"]) for x in h[i:]]
        return p[::max(1, len(p) // 10)] + [p[-1]]

    def clues(self):
        """What the buses with a known route tell us, worked out once for a whole round of guessing."""
        busy, ac = Counter(), Counter()
        for s in list(self.state.values()):
            if s["proj"] and s["proj"]["source"] != "remembered":
                n = self.net.routes[s["proj"]["key"]]["route"]
                busy[n] += 1
                ac[n] += s["meta"].get("ac") == "ac"
        return {"busy": busy, "ac": ac, "fleets": self.habits.fleets() if self.habits else {}}

    def rank(self, bid, s, rids, clues):
        """Best guess first -> (route_ids, share of the score held by the best route number)
        Tried on 741 buses with a known route: the first guess was right 56% of the time (23% without
        these clues), and 72% of the time when its share was above GUESS_SURE."""
        kin = self.habits.similar(bid, clues["fleets"]) if self.habits else {}
        is_ac, score = s["meta"].get("ac") == "ac", {}
        for n in {self.net.routes[r]["route"] for r in rids}:
            busy, ac = clues["busy"][n], clues["ac"][n]
            same = ac if is_ac else busy - ac
            score[n] = (busy + 0.3) * (same + 0.3) / (busy + 0.6) * (kin.get(n, 0) + 0.03)
        out = sorted(rids, key=lambda r: (-score[self.net.routes[r]["route"]], self.net.routes[r]["route"], r))
        return out, score[self.net.routes[out[0]]["route"]] / sum(score.values())

    def guess_routes(self, bid, s, clues=None):
        """For a bus with no route: which routes match the road it has been driving along?
        "likely" is set only if exactly one of them is also a route this bus has run before. Tried on
        518 buses with a known route, that was right 97% of the time; the road alone, about 74%."""
        s["maybe"], s["likely"], s["guess"] = [], None, None
        if s["proj"] or not self.blank(s):
            return
        h = list(s["hist"])
        trails = [t for m in (5000, 3000, 1500) if (t := self.trail(h, m))]
        past = self.habits.routes(bid) if self.habits else ()
        for t in trails:                    # the longest stretch that fits says the most
            fit = {n: ids for n in past
                   if (ids := [r for r in self.numbers.get(n, ()) if self.net.fits(r, t)])}
            if len(fit) == 1:
                s["likely"], s["maybe"] = next(iter(fit.items()))
                return
            if fit:
                break
        for match in (self.net.candidates, self.net.loose_candidates):
            for t in trails:
                if rids := match(t):
                    s["maybe"], share = self.rank(bid, s, rids, clues or self.clues())
                    if share > GUESS_SURE:
                        s["guess"] = self.net.routes[s["maybe"][0]]["route"]
                    return

    def parked(self, s):
        """Out of service: the feed gives no route and the bus is standing still.
        -> None, or {"place": depot name or None, "minutes": how long}"""
        if not s["hist"] or not self.blank(s):
            return None
        since, lat, lon = s["still"]
        t = s["hist"][-1]["ts"] - since
        if t < DEPOT_STILL_S:
            return None
        far, place = min(((hav(lat, lon, y, x), n) for n, y, x in self.depots), default=(1e9, None))
        if far > DEPOT_M:
            if t < STILL_LONG_S:
                return None
            place = None
        return {"place": place, "minutes": round(t / 60)}

    # ---------------- ingest ----------------
    def ingest(self, rec):
        bid = rec.get("id")
        ts, lat = num(rec.get("timestamp")), num(rec.get("lat"))
        lon = num(rec.get("lon", rec.get("lng")))
        if not bid or ts is None or lat is None or lon is None or (lat == 0 and lon == 0):
            return
        old = self.saved.get(bid) if bid not in self.state else None
        s = self.state.setdefault(bid, {
            "hist": deque(maxlen=HISTORY_N), "pending": [], "rejected": 0, "meta": {},
            "proj": None, "track": deque(), "last_route": old and old[:2],
            "flipped": (old[0], old[2]) if old and old[2] and ts - old[1] <= FLIP_KEEP_S else None,
            "maybe": [], "likely": None, "guess": None, "still": self.saved_still.pop(bid, None) or [ts, lat, lon]})
        hist, pend = s["hist"], s["pending"]
        pt = {"ts": ts, "lat": lat, "lon": lon}
        accept = True
        if hist:
            last = hist[-1]
            if ts <= last["ts"]:
                return                      # duplicate or older version of the data: never go back
            dist = hav(last["lat"], last["lon"], lat, lon)
            allowed = MAX_JUMP_KMH / 3.6 * max(ts - last["ts"], MIN_DT_S) + SLACK_M
            if dist > allowed:
                accept = False
                s["rejected"] += 1
                if pend and hav(pend[0]["lat"], pend[0]["lon"], lat, lon) <= CLUSTER_M:
                    pend.append(pt)
                else:
                    pend[:] = [pt]
                if len(pend) >= REANCHOR_N and pend[-1]["ts"] - pend[0]["ts"] >= REANCHOR_S:
                    hist.clear(); hist.extend(pend); pend.clear()   # the bus really went there
        if accept:
            pend.clear()                    # a good record means earlier outliers were glitches
            hist.append(pt)
        if hist and hav(*s["still"][1:], hist[-1]["lat"], hist[-1]["lon"]) > STILL_M:
            s["still"] = [hist[-1]["ts"], hist[-1]["lat"], hist[-1]["lon"]]
        s["meta"] = {k: rec.get(k) for k in ("route", "route_desc", "route_id", "agency", "ac")}
        try:
            self.update_projection(s)
        except Exception as e:              # a geometry problem must never stop ingestion
            self.proj_errors += 1
            self.last_proj_error = repr(e)

    def resolve(self, s, ts):
        """Which route is this bus on? -> (route_id, where that came from)"""
        m = s["meta"]
        rid = self.net.key_for(m.get("route_id"), m.get("route"))
        if rid:
            s["last_route"] = (rid, ts)
            if s["flipped"]:
                if s["flipped"][0] == rid:
                    return s["flipped"][1], "direction_corrected"
                s["flipped"] = None         # the feed has caught up
            return rid, "feed"
        if not (m.get("route") or "").strip() and s["last_route"]:
            rid, seen = s["last_route"]
            if ts - seen <= REMEMBER_S:
                return rid, "remembered"
        return None, None

    def update_projection(self, s):
        """Where is this bus along its route, and what is its next stop?"""
        h = s["hist"]
        if not h:
            return
        cur, old = h[-1], s["proj"]
        if old and old["ts"] == cur["ts"]:
            return
        key, source = self.resolve(s, cur["ts"])
        if key is None:
            s["proj"] = None
            s["track"].clear()
            return
        geom = self.net.routes[key]["geom"]
        prev = old if (old and old["key"] == key and cur["ts"] - old["ts"] <= 900) else None
        if not prev:
            s["track"].clear()
        res = None
        if prev:                                    # search near where the bus was last time
            res = geom.project(cur["lat"], cur["lon"], prev["along"] - 300,
                               prev["along"] + max(3000.0, (cur["ts"] - prev["ts"]) * 25.0))
        if res is None or res[1] > 100:             # no good local match: search the whole line
            g = geom.project(cur["lat"], cur["lon"])
            if g and (res is None or g[1] < res[1] - 50):
                res = g
        if res is None or (source == "remembered" and res[1] > OFF_ROUTE_M):
            s["proj"] = None
            return
        along, off = res

        tr = s["track"]
        if off <= OFF_ROUTE_M:
            tr.append((cur["ts"], along))
            while tr and cur["ts"] - tr[0][0] > TRACK_S:
                tr.popleft()
            peak = max(a for _, a in tr)
            backwards = peak - along > WRONG_WAY_M and len(tr) >= 5
            # A corrected bus that finishes its trip next runs the way the feed says.
            finished = source == "direction_corrected" and along > geom.length - END_M
            if (source in ("feed", "direction_corrected") and backwards) or finished:
                if self._turn_round(s, key, source, cur):
                    return
        s["proj"] = {"ts": cur["ts"], "key": key, "along": along, "off": off, "next": None,
                     "source": source}
        self._set_next(s["proj"])

    def _turn_round(self, s, key, source, cur):
        """Move a bus to the other direction of its route: the tracker still says its last trip,
        or our own earlier correction is out of date."""
        other = self.net.sibling(key)
        g = other and self.net.routes[other]["geom"].project(cur["lat"], cur["lon"])
        if not g or g[1] > OFF_ROUTE_M:
            return False
        s["flipped"] = (key, other) if source == "feed" else None
        s["track"].clear()
        s["track"].append((cur["ts"], g[0]))
        s["proj"] = {"ts": cur["ts"], "key": other, "along": g[0], "off": g[1], "next": None,
                     "source": "direction_corrected" if source == "feed" else "feed"}
        self._set_next(s["proj"])
        return True

    def _set_next(self, pj):
        geom = self.net.routes[pj["key"]]["geom"]
        if pj["off"] > OFF_ROUTE_M:
            return
        k = int(np.searchsorted(geom.stop_along, pj["along"] + 15.0, side="right"))
        if k < len(geom.stops):
            pj["next"] = {"name": geom.stops[k]["name"], "stop_id": geom.stops[k]["stop_id"],
                          "distance_m": round(float(geom.stop_along[k] - pj["along"])),
                          "index": k + 1, "of": len(geom.stops)}

    # ---------------- prediction ----------------
    @staticmethod
    def speed(s):
        """Expected progress in m/s: the bus's own recent pace, pulled towards a typical pace."""
        tr, v0 = s["track"], TYPICAL_KMH / 3.6
        if len(tr) < 2:
            return v0
        d, t = max(0.0, tr[-1][1] - tr[0][1]), tr[-1][0] - tr[0][0]
        return min(12.0, (d + v0 * TYPICAL_WEIGHT_S) / (t + TYPICAL_WEIGHT_S))

    @staticmethod
    def waiting(s):
        """Standing still, so nobody knows when it will move on. -> "start", "stopped" or None
        In a weekday log, only 10 of 98 stationary buses arrived within 8 min of a "2 min" promise."""
        pj, tr = s["proj"], s["track"]
        if not pj:
            return None
        if pj["along"] < 250 and (len(tr) < 2 or tr[-1][1] - tr[0][1] < 60):
            return "start"
        if tr:
            for ts, along in reversed(tr):
                if abs(tr[-1][1] - along) > PARKED_M:
                    return None
                if tr[-1][0] - ts >= PARKED_S:
                    return "stopped"
        return None

    def eta(self, s, idx, now):
        """Seconds until this bus reaches stop number idx of its route, or None if it won't."""
        pj = s["proj"]
        if not pj or pj["off"] > OFF_ROUTE_M or not s["hist"]:
            return None
        age = now - s["hist"][-1]["ts"]
        if age > MAX_AGE_S:
            return None
        dist = float(self.net.routes[pj["key"]]["geom"].stop_along[idx]) - pj["along"]
        if dist < -20:
            return None
        raw = max(0.0, dist) / self.speed(s)
        if age > STALE_S and raw < age - 120:
            return None                             # it has probably gone past by now
        t = max(0.0, raw - age)
        return t if t <= MAX_ETA_S else None

    def by_route(self):
        out = defaultdict(list)
        for bid, s in list(self.state.items()):
            if s["proj"] and not self.parked(s):
                out[s["proj"]["key"]].append((bid, s))
        return out

    def next_buses(self, rid, idx, now, index):
        """Live buses that will reach this stop, soonest first: [(seconds, bus id, state)]"""
        out = [(e, bid, s) for bid, s in index.get(rid, ())
               if (e := self.eta(s, idx, now)) is not None]
        return sorted(out, key=lambda t: t[0])

    def scheduled(self, rid, idx, now, within=3600):
        """Timetabled arrivals here in the next `within` seconds. Only departure times from the
        first stop are real; the time to reach later stops is our estimate."""
        r = self.net.routes[rid]
        here = day_seconds(now) - float(r["geom"].stop_along[idx]) / (TYPICAL_KMH / 3.6)
        i = bisect_left(r["starts"], here)
        return [t - here for t in r["starts"][i:i + 6] if t - here <= within]

    def headway(self, rid, now, index):
        """Rough seconds between buses on this route now, or None if there is no sign of service."""
        r = self.net.routes[rid]
        t = day_seconds(now)
        near = [x for x in r["starts"] if abs(x - t) <= 3600]
        opts = []
        if len(near) >= 2 and near[-1] >= t:
            opts.append((near[-1] - near[0]) / (len(near) - 1))
        n = sum(1 for _, s in index.get(rid, ()) if s["hist"] and now - s["hist"][-1]["ts"] <= MAX_AGE_S)
        if n:
            opts.append(r["geom"].length / (TYPICAL_KMH / 3.6) / n)
        return max(300.0, min(opts)) if opts else None

    # ---------------- what the app shows ----------------
    def map_rows(self, now):
        """Just enough to draw every bus: this is downloaded again and again, so keep it small.
        [id, lat, lon, age in seconds, route, route_id, heading, [possible route_ids],
         "P" if it is parked, "~35" if it is probably a 35, "?35" if that is only our best guess, otherwise ""]"""
        rows = []
        for bid, s in self.state.items():
            h = s["hist"]
            if not h or now - h[-1]["ts"] > MAX_AGE_S:
                continue
            off = self.parked(s)
            cur, pj = h[-1], None if off else s["proj"]
            extra = "P" if off else ""
            if self.blank(s) and not pj and not off:
                extra = "~" + s["likely"] if s["likely"] else "?" + s["guess"] if s["guess"] else ""
            route = self.net.routes[pj["key"]]["route"] if pj else parse_route(s["meta"].get("route"))[0]
            rows.append([bid, round(cur["lat"], 5), round(cur["lon"], 5), max(0, round(now - cur["ts"])),
                         route, pj["key"] if pj else None, None if off else self.heading(h),
                         [] if pj or off else s["maybe"], extra])
        return rows

    @staticmethod
    def heading(h):
        """Which way a bus is driving (degrees from north), from its last 25+ metres."""
        cur = h[-1]
        for p in reversed(h):
            if hav(p["lat"], p["lon"], cur["lat"], cur["lon"]) >= 25:
                return round(math.degrees(math.atan2(
                    (cur["lon"] - p["lon"]) * math.cos(math.radians(cur["lat"])), cur["lat"] - p["lat"])) % 360)
        return None

    def view(self, bid, s, now=None):
        now = now or time.time()
        h = s["hist"]
        if not h:
            return None
        cur = h[-1]
        age = max(0.0, now - cur["ts"])
        spd = None
        for p in reversed(h):               # speed over a window of at least 30 s
            if cur["ts"] - p["ts"] >= 30:
                spd = hav(p["lat"], p["lon"], cur["lat"], cur["lon"]) / (cur["ts"] - p["ts"]) * 3.6
                break
        m, off = s["meta"], self.parked(s)
        pj = None if off else s["proj"]
        base, d = parse_route(m.get("route"))
        desc = m.get("route_desc") or ""
        if pj:
            r = self.net.routes[pj["key"]]
            base, d, desc = r["route"], r["direction_id"], f"{r['from']} to {r['to']}"
        return {"id": bid, "lat": cur["lat"], "lon": cur["lon"], "ts": int(cur["ts"]),
                "age_s": round(age, 1),
                "status": "live" if age <= LIVE_S else "delayed" if age <= STALE_S else "stale",
                "route": base, "route_raw": m.get("route"), "route_desc": desc,
                "route_id": pj["key"] if pj else None, "direction_id": d,
                "route_source": pj["source"] if pj else None, "ac": m.get("ac") == "ac",
                "speed_kmh_30s": None if spd is None else round(spd, 1),
                "heading": self.heading(h), "maybe": [] if pj or off else s["maybe"],
                "likely": None if pj or off or not self.blank(s) else s["likely"], "parked": off,
                "guess": None if pj or off or not self.blank(s) else s["guess"], "rejected_points": s["rejected"],
                "off_route_m": round(pj["off"]) if pj else None,
                "waiting": None if off else self.waiting(s), "next_stop": pj["next"] if pj else None}
