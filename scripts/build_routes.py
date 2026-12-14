"""Build public/data/routes.json from Virtual Radar Server standing data (CC0).

  git clone --depth 1 --filter=blob:none --sparse https://github.com/vradarserver/standing-data.git data/vrs
  (cd data/vrs && git sparse-checkout set routes airports airlines)
  uv run --no-project python scripts/build_routes.py data/vrs

Keeps only callsigns whose route touches VECC, plus the airports and airlines they mention.
Routes are schedule-derived guesses: right most days, wrong on some.
"""

import csv
import glob
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOME = "VECC"


def rows(path):
    with open(path, encoding="utf-8-sig", newline="") as f:
        yield from csv.DictReader(f)


def main(vrs: str):
    routes, airports_used, airlines_used = {}, set(), set()
    for f in glob.glob(f"{vrs}/routes/schema-01/**/*.csv", recursive=True):
        for r in rows(f):
            codes = r["AirportCodes"].split("-")
            if HOME not in codes:
                continue
            routes[r["Callsign"]] = r["AirportCodes"]
            airports_used.update(codes)
            airlines_used.add(r["AirlineCode"] or r["Code"])

    airports = {}
    for f in glob.glob(f"{vrs}/airports/schema-01/**/*.csv", recursive=True):
        for a in rows(f):
            icao = a.get("ICAO") or a["Code"]
            if icao in airports_used:
                airports[icao] = [a.get("IATA", ""), a["Name"], a.get("Location", ""), a.get("CountryISO2", "")]

    airlines = {}
    for a in rows(f"{vrs}/airlines/schema-01/airlines.csv"):
        icao = a.get("ICAO") or a.get("Code")
        if icao in airlines_used:
            airlines[icao] = [a.get("IATA", ""), a.get("Name", "")]

    out = {
        "source": "Virtual Radar Server standing data (CC0), https://github.com/vradarserver/standing-data",
        "routes": dict(sorted(routes.items())),
        "airports": airports,
        "airlines": airlines,
    }
    path = ROOT / "src/routes.json"
    path.write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False))
    print(path, len(routes), "routes,", len(airports), "airports,", len(airlines), "airlines", file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else str(ROOT / "data/vrs"))
