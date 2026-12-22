"""Run from the project root:  python -m pytest"""
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from crowd import Crowd, FRESH_S
from habits import Habits
from live import Live
from network import Network, parse_route, tidy
from planner import Planner

NOW = 1_800_000_000.0
KM = 1 / 111.32 / 0.948          # one km of longitude near Pune, in degrees


def at(km, north=0.0):
    return 18.5 + north / 110.54, 73.8 + km * KM


def make_net():
    """Route 1 runs east A-B-C-D (1 km apart); route 2 runs north from C to E."""
    stops = {}
    for sid, name, (lat, lon) in [("A", "Shivaji Nagar", at(0)), ("B", "Hinjawadi", at(1)), ("C", "Swargate", at(2)),
                                  ("D", "Katraj", at(3)), ("E", "Alandi", at(2, 3))]:
        stops[sid] = {"stop_id": sid, "name": name, "lat": lat, "lon": lon}
    east = [list(at(k / 10)) for k in range(31)]
    routes = {
        "10": {"route": "1", "direction_id": 0, "stops": list("ABCD"), "shape": east, "starts": []},
        "11": {"route": "1", "direction_id": 1, "stops": list("DCBA"), "shape": east[::-1], "starts": []},
        "20": {"route": "2", "direction_id": 0, "stops": ["C", "E"], "shape": [list(at(2)), list(at(2, 3))], "starts": []},
    }
    return Network(routes, stops)


@pytest.fixture
def live():
    return Live(make_net())


def drive(live, kms, bus="X", route_id="10", route="1DOWN", step=30, start=NOW):
    for n, km in enumerate(kms):
        lat, lon = at(km)
        live.ingest({"id": bus, "timestamp": start + n * step, "lat": lat, "lon": lon,
                     "route_id": route_id, "route": route})
    return start + (len(kms) - 1) * step


def test_parse_route():
    assert parse_route("42DOWN") == ("42", 0)
    assert parse_route("301MUP") == ("301M", 1)
    assert parse_route("82RING") == ("82RING", None)
    assert parse_route("") == (None, None)


def test_eta_grows_with_distance_and_ignores_passed_stops(live):
    now = drive(live, [1.0, 1.1, 1.2, 1.3, 1.4])
    s = live.state["X"]
    assert live.eta(s, 0, now) is None and live.eta(s, 1, now) is None
    assert 60 < live.eta(s, 2, now) < 200
    assert live.eta(s, 3, now) > live.eta(s, 2, now)


def test_eta_counts_down_while_gps_is_quiet(live):
    now = drive(live, [1.0, 1.1, 1.2])
    s = live.state["X"]
    assert live.eta(s, 3, now) - live.eta(s, 3, now + 60) == pytest.approx(60)


def test_silent_bus_that_should_have_passed_is_not_promised(live):
    now = drive(live, [1.0, 1.4, 1.9])
    assert live.eta(live.state["X"], 2, now + 600) is None


def test_stationary_bus_is_flagged(live):
    drive(live, [1.0, 1.1, 1.2])
    assert live.waiting(live.state["X"]) is None
    drive(live, [1.2] * 7, start=NOW + 90)
    assert live.waiting(live.state["X"]) == "stopped"
    drive(live, [0.0, 0.0], bus="Y")
    assert live.waiting(live.state["Y"]) == "start"


def test_route_is_remembered_when_the_feed_blanks_it(live):
    now = drive(live, [1.0, 1.1])
    drive(live, [1.2], route_id="", route="", start=now + 30)
    v = live.view("X", live.state["X"], now + 30)
    assert (v["route"], v["route_source"]) == ("1", "remembered")


def test_remembered_route_survives_a_restart(live, tmp_path, monkeypatch):
    now = drive(live, [1.0, 1.1])
    live.save(tmp_path / "m.json")
    monkeypatch.setattr("live.time.time", lambda: now + 60)
    fresh = Live(live.net)
    fresh.restore(tmp_path / "m.json")
    drive(fresh, [1.2], route_id="", route="", start=now + 60)
    assert fresh.state["X"]["proj"]["source"] == "remembered"
    (tmp_path / "m.json").write_text("{broken")
    fresh.restore(tmp_path / "m.json")
    assert fresh.saved == {}


def test_unnumbered_bus_is_matched_to_the_road_and_direction_it_drives(live):
    drive(live, [0.2, 0.6, 1.0, 1.4, 1.8], route_id="", route="", step=60)
    live.guess_routes("X", live.state["X"])
    assert live.state["X"]["maybe"] == ["10"]
    drive(live, [1.0] * 6, bus="Parked", route_id="", route="")
    live.guess_routes("Parked", live.state["Parked"])
    assert live.state["Parked"]["maybe"] == []


def test_tidy_names():
    assert tidy("Tcs Maan  Metro /Phata") == "TCS Maan Metro / Phata"
    assert tidy("Hinjawadi Midc") == "Hinjawadi MIDC" and tidy("Mitcon Stop") == "Mitcon Stop"


def test_ring_route_still_shows_on_the_map(live):
    now = drive(live, [1.0], route_id="977", route="82RING")
    v = live.view("X", live.state["X"], now)
    assert v["route"] == "82RING" and v["route_id"] is None


def test_wrong_direction_is_corrected(live):
    drive(live, [2.5 - 0.1 * n for n in range(12)])       # says eastbound, drives west
    pj = live.state["X"]["proj"]
    assert (pj["key"], pj["source"]) == ("11", "direction_corrected")


def test_correction_survives_a_quick_restart(live, tmp_path, monkeypatch):
    now = drive(live, [2.5 - 0.1 * n for n in range(12)])
    live.save(tmp_path / "m.json")
    monkeypatch.setattr("live.time.time", lambda: now + 60)
    fresh = Live(live.net)
    fresh.restore(tmp_path / "m.json")
    drive(fresh, [1.2], start=now + 60)
    assert fresh.state["X"]["proj"]["source"] == "direction_corrected"
    drive(fresh, [1.2], bus="Z", start=now + 60)
    assert fresh.state["Z"]["proj"]["source"] == "feed"


def test_map_rows_are_small_and_skip_silent_buses(live):
    now = drive(live, [1.0, 1.1])
    assert live.map_rows(now) == [["X", 18.5, round(at(1.1)[1], 5), 0, "1", "10", 90, [], ""]]
    assert live.map_rows(now + 1000) == []


def test_correction_is_dropped_when_the_bus_turns_round(live):
    now = drive(live, [2.5 - 0.1 * n for n in range(26)])     # says eastbound, drives west to the end
    pj = live.state["X"]["proj"]
    assert (pj["key"], pj["source"]) == ("10", "feed")
    drive(live, [0.1 * n for n in range(1, 12)], start=now + 30)  # now really eastbound
    pj = live.state["X"]["proj"]
    assert (pj["key"], pj["source"]) == ("10", "feed")


def test_correction_is_undone_if_the_bus_reverses_midway(live):
    now = drive(live, [2.5 - 0.1 * n for n in range(12)])
    assert live.state["X"]["proj"]["key"] == "11"
    drive(live, [1.4 + 0.1 * n for n in range(1, 9)], start=now + 30)
    pj = live.state["X"]["proj"]
    assert (pj["key"], pj["source"]) == ("10", "feed")


def test_gps_jump_is_rejected(live):
    drive(live, [1.0, 1.1, 30.0, 1.2])
    s = live.state["X"]
    assert s["rejected"] == 1 and len(s["hist"]) == 3


def test_search_handles_typos_spacing_and_prefixes(live):
    first = lambda q: live.net.search_stops(q)[0]["name"]
    assert first("swar") == "Swargate"
    assert first("shivajinagar") == "Shivaji Nagar"
    assert first("hinjewadi") == "Hinjawadi"
    assert live.net.search_stops("zzzz") == []
    assert [r["route_id"] for r in live.net.search_routes("1")] == ["10", "11"]


def test_plan_direct_and_with_a_change(live):
    now = drive(live, [-0.0, 0.02, 0.3], bus="X")
    p = Planner(live.net, live)
    direct = p.plan(at(1), at(3), now)[0]
    assert direct["changes"] == 0 and direct["steps"][1]["route"] == "1"
    assert direct["steps"][1]["bus_id"] == "X"
    lat, lon = at(2)
    live.ingest({"id": "Y", "timestamp": now, "lat": lat, "lon": lon, "route_id": "20", "route": "2DOWN"})
    change = p.plan(at(1), at(2, 3), now, walk_m=300)[0]
    assert [s["route"] for s in change["steps"] if s["type"] == "bus"] == ["1", "2"]


def test_plan_never_rides_backwards(live):
    now = drive(live, [0.5, 0.6])
    for o in Planner(live.net, live).plan(at(3), at(0), now):
        assert all(s["route_id"] == "11" for s in o["steps"] if s["type"] == "bus")


def test_crowd_reports_expire_and_are_rate_limited():
    c = Crowd(":memory:")
    assert c.report("X", "10", "packed", "phone-one", NOW)
    assert not c.report("X", "10", "seats", "phone-one", NOW + 5)
    assert c.level("X", NOW + 10)["level"] == "packed"
    assert c.report("X", "10", "seats", "phone-one", NOW + 60)      # same rider changes their mind
    assert c.level("X", NOW + 61) == {"level": "seats", "reports": 1, "age_s": 1}
    assert c.level("X", NOW + 60 + FRESH_S + 1) is None


# ---------------- buses the feed leaves blank ----------------
def blank_bus(live, kms, **k):
    return drive(live, kms, route_id="", route="", **k)


def test_blank_bus_is_named_only_if_road_and_past_agree():
    habits = Habits(":memory:")
    live = Live(make_net(), habits)
    blank_bus(live, [0.2 + k / 10 for k in range(20)])
    s = live.state["X"]
    live.guess_routes("X", s)
    assert s["likely"] is None and s["maybe"] == ["10"]         # the road alone is only a "maybe"
    habits.note([("X", "2")])
    live.guess_routes("X", s)
    assert s["likely"] is None                                  # it ran another route before
    habits.note([("X", "1")])
    live.guess_routes("X", s)
    assert s["likely"] == "1" and s["maybe"] == ["10"]
    row = live.map_rows(s["hist"][-1]["ts"])[0]
    assert row[4] is None and row[8] == "~1" and not live.by_route()     # shown as a guess, never in arrivals


def test_turning_round_does_not_spoil_the_guess():
    live = Live(make_net())
    blank_bus(live, [k / 10 for k in range(28)] + [2.7 - k / 10 for k in range(1, 20)])
    live.guess_routes("X", live.state["X"])
    assert live.state["X"]["maybe"] == ["11"]


def test_parked_at_a_depot():
    live = Live(make_net(), depots=[("Katraj", *at(3))])
    now = blank_bus(live, [3.0] * 25)                           # 12 minutes
    assert live.parked(live.state["X"]) == {"place": "Katraj", "minutes": 12}
    assert live.map_rows(now)[0][8] == "P"
    drive(live, [3.0] * 25, bus="Y")                            # has a route: waiting, not parked
    assert live.parked(live.state["Y"]) is None
    blank_bus(live, [1.0] * 25, bus="Z")                        # not at a depot: could be traffic or a break
    assert live.parked(live.state["Z"]) is None
    blank_bus(live, [3.0] * 25 + [2.5, 2.0], bus="W")           # drove off again
    assert live.parked(live.state["W"]) is None


def test_parked_time_survives_a_restart(tmp_path):
    a = Live(make_net(), depots=[("Katraj", *at(3))])
    now = blank_bus(a, [3.0] * 25, start=time.time() - 720)
    a.save(tmp_path / "r.json")
    b = Live(make_net(), depots=[("Katraj", *at(3))])
    b.restore(tmp_path / "r.json")
    blank_bus(b, [3.0], start=now + 30)
    assert b.parked(b.state["X"])["place"] == "Katraj"


def test_habits_are_kept_and_expire(tmp_path):
    h = Habits(tmp_path / "h.db")
    h.note([("X", "35")])
    h.db.close()
    again = Habits(tmp_path / "h.db")
    assert again.routes("X") == {"35"} and again.routes("X", time.time() + 40 * 86400) == set()


def test_similar_buses_help_to_pick_between_routes():
    net = make_net()
    net.routes["30"] = {**net.routes["10"], "route": "3"}       # route 3 shares all of route 1's road
    for i, sid in enumerate("ABCD"):
        net.at_stop[sid].append(("30", i))
    habits = Habits(":memory:")
    habits.note([(f"MH12RN90{n}", "3") for n in range(10, 20)] + [("MH14XX0001", "1")])
    live = Live(net, habits)
    blank_bus(live, [0.2 + k / 10 for k in range(20)], bus="MH12RN9021")
    s = live.state["MH12RN9021"]
    live.guess_routes("MH12RN9021", s)
    assert s["maybe"] == ["30", "10"] and s["guess"] == "3" and s["likely"] is None
    assert live.map_rows(s["hist"][-1]["ts"])[0][8] == "?3" and not live.by_route()
