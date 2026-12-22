"""Journey planner: direct buses, or one change, using where buses are right now.

How it works: from every stop near the destination, walk backwards along each route to learn
"if I board route R at stop S, how long until I arrive?". Then try every route near the start,
either all the way or changing at any stop along it.
"""
from live import TYPICAL_KMH

WALK_MPS = 1.2             # about 4.3 km/h
WALK_FACTOR = 1.3          # streets are longer than straight lines
CHANGE_S = 60              # slack when changing buses
CHANGE_PENALTY_S = 420     # ranking only: people prefer not to change
UNKNOWN_WAIT_S = 45 * 60   # ranking only: no live bus and no timetable for this route now
DEFAULT_WALK_M = 800
TYPICAL_MPS = TYPICAL_KMH / 3.6


def walk_s(m):
    return m * WALK_FACTOR / WALK_MPS


class Planner:
    def __init__(self, net, live):
        self.net, self.live = net, live

    def _wait(self, rid, idx, ready, now, index):
        """Wait at a stop if you get there `ready` seconds from now -> (seconds, kind, bus)"""
        for e, bid, s in self.live.next_buses(rid, idx, now, index):
            if e >= ready and not self.live.waiting(s):
                return e - ready, "live", bid
        for t in self.live.scheduled(rid, idx, now, 2 * 3600):
            if t >= ready:
                return t - ready, "timetable", None
        hw = self.live.headway(rid, now, index)
        if hw:
            return hw / 2, "estimate", None
        return UNKNOWN_WAIT_S, "unknown", None

    def _ends(self, lat, lon, radius):
        """{route_id: [(stop position, walking metres)]} for stops near a point"""
        out = {}
        for sid, m in self.net.nearby(lat, lon, radius):
            for rid, i in self.net.at_stop[sid]:
                out.setdefault(rid, []).append((i, m))
        return out

    def _leg(self, rid, i, k, wait, kind, bus):
        r = self.net.routes[rid]
        al = r["geom"].stop_along
        road = [p for p, d in zip(r["shape"], r["geom"].cum) if al[i] < d < al[k]]
        ends = [[r["stops"][n]["lat"], r["stops"][n]["lon"]] for n in (i, k)]
        return {"type": "bus", "route_id": rid, "route": r["route"], "toward": r["to"],
                "from": r["stops"][i], "to": r["stops"][k], "stops": k - i,
                "distance_m": round(float(al[k] - al[i])),
                "ride_s": round(float(al[k] - al[i]) / TYPICAL_MPS),
                "wait_s": None if kind == "unknown" else round(wait), "wait_kind": kind, "bus_id": bus,
                "path": [ends[0], *road, ends[1]]}

    def plan(self, a, b, now, walk_m=DEFAULT_WALK_M, limit=5):
        net = self.net
        index = self.live.by_route()
        start, end = self._ends(*a, walk_m), self._ends(*b, walk_m)
        waits = {}

        def wait(rid, i, ready):
            key = (rid, i, int(ready // 60))
            if key not in waits:
                waits[key] = self._wait(rid, i, ready, now, index)
            return waits[key]

        # last leg: tail[stop_id] = {route_id: (seconds from boarding to arrival, i, k, final walk m)}
        tail = {}
        for rid, offs in end.items():
            r = net.routes[rid]
            al = r["geom"].stop_along
            best = None
            at = {}
            for k, m in offs:
                if k not in at or m < at[k]:
                    at[k] = m
            for i in range(len(r["stops"]) - 1, -1, -1):
                if best:
                    cost = float(best[0] - al[i]) / TYPICAL_MPS + walk_s(best[2])
                    tail.setdefault(r["stops"][i]["stop_id"], {})[rid] = (cost, i, best[1], best[2])
                if i in at:                          # getting off here may beat riding on
                    here = walk_s(at[i])
                    if not best or here < float(best[0] - al[i]) / TYPICAL_MPS + walk_s(best[2]):
                        best = (float(al[i]), i, at[i])

        found = {}

        def keep(sig, score, total, legs):
            if sig not in found or score < found[sig][0]:
                found[sig] = (score, total, legs)

        for rid, ons in start.items():
            r = net.routes[rid]
            al = r["geom"].stop_along
            # the best place to board this route: least walking, and few enough to stay fast
            for i, m in sorted(ons, key=lambda t: t[1])[:3]:
                w0 = walk_s(m)
                wt, kind, bus = wait(rid, i, w0)
                t0 = w0 + wt
                hit = tail.get(r["stops"][i]["stop_id"], {}).get(rid)
                if hit and hit[1] == i:
                    total = t0 + hit[0]
                    keep((r["route"],), total, total,
                         (m, [(rid, i, hit[2], wt, kind, bus)], [], hit[3]))
                if kind == "unknown":
                    continue                         # never suggest a change onto a gamble
                for j in range(i + 1, len(r["stops"])):
                    t1 = t0 + float(al[j] - al[i]) / TYPICAL_MPS
                    for sid, dm in net.walkable(r["stops"][j]["stop_id"]):
                        for rid2, (cost, i2, k2, wm) in tail.get(sid, {}).items():
                            r2 = net.routes[rid2]
                            if r2["route"] == r["route"]:
                                continue
                            ready = t1 + walk_s(dm) + CHANGE_S
                            sig = (r["route"], r2["route"])
                            if sig in found and ready + cost + CHANGE_PENALTY_S >= found[sig][0]:
                                continue             # already worse even with no wait
                            w2, kind2, bus2 = wait(rid2, i2, ready)
                            total = ready + w2 + cost
                            keep(sig, total + CHANGE_PENALTY_S + 0.5 * walk_s(dm), total,
                                 (m, [(rid, i, j, wt, kind, bus), (rid2, i2, k2, w2, kind2, bus2)],
                                  [dm], wm))

        ranked = sorted(found.items(), key=lambda t: t[1][0])
        direct = {sig[0]: v[1] for sig, v in found.items() if len(sig) == 1 and v[2][1][0][4] != "unknown"}
        out, firsts, lasts = [], {}, {}
        for sig, (score, total, (m0, legs, changes, m1)) in ranked:
            if any(l[4] == "unknown" for l in legs) and len(legs) > 1:
                continue
            if len(sig) == 2:
                # changing to or from a bus that goes all the way must save real time
                alone = min(direct.get(sig[0], 1e9), direct.get(sig[1], 1e9))
                if total > alone - 600:
                    continue
                if firsts.get(sig[0], 0) >= 2 or lasts.get(sig[1], 0) >= 2:
                    continue                         # variety beats five versions of one idea
                firsts[sig[0]] = firsts.get(sig[0], 0) + 1
                lasts[sig[1]] = lasts.get(sig[1], 0) + 1
            steps = [{"type": "walk", "distance_m": round(m0 * WALK_FACTOR), "seconds": round(walk_s(m0))}]
            for n, l in enumerate(legs):
                if n:
                    dm = changes[n - 1]
                    steps.append({"type": "walk", "distance_m": round(dm * WALK_FACTOR),
                                  "seconds": round(walk_s(dm)), "change": True})
                steps.append(self._leg(*l))
            steps.append({"type": "walk", "distance_m": round(m1 * WALK_FACTOR), "seconds": round(walk_s(m1))})
            sure = all(l[4] != "unknown" for l in legs)
            out.append({"total_s": round(total) if sure else None, "changes": len(legs) - 1,
                        "confidence": "live" if legs[0][4] == "live" else legs[0][4], "steps": steps})
            if len(out) >= limit:
                break
        return out
