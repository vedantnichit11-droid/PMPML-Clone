"""
How good are the arrival predictions? Replays a fleet log through the real code in live.py,
predicts arrivals along the way, then compares them with when each bus really got there.

Usage (from the project root):
    python scripts/eta_check.py data/logs/fleet_log.csv
    python scripts/eta_check.py data/logs/fleet_log.csv 14 16 18     # try other typical speeds
"""
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import live
from network import Network

PATH = sys.argv[1] if len(sys.argv) > 1 else "data/logs/fleet_log.csv"
SPEEDS = [float(x) for x in sys.argv[2:]] or [live.TYPICAL_KMH]
EVERY_S = 60


def enough_log_left(t, e, end):
    """Judge a prediction only if a bus twice as slow (plus 3 min) would still be in the log.
    Without this rule only early buses get counted, and every prediction looks too pessimistic."""
    return t + 2 * e + 180 <= end


net = Network.load(ROOT / "data" / "gtfs", ROOT / "stop_overrides.csv")
df = pd.read_csv(PATH, dtype={"id": str, "route_id": str}).fillna({"route_id": ""}).sort_values("recv")
print(f"{(df.recv.max() - df.recv.min()) / 60:.0f} min log, {df.id.nunique()} buses")


def replay(kmh):
    live.TYPICAL_KMH = kmh
    lv = live.Live(net)
    asked, prev, rows, end = {}, {}, [], df.recv.max()
    for r in df.itertuples():
        lv.ingest({"id": r.id, "timestamp": r.ts, "lat": r.lat, "lon": r.lon, "route_id": r.route_id})
        s = lv.state.get(r.id)
        pj = s and s["proj"]
        if not pj or pj["ts"] != r.ts:
            continue
        old = prev.get(r.id)
        prev[r.id] = (pj["key"], pj["along"], r.ts)
        geom = net.routes[pj["key"]]["geom"]
        if old and old[0] == pj["key"] and 0 < pj["along"] - old[1] < 1500 and r.ts - old[2] <= 240:
            for k in np.flatnonzero((geom.stop_along > old[1]) & (geom.stop_along <= pj["along"])):
                f = (geom.stop_along[k] - old[1]) / (pj["along"] - old[1])
                real = old[2] + f * (r.ts - old[2])
                for t, e in asked.pop((r.id, pj["key"], k), []):
                    if real > t and enough_log_left(t, e, end):
                        rows.append((e, real - t))
        if r.recv - s.get("asked", 0) >= EVERY_S and not lv.waiting(s):
            s["asked"] = r.recv
            for k in range(len(geom.stops)):
                e = lv.eta(s, k, r.recv)
                if e is not None and geom.stop_along[k] > pj["along"] + 50:
                    asked.setdefault((r.id, pj["key"], k), []).append((r.recv, e))
    lost = sum(enough_log_left(t, e, end) for v in asked.values() for t, e in v)
    return pd.DataFrame(rows, columns=["said", "real"]) / 60, lost


for kmh in SPEEDS:
    d, lost = replay(kmh)
    print(f"\ntypical speed {kmh} km/h: {len(d)} predictions checked, "
          f"{lost} more never seen to arrive (GPS lost, trip ended, or very late)")
    if d.empty:
        continue
    d["err"] = d.said - d.real
    d["said_min"] = pd.cut(d.said, [-1, 3, 6, 10, 15, 25, 90])
    print(d.groupby("said_min", observed=True).err.agg(
        n="size", typical_error_min=lambda e: e.abs().median(),
        p80_error_min=lambda e: e.abs().quantile(.8), bias_min="median").round(1).to_string())
print("\nbias > 0: buses come sooner than predicted. Testing 25-minute waits needs an hour of log.")
