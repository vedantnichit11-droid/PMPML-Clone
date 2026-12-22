# Pune Live Bus

Live PMPML buses, arrival times and trip planning for Pune. Unofficial.

## Run it

```
pip install -r requirements.txt
python setup_data.py                      # once: downloads routes and stops
python -m uvicorn backend:app --port 8000
```

Open http://localhost:8000. The map comes from [OpenFreeMap](https://openfreemap.org) and needs no key.

## What's where

| File | Job |
|---|---|
| `network.py` | Routes, stops, route lines, search |
| `live.py` | Cleans GPS data, places buses on routes, predicts arrivals |
| `planner.py` | Trips with no change or one change |
| `habits.py` | Which routes each bus has run (`data/habits.db`), used to name buses the feed leaves blank |
| `depots.csv` | Where buses park. Positions come from where idle buses gather, so correct them if you know better |
| `crowd.py` | Rider reports of how full a bus is (`data/app.db`) |
| `backend.py` | Web API, polls the live feed every 5 s |
| `static/` | The app itself |
| `scripts/eta_check.py` | Measures arrival accuracy from a log made by `scripts/fleet_logger.py` |

Install it on a phone from the browser menu (**Add to Home screen**) once it is hosted over HTTPS.

Run the tests with `python -m pytest`. API docs are at http://localhost:8000/docs.

## Known limits

- The live feed is undocumented and could change or be blocked.
- The timetable data has few afternoon and evening trips, and its times between stops are estimates.
- The feed leaves some buses blank. "35?" means probably a 35: the bus has run that route before and is driving along it now. A grey "35?" is a weaker guess from the road and from what similar buses run (right about 7 times in 10 in our test). Neither is used for arrival times.
- Ring routes and a few others have no stop list, so they appear on the map without arrival times.

Route data: [croyla/pmpml-gtfs](https://github.com/croyla/pmpml-gtfs). Map: OpenFreeMap, OpenStreetMap contributors.
