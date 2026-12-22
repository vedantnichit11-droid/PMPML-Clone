"""Rider reports of how full a bus is. Nobody publishes this for PMPML, so riders supply it."""
import sqlite3
import threading
import time
from pathlib import Path

LEVELS = {"seats": 0, "standing": 1, "packed": 2}
FRESH_S = 15 * 60          # a report older than this says little about the bus now
MIN_GAP_S = 20             # one phone cannot report faster than this


class Crowd:
    def __init__(self, path):
        if path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("CREATE TABLE IF NOT EXISTS crowd"
                        "(ts REAL, bus TEXT, route_id TEXT, level INTEGER, client TEXT)")
        self.db.execute("CREATE INDEX IF NOT EXISTS crowd_ts ON crowd(ts)")
        self.recent = {}   # bus -> {client: (ts, level)}
        for ts, bus, level, client in self.db.execute(
                "SELECT ts, bus, level, client FROM crowd WHERE ts > ? ORDER BY ts",
                (time.time() - FRESH_S,)):
            self.recent.setdefault(bus, {})[client] = (ts, level)
        self.last = {}

    def report(self, bus, route_id, level, client, now=None):
        """Save a report. Returns False if this client is reporting too fast."""
        now = now or time.time()
        with self.lock:
            if now - self.last.get(client, 0) < MIN_GAP_S:
                return False
            if len(self.last) > 5000:
                self.last = {c: t for c, t in self.last.items() if now - t < MIN_GAP_S}
            self.last[client] = now
            self.recent.setdefault(bus, {})[client] = (now, LEVELS[level])   # newest per rider wins
            with self.db:
                self.db.execute("INSERT INTO crowd VALUES (?,?,?,?,?)",
                                (now, bus, route_id, LEVELS[level], client))
        return True

    def level(self, bus, now=None):
        now = now or time.time()
        rs = [(t, v) for t, v in list(self.recent.get(bus, {}).values()) if now - t <= FRESH_S]
        if not rs:
            return None
        w = [1 - (now - t) / FRESH_S + 0.05 for t, _ in rs]      # newer reports count more
        avg = sum(a * v for a, (_, v) in zip(w, rs)) / sum(w)
        name = next(k for k, v in LEVELS.items() if v == min(2, int(avg + 0.5)))
        return {"level": name, "reports": len(rs), "age_s": round(now - max(t for t, _ in rs))}
