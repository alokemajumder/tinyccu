"""Build public/data/replay.json: a recorded stretch of CCU traffic from adsb.lol's open archive.

adsb.lol publishes the whole sky once a day as readsb traces (ODbL 1.0):
https://www.adsb.lol/docs/open-data/historical. A day is ~3 GB, so this streams the release
straight through and keeps only aircraft that came within RADIUS_KM of Kolkata airport; the
whole day never lands on disk.

    curl -sL <...tar.aa> <...tar.ab> | uv run --with orjson python scripts/build_replay.py extract day.json
    uv run python scripts/build_replay.py pick day.json public/data/replay.json

`extract` writes every nearby point of the day; `pick` chooses the busiest window and writes the
compact file the site plays when CCU is quiet or the live feeds are down.
"""

import gzip
import json
import math
import sys
import tarfile
from datetime import datetime, timedelta, timezone

ARP = (22.65389, 88.44667)  # VECC, AAI eAIP AD 2.2
RADIUS_KM = 75
WINDOW_S = 2 * 3600  # length of the recording
IST = timezone(timedelta(hours=5, minutes=30))

try:
    import orjson

    loads = orjson.loads
except ImportError:  # slower, same result
    loads = json.loads


def dist_km(lat, lon):
    dy = (lat - ARP[0]) * 111.32
    dx = (lon - ARP[1]) * 111.32 * math.cos(math.radians(ARP[0]))
    return math.hypot(dx, dy)


def extract(out_path):
    lat0, lat1 = ARP[0] - RADIUS_KM / 111.32, ARP[0] + RADIUS_KM / 111.32
    dlon = RADIUS_KM / (111.32 * math.cos(math.radians(ARP[0])))
    lon0, lon1 = ARP[1] - dlon, ARP[1] + dlon
    keep, seen = {}, 0
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as tar:
        for m in tar:
            if not m.isfile() or "trace_full_" not in m.name:
                continue
            raw = tar.extractfile(m).read()
            seen += 1
            if seen % 20000 == 0:
                print(f"  {seen} aircraft read, {len(keep)} near CCU", file=sys.stderr, flush=True)
            if raw[:2] == b"\x1f\x8b":
                raw = gzip.decompress(raw)
            try:
                d = loads(raw)
            except Exception:
                continue
            t0 = d.get("timestamp") or 0
            pts, flight, squawk, category = [], None, None, None
            for p in d.get("trace") or []:
                lat, lon = p[1], p[2]
                if lat is None or lon is None or not (lat0 <= lat <= lat1 and lon0 <= lon <= lon1):
                    continue
                if dist_km(lat, lon) > RADIUS_KM:
                    continue
                info = p[8] if len(p) > 8 and isinstance(p[8], dict) else None
                if info:
                    flight = (info.get("flight") or flight or "").strip() or flight
                    squawk = info.get("squawk") or squawk
                    category = info.get("category") or category
                alt = p[3]
                pts.append(
                    [
                        round(t0 + p[0], 1),
                        round(lat, 5),
                        round(lon, 5),
                        "ground" if alt == "ground" else (None if alt is None else int(alt)),
                        None if p[4] is None else round(p[4]),
                        None if p[5] is None else round(p[5]),
                        None if len(p) <= 7 or p[7] is None else int(p[7]),
                        flight,
                    ]
                )
            if pts:
                keep[d.get("icao")] = {
                    "r": d.get("r"),
                    "t": d.get("t"),
                    "desc": d.get("desc"),
                    "category": category,
                    "squawk": squawk,
                    "p": pts,
                }
    print(f"done: {seen} aircraft read, {len(keep)} came within {RADIUS_KM} km", file=sys.stderr)
    with open(out_path, "w") as f:
        json.dump(keep, f)


def pick(day_path, out_path):
    day = json.load(open(day_path))
    # Busiest window: most distinct aircraft on the ground at CCU or below 4,000 ft within 15 km.
    events = []
    for hex_, a in day.items():
        for p in a["p"]:
            near = dist_km(p[1], p[2]) < 15 and (p[3] == "ground" or (p[3] is not None and p[3] < 4000))
            if near:
                events.append((p[0], hex_))
    events.sort()
    best, best_t = -1, events[0][0] if events else 0
    step = 300
    t = events[0][0] if events else 0
    end = events[-1][0] if events else 0
    while t + WINDOW_S <= end:
        n = len({h for (et, h) in events if t <= et < t + WINDOW_S})
        if n > best:
            best, best_t = n, t
        t += step
    start, stop = best_t, best_t + WINDOW_S
    out = {}
    for hex_, a in day.items():
        pts = [p for p in a["p"] if start <= p[0] < stop]
        if not pts:
            continue
        # Relative seconds, and drop the per-point callsign unless it changes.
        rel, last = [], None
        for p in pts:
            q = [round(p[0] - start, 1), p[1], p[2], p[3], p[4], p[5], p[6]]
            if p[7] != last:
                q.append(p[7])
                last = p[7]
            rel.append(q)
        out[hex_] = {k: v for k, v in a.items() if k != "p" and v} | {"p": rel}
    s = datetime.fromtimestamp(start, IST)
    doc = {
        "source": "adsb.lol open data (ODbL 1.0), https://www.adsb.lol/docs/open-data/historical",
        "start": int(start * 1000),
        "duration": WINDOW_S * 1000,
        "label": s.strftime("%a %-d %b %Y, %H:%M") + "–" + (s + timedelta(seconds=WINDOW_S)).strftime("%H:%M IST"),
        "aircraft": out,
    }
    with open(out_path, "w") as f:
        json.dump(doc, f, separators=(",", ":"))
    print(f"window {doc['label']}: {best} aircraft at the airport, {len(out)} in range", file=sys.stderr)


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "extract":
        extract(sys.argv[2])
    elif cmd == "pick":
        pick(sys.argv[2], sys.argv[3])
    else:
        sys.exit(__doc__)
