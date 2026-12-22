"""PMPML live bus app: web API + static files.   Run:  uvicorn backend:app --port 8000"""
import asyncio
import csv
import gzip
import json
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal, Optional

import httpx
import numpy as np
from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from crowd import Crowd
from habits import Habits
from live import MAX_AGE_S, Live
from network import Network
from planner import Planner

ROOT = Path(__file__).parent
LIVE_URL = "https://prod-pmpml-live-data-api.chartr.in/all-buses"
POLL_S = 5
MEMORY = ROOT / "data" / "last_routes.json"

NET: Optional[Network] = None
LIVE: Optional[Live] = None
PLANNER: Optional[Planner] = None
CROWD: Optional[Crowd] = None
HABITS: Optional[Habits] = None
MAP = {"plain": b"", "gzip": b""}      # the map download, built once per poll and shared by everyone
HEALTH = {"polls": 0, "last_ok": None, "last_error": None, "last_records": 0}


def build_map():
    MAP["plain"] = json.dumps(LIVE.map_rows(time.time()), separators=(",", ":")).encode()
    MAP["gzip"] = gzip.compress(MAP["plain"], 6)


async def tidy_loop():
    """Once a minute: save what must survive a restart, note which bus runs which route, and
    guess routes for unnumbered buses."""
    while True:
        await asyncio.sleep(60 if HEALTH["polls"] > 60 else 20)
        try:
            LIVE.save(MEMORY)
            now, buses = time.time(), list(LIVE.state.items())
            HABITS.note([(b, NET.routes[s["proj"]["key"]]["route"]) for b, s in buses   # only what the feed itself said
                         if s["proj"] and s["proj"]["source"] != "remembered" and now - s["hist"][-1]["ts"] <= 120])
            clues = LIVE.clues()
            for b, s in buses:
                LIVE.guess_routes(b, s, clues)
                await asyncio.sleep(0)      # let web requests in between buses
        except Exception as e:
            print("tidy_loop:", repr(e))


async def poll_loop():
    async with httpx.AsyncClient(timeout=15) as c:
        while True:
            t0 = time.time()
            try:
                r = await c.get(LIVE_URL)
                r.raise_for_status()
                data = r.json()["data"]
                for rec in data:
                    LIVE.ingest(rec)
                HEALTH.update(last_ok=time.time(), last_records=len(data), last_error=None)
            except Exception as e:      # keep polling whatever happens
                HEALTH["last_error"] = repr(e)
            HEALTH["polls"] += 1
            build_map()                 # even after a failed poll, so ages keep counting up
            await asyncio.sleep(max(0.5, POLL_S - (time.time() - t0)))


@asynccontextmanager
async def lifespan(app):
    global NET, LIVE, PLANNER, CROWD, HABITS
    print("Loading routes and stops...")
    NET = Network.load(ROOT / "data" / "gtfs", ROOT / "stop_overrides.csv")
    HABITS = Habits(ROOT / "data" / "habits.db")
    with open(ROOT / "depots.csv", encoding="utf-8-sig", newline="") as f:
        depots = [(d["name"], float(d["lat"]), float(d["lon"])) for d in csv.DictReader(f)]
    LIVE = Live(NET, HABITS, depots)
    LIVE.restore(MEMORY)
    build_map()
    PLANNER = Planner(NET, LIVE)
    CROWD = Crowd(ROOT / "data" / "app.db")
    print(f"Ready: {len(NET.routes)} route directions, {len(NET.sid)} stops")
    tasks = [asyncio.create_task(poll_loop()), asyncio.create_task(tidy_loop())]
    yield
    for t in tasks:
        t.cancel()
    LIVE.save(MEMORY)


app = FastAPI(title="PMPML live", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
app.add_middleware(GZipMiddleware, minimum_size=1000)


def bus_view(bid, s, now):
    v = LIVE.view(bid, s, now)
    if v:
        v["crowd"] = CROWD.level(bid, now)
    return v


def get_bus(bus_id):
    s = LIVE.state.get(bus_id)
    if not s or not s["hist"]:
        raise HTTPException(404, "This bus is not reporting its position")
    return s


def get_route(route_id):
    r = NET.routes.get(route_id)
    if not r:
        raise HTTPException(404, "No such route")
    return r


# ---------------- buses ----------------
@app.get("/map")
def map_buses(request: Request):
    """Every bus for the map, as compact rows (see Live.map_rows). /buses has the full detail."""
    small = "gzip" in request.headers.get("accept-encoding", "")
    head = {"Vary": "Accept-Encoding", "Cache-Control": "no-store"}
    if small:
        head["Content-Encoding"] = "gzip"
    return Response(MAP["gzip" if small else "plain"], media_type="application/json", headers=head)


@app.get("/buses")
def buses(max_age_s: float = MAX_AGE_S, route: Optional[str] = None):
    now, out = time.time(), []
    want = (route or "").strip().upper()
    for bid, s in list(LIVE.state.items()):
        v = bus_view(bid, s, now)
        if not v or v["age_s"] > max_age_s:
            continue
        if want and (v["route"] or "") != want:
            continue
        out.append(v)
    return {"server_time": now, "count": len(out), "buses": out}


@app.get("/buses/{bus_id}")
def bus(bus_id: str):
    """One bus, with predicted times at its remaining stops."""
    now, s = time.time(), get_bus(bus_id)
    v, coming = bus_view(bus_id, s, now), []
    if s["proj"] and not v["parked"]:
        r = NET.routes[s["proj"]["key"]]
        for i, st in enumerate(r["stops"]):
            e = LIVE.eta(s, i, now)
            if e is not None:
                coming.append({**st, "eta_s": round(e)})
    names = list(dict.fromkeys(NET.routes[r]["route"] for r in v["maybe"]))      # best guess first
    return {**v, "upcoming": coming, "maybe_routes": names}


class CrowdReport(BaseModel):
    level: Literal["seats", "standing", "packed"]
    client: str = Field(min_length=8, max_length=64)      # random ID made by the phone, not a person


@app.post("/buses/{bus_id}/crowd")
def report_crowd(bus_id: str, body: CrowdReport):
    s = get_bus(bus_id)
    if not CROWD.report(bus_id, s["proj"]["key"] if s["proj"] else None, body.level, body.client):
        raise HTTPException(429, "You just reported a bus. Try again in a few seconds.")
    return {"crowd": CROWD.level(bus_id)}


# ---------------- search and stops ----------------
@app.get("/search")
def search(q: str = Query(max_length=80)):
    return {"routes": NET.search_routes(q), "stops": NET.search_stops(q)}


@app.get("/nearby")
def nearby(lat: float, lon: float, radius: float = Query(700, le=2000), limit: int = 8):
    out, seen = [], set()
    for sid, m in NET.nearby(lat, lon, radius):
        p = NET.place_of[sid]
        if id(p) not in seen:
            seen.add(id(p))
            out.append({**NET.public(p), "distance_m": round(m)})
        if len(out) >= limit:
            break
    return {"stops": out}


@app.get("/stops")
def stops_in_box(min_lat: float, max_lat: float, min_lon: float, max_lon: float):
    """Stops for the map (one marker per place)."""
    out = [NET.public(p) for p in NET.places
           if min_lat <= p["lat"] <= max_lat and min_lon <= p["lon"] <= max_lon]
    return {"stops": out[:400]}


@app.get("/arrivals")
def arrivals(stops: str = Query(description="comma-separated stop_ids"), limit: int = 25):
    """Next buses at a stop. Give both sides of the road and each bus shows once."""
    now, index = time.time(), LIVE.by_route()
    ids = [x for x in stops.split(",") if x in NET.stops][:12]
    if not ids:
        raise HTTPException(404, "No such stop")
    live, sched, ended = {}, [], set()
    for sid in ids:
        for rid, i in NET.at_stop[sid]:
            r = NET.routes[rid]
            if i == len(r["stops"]) - 1:            # the bus ends here: nothing to board
                continue
            base = {"route_id": rid, "route": r["route"], "toward": r["to"],
                    "stop_id": sid, "stop_index": i}
            nb = LIVE.next_buses(rid, i, now, index)
            for e, bid, s in nb:
                if bid in live and live[bid]["eta_s"] <= e:
                    continue
                pj = s["proj"]
                k = int(np.searchsorted(r["geom"].stop_along, pj["along"] + 15.0, side="right"))
                live[bid] = {**base, "kind": "live", "bus_id": bid, "eta_s": round(e),
                             "distance_m": max(0, round(float(r["geom"].stop_along[i]) - pj["along"])),
                             "stops_away": max(0, i - k + 1),
                             "waiting": LIVE.waiting(s),
                             "age_s": round(now - s["hist"][-1]["ts"]), "ac": s["meta"].get("ac") == "ac",
                             "lat": s["hist"][-1]["lat"], "lon": s["hist"][-1]["lon"],
                             "crowd": CROWD.level(bid, now)}
            if not nb:                              # no live bus: fall back to the timetable
                times = LIVE.scheduled(rid, i, now)
                if times:
                    sched.append({**base, "kind": "timetable", "eta_s": round(times[0])})
                else:
                    ended.add((r["route"], r["to"]))
    rows = sorted(live.values(), key=lambda a: (bool(a["waiting"]), a["eta_s"]))
    sched.sort(key=lambda a: a["eta_s"])
    return {"server_time": now, "stop": {**NET.stops[ids[0]], "stop_ids": ids},
            "live": rows[:limit], "timetable": sched[:limit],
            "no_info": [{"route": a, "toward": b} for a, b in sorted(ended)]}


# ---------------- routes ----------------
@app.get("/routes/{route_id}")
def route_info(route_id: str):
    r, now = get_route(route_id), time.time()
    al = r["geom"].stop_along
    on = [bus_view(bid, s, now) for bid, s in LIVE.by_route().get(route_id, [])
          if now - s["hist"][-1]["ts"] <= MAX_AGE_S]
    possible = [{**bus_view(bid, s, now), "other_routes": len(s["maybe"]) - 1}
                for bid, s in list(LIVE.state.items())
                if not s["proj"] and route_id in s["maybe"] and now - s["hist"][-1]["ts"] <= MAX_AGE_S]
    return {"route_id": route_id, "route": r["route"], "from": r["from"], "to": r["to"],
            "reverse_id": NET.sibling(route_id), "length_m": round(r["geom"].length),
            "shape": r["shape"], "starts": r["starts"],
            "stops": [{**s, "along_m": round(float(a))} for s, a in zip(r["stops"], al)],
            "buses": on, "possible": possible}


# ---------------- journey planner ----------------
@app.get("/plan")
def plan(from_lat: float, from_lon: float, to_lat: float, to_lon: float,
         walk_m: float = Query(800, ge=100, le=2000)):
    t0 = time.time()
    trips = PLANNER.plan((from_lat, from_lon), (to_lat, to_lon), t0, walk_m)
    return {"server_time": t0, "took_ms": round((time.time() - t0) * 1000), "options": trips}


# ---------------- housekeeping ----------------
@app.get("/health")
def health():
    now, st = time.time(), list(LIVE.state.values())
    offs = np.array([s["proj"]["off"] for s in st if s["proj"]])
    src = {}
    for s in st:
        k = s["proj"]["source"] if s["proj"] else "no_route"
        src[k] = src.get(k, 0) + 1
    fresh = [s for s in st if s["hist"] and now - s["hist"][-1]["ts"] <= MAX_AGE_S]
    blank = [s for s in fresh if not s["proj"] and LIVE.blank(s) and not LIVE.parked(s)]
    return {"parked": sum(bool(LIVE.parked(s)) for s in fresh), "no_route_not_parked": len(blank),
            "of_those_likely": sum(bool(s["likely"]) for s in blank),
            "of_those_guessed": sum(bool(s["guess"]) for s in blank),
            "of_those_possible": sum(bool(s["maybe"]) for s in blank),
            **HEALTH, "last_ok_age_s": None if not HEALTH["last_ok"] else round(now - HEALTH["last_ok"], 1),
            "buses_tracked": len(st), "route_source": src,
            "median_off_route_m": round(float(np.median(offs)), 1) if len(offs) else None,
            "proj_errors": LIVE.proj_errors, "last_proj_error": LIVE.last_proj_error}


@app.get("/debug/buses/{bus_id}")
def debug_bus(bus_id: str):
    s = get_bus(bus_id)
    return {"accepted": list(s["hist"]), "pending": s["pending"], "rejected": s["rejected"],
            "projection": s["proj"], "track": list(s["track"])}


class FreshFiles(StaticFiles):
    """Make browsers check for a newer version, so updates to the app show up straight away."""
    def file_response(self, *args, **kwargs):
        r = super().file_response(*args, **kwargs)
        r.headers["Cache-Control"] = "no-cache"
        return r


# must stay LAST: it catches every URL the routes above didn't handle
app.mount("/", FreshFiles(directory=ROOT / "static", html=True), name="static")
