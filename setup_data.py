"""Download the PMPML GTFS feed into data/gtfs. Run once, and again to refresh it.

Uses pmpml_gtfs.zip (not the "compat" one): its route_id values are the same ones
the live feed sends, so buses can be matched by ID instead of by name.
Source: https://github.com/croyla/pmpml-gtfs (MIT No Attribution)
"""
import io
import zipfile
from pathlib import Path

import httpx

URL = "https://raw.githubusercontent.com/croyla/pmpml-gtfs/main/pmpml_gtfs.zip"
OUT = Path(__file__).parent / "data" / "gtfs"
FILES = ["routes.txt", "trips.txt", "stops.txt", "stop_times.txt", "shapes.txt",
         "calendar.txt", "feed_info.txt", "agency.txt"]

if __name__ == "__main__":
    print("Downloading", URL)
    r = httpx.get(URL, timeout=120, follow_redirects=True)
    r.raise_for_status()
    OUT.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(r.content)) as z:
        for name in FILES:
            (OUT / name).write_bytes(z.read(name))
            print("  wrote", OUT / name)
    print("Done.")
