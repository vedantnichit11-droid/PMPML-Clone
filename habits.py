"""Which route numbers each bus has been running, day by day. A bus tends to stay on the same
route, so this helps to name a bus whose route the live feed has left blank."""
import math
import re
import sqlite3
import threading
import time
from collections import defaultdict
from pathlib import Path

KEEP_DAYS = 30
PLATE = re.compile(r"([A-Z]+\d+[A-Z]*?)(\d{1,4})$")        # MH12RN9061 -> MH12RN, 9061
IST_S = 19800


class Habits:
    def __init__(self, path):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("CREATE TABLE IF NOT EXISTS ran (bus TEXT, route TEXT, day INTEGER, "
                        "sightings INTEGER, PRIMARY KEY (bus, route, day))")
        self.past = {}                      # bus -> {route number: last day it ran it}
        with self.db:
            self.db.execute("DELETE FROM ran WHERE day < ?", (self.day(time.time()) - KEEP_DAYS,))
        for bus, route, day in self.db.execute("SELECT bus, route, MAX(day) FROM ran GROUP BY bus, route"):
            self.past.setdefault(bus, {})[route] = day

    @staticmethod
    def day(now):
        return int((now + IST_S) // 86400)

    def note(self, pairs, now=None):
        """Remember that each (bus, route number) was seen just now."""
        day, pairs = self.day(now or time.time()), list(pairs)
        with self.lock, self.db:
            self.db.executemany("INSERT INTO ran VALUES (?,?,?,1) ON CONFLICT (bus, route, day) "
                                "DO UPDATE SET sightings = sightings + 1", [(b, r, day) for b, r in pairs])
        for b, r in pairs:
            self.past.setdefault(b, {})[r] = day

    def routes(self, bus, now=None):
        """Route numbers this bus has run in the last KEEP_DAYS days."""
        oldest = self.day(now or time.time()) - KEEP_DAYS
        return {r for r, day in self.past.get(bus, {}).items() if day >= oldest}

    def fleets(self):
        """Buses with history, grouped by the letters on their number plate."""
        out = defaultdict(list)
        for bus, routes in list(self.past.items()):
            if m := PLATE.match(bus):
                out[m[1]].append((int(m[2]), bus, list(routes)))
        return out

    @staticmethod
    def similar(bus, fleets):
        """How much buses with nearby plate numbers run each route. They were bought together, so
        they often work from the same depot. -> {route number: weight}"""
        out, m = defaultdict(float), PLATE.match(bus)
        for n, other, routes in fleets.get(m[1], ()) if m else ():
            if other != bus:
                for r in routes:
                    out[r] += math.exp(-abs(n - int(m[2])) / 60) / len(routes)
        return out
