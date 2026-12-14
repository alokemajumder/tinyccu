"""Build public/data/airport.json from raw OSM extracts in data/osm/*.osm.

Raw extracts come from the OSM API (scripts/fetch_osm.sh downloads them). Output is in local
metres around the aerodrome reference point: x east, y south (screen orientation).

Run: uv run --no-project python scripts/build_airport.py
"""

import glob
import json
import math
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ORIGIN = (22.65389, 88.44667)  # VECC ARP, AAI eAIP AD 2.2 (223914N 0882648E)
M_PER_DEG_LAT = 110_574.0
M_PER_DEG_LON = 111_320.0 * math.cos(math.radians(ORIGIN[0]))

# Detail falls off with distance from the airfield: buildings beyond this are dropped.
BUILDING_RADIUS_M = 2600
WATER_RADIUS_M = 3400
ROAD_RADIUS_M = 3600


def dms(s):
    """'223914.5N' / '22 39 14.5' / '0882648E' -> decimal degrees."""
    s = s.strip().upper().rstrip("NE")
    if " " in s:
        d, m, sec = (float(x) for x in s.split())
    else:
        whole, _, frac = s.partition(".")
        if len(whole) == 6:
            d, m, sec = float(whole[:2]), float(whole[2:4]), float(whole[4:] + "." + (frac or "0"))
        else:
            d, m, sec = float(whole[:3]), float(whole[3:5]), float(whole[5:] + "." + (frac or "0"))
    return d + m / 60 + sec / 3600


def pdms(lat, lon):
    return project(dms(lat), dms(lon))


# AAI eAIP India AD 2 VECC (AIRAC 09-2026), AD 2.12-2.14 and AD 2.10. True bearing 006.2/186.2.
AIP_RUNWAYS = [
    {
        "ref": "01R/19L", "width": 45, "length": 3633, "main": True,
        # Physical ends (south, north), then thresholds. 19L is displaced 426 m.
        "ends": [("223831.95N", "0882646.76E"), ("224029.36N", "0882700.51E")],
        "thr": {"01R": ("223831.95N", "0882646.76E"), "19L": ("224015.57N", "0882658.89E")},
        "ils": {"01R": "CAT III", "19L": "CAT III"},
    },
    {
        "ref": "01L/19R", "width": 45, "length": 3271, "main": False,
        "ends": [("223810.79N", "0882636.78E"), ("223956.50N", "0882649.16E")],
        "thr": {"01L": ("223824.95N", "0882638.43E"), "19R": ("223953.65N", "0882648.82E")},
        "ils": {"19R": "ILS", "01L": "RNP"},
    },
]
AIP_MOSQUE = ("224004.9N", "0882649.3E")  # AD 2.10 obstacle: mosque, 34 ft (Bankra / Gouripur mosque)

# AD 2 VECC parking chart annex: taxiway widths (m).
AIP_TWY_WIDTH = {"A": 23, "A1": 23, "B": 23, "B1": 23, "B2": 23, "C": 23, "D": 23, "E": 28, "F": 23, "F1": 23,
                 "F2": 23, "G": 15, "H": 25, "H1": 25, "J": 25, "J1": 25, "K": 23, "L": 23, "L1": 23, "M": 15,
                 "N": 23, "N1": 15, "N2": 23, "N3": 15, "N4": 23, "P": 23, "Q1": 23, "Q2": 23, "R": 23, "R1": 23}


def aip_stands():
    out = []
    for line in (ROOT / "data/aip/vecc_stands.tsv").read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        ref, lat, lon, elev, typ, status = line.split("\t")
        x, y = project(dms(lat), dms(lon))
        out.append({"ref": ref.lstrip("0") if ref[:1] == "0" else ref, "at": [x, y], "max": typ,
                    "pushback": status == "PUSH BACK"})
    return out


def project(lat, lon):
    return (
        round((lon - ORIGIN[1]) * M_PER_DEG_LON, 1),
        round(-(lat - ORIGIN[0]) * M_PER_DEG_LAT, 1),
    )


def load():
    nodes, ntags, ways, rels = {}, {}, {}, {}
    for f in sorted(glob.glob(str(ROOT / "data/osm/*.osm"))):
        for _, el in ET.iterparse(f):
            if el.tag == "node":
                nid = el.get("id")
                nodes[nid] = project(float(el.get("lat")), float(el.get("lon")))
                t = {c.get("k"): c.get("v") for c in el if c.tag == "tag"}
                if t:
                    ntags[nid] = t
                el.clear()
            elif el.tag == "way":
                ways[el.get("id")] = {
                    "nds": [c.get("ref") for c in el if c.tag == "nd"],
                    "tags": {c.get("k"): c.get("v") for c in el if c.tag == "tag"},
                }
                el.clear()
            elif el.tag == "relation":
                rels[el.get("id")] = {
                    "members": [
                        (c.get("type"), c.get("ref"), c.get("role"))
                        for c in el
                        if c.tag == "member"
                    ],
                    "tags": {c.get("k"): c.get("v") for c in el if c.tag == "tag"},
                }
                el.clear()
    return nodes, ntags, ways, rels


def simplify(pts, tol):
    """Ramer-Douglas-Peucker."""
    if len(pts) < 3 or tol <= 0:
        return pts
    (x1, y1), (x2, y2) = pts[0], pts[-1]
    dx, dy = x2 - x1, y2 - y1
    norm = math.hypot(dx, dy) or 1e-9
    best, idx = 0.0, 0
    for i in range(1, len(pts) - 1):
        x, y = pts[i]
        d = abs(dy * x - dx * y + x2 * y1 - y2 * x1) / norm
        if d > best:
            best, idx = d, i
    if best <= tol:
        return [pts[0], pts[-1]]
    return simplify(pts[: idx + 1], tol)[:-1] + simplify(pts[idx:], tol)


def coords(way, nodes, tol=0.0):
    pts = [nodes[n] for n in way["nds"] if n in nodes]
    if len(pts) > 3 and pts[0] == pts[-1] and tol > 0:
        # A closed ring: split at the vertex farthest from the start so RDP has a real baseline.
        far = max(range(len(pts)), key=lambda i: math.dist(pts[0], pts[i]))
        pts = simplify(pts[: far + 1], tol)[:-1] + simplify(pts[far:], tol)
    else:
        pts = simplify(pts, tol)
    return [list(p) for p in pts]


def centroid(pts):
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return (sum(xs) / len(xs), sum(ys) / len(ys))


def dist0(p):
    return math.hypot(p[0], p[1])


def height_of(tags, default):
    h = tags.get("height") or tags.get("building:height")
    if h:
        m = re.match(r"[\d.]+", h)
        if m:
            return round(float(m.group()), 1)
    lv = tags.get("building:levels")
    if lv:
        m = re.match(r"[\d.]+", lv)
        if m:
            return round(float(m.group()) * 3.2 + 1, 1)
    return default


def stand_ref(raw):
    """'Bay 44AB' / 'Ba y23' / '16' -> '44AB' / '23' / '16'."""
    if not raw:
        return ""
    return re.sub(r"(?i)^\s*b\s*a\s*y\s*", "", raw).strip()


def bearing(a, b):
    # 0 = north, clockwise; y axis points south.
    return (math.degrees(math.atan2(b[0] - a[0], -(b[1] - a[1]))) + 360) % 360


def xplane(path):
    """Parse an X-Plane apt.dat (1100 format): taxi network (1201/1202), service roads (1206), signs (20)."""
    if not path.exists():
        return {}
    nodes, edges, roads, signs = {}, [], [], []
    for line in path.read_text(errors="replace").splitlines():
        f = line.split()
        if not f:
            continue
        code = f[0]
        if code == "1201":
            nodes[f[4]] = [round(v, 1) for v in project(float(f[1]), float(f[2]))]
        elif code == "1202":
            kind = f[4]  # "runway" or "taxiway_<ICAO width class>"
            name = " ".join(f[5:]) if len(f) > 5 else ""
            edges.append([f[1], f[2], name, "runway" if kind == "runway" else "taxiway"])
        elif code == "1206":
            roads.append([f[1], f[2]])
        elif code == "20":
            # Sign text: {@Y} direction (yellow), {@L} location (black/yellow), {@R} mandatory (red),
            # {@B} distance remaining. Keep it as [style, text] parts.
            text = " ".join(f[6:])
            parts, style = [], "L"
            for chunk in re.split(r"(\{@[A-Z]\})", text):
                m = re.fullmatch(r"\{@([A-Z])\}", chunk)
                if m:
                    style = m.group(1)
                elif chunk:
                    parts.append([style, re.sub(r"\{[^}]*\}", "", chunk)])
            signs.append({"at": [round(v, 1) for v in project(float(f[1]), float(f[2]))], "hdg": round(float(f[3]), 1), "parts": parts})
    ids = {k: i for i, k in enumerate(nodes)}
    net_edges = [[ids[a], ids[b], name, kind] for a, b, name, kind in edges if a in ids and b in ids]
    service = [[nodes[a], nodes[b]] for a, b in roads if a in nodes and b in nodes]
    print(f"x-plane: {len(nodes)} nodes, {len(net_edges)} edges, {len(signs)} signs, {len(service)} service-road segments", file=sys.stderr)
    return {"taxinet": {"nodes": list(nodes.values()), "edges": net_edges}, "signs": signs, "serviceRoads": service}


def main():
    nodes, ntags, ways, rels = load()
    out = {
        "origin": {"lat": ORIGIN[0], "lon": ORIGIN[1]},
        "attribution": "© OpenStreetMap contributors (ODbL)",
        "boundary": [],
        "runways": [],
        "stopways": [],
        "taxiways": [],
        "aprons": [],
        "terminals": [],
        "hangars": [],
        "buildings": [],
        "jetBridges": [],
        "stands": [],
        "holds": [],
        "thresholds": [],
        "lights": [],
        "tower": None,
        "windsocks": [],
        "water": [],
        "green": [],
        "roads": [],
        "rail": [],
        "stations": [],
    }

    # Aerodrome boundary: a way or a multipolygon's outer rings.
    for w in ways.values():
        if w["tags"].get("aeroway") == "aerodrome":
            out["boundary"].append(coords(w, nodes, 2))
    for r in rels.values():
        if r["tags"].get("aeroway") == "aerodrome":
            for typ, ref, role in r["members"]:
                if typ == "way" and role in ("outer", "") and ref in ways:
                    out["boundary"].append(coords(ways[ref], nodes, 2))

    for wid, w in ways.items():
        t = w["tags"]
        a = t.get("aeroway")
        if a == "runway":
            line = coords(w, nodes)
            closed = len(line) > 3 and line[0] == line[-1]
            if closed:
                continue  # area runways duplicate the centreline
            out["runways"].append(
                {"ref": t.get("ref", ""), "width": float(t.get("width", 45)), "line": line,
                 "surface": t.get("surface", "asphalt")}
            )
        elif a == "stopway":
            out["stopways"].append({"width": 45, "line": coords(w, nodes)})
        elif a == "taxiway":
            out["taxiways"].append(
                {"ref": t.get("ref", ""), "width": float(re.match(r"[\d.]+", t.get("width", "23")).group()),
                 "line": coords(w, nodes, 0.3)}
            )
        elif a == "apron":
            out["aprons"].append({"name": t.get("name", ""), "poly": coords(w, nodes, 0.5)})
        elif a == "terminal":
            out["terminals"].append(
                {"name": t.get("name", ""), "h": height_of(t, 24), "poly": coords(w, nodes, 0.5)}
            )
        elif a == "hangar":
            out["hangars"].append({"h": height_of(t, 18), "poly": coords(w, nodes, 0.5)})
        elif a == "jet_bridge":
            out["jetBridges"].append({"line": coords(w, nodes)})
        elif a == "parking_position":
            line = coords(w, nodes)
            if len(line) >= 2:
                out["stands"].append(
                    {"ref": stand_ref(t.get("ref", "")), "line": line,
                     "heading": round(bearing(line[-2], line[-1]), 1), "_way": True}
                )
        elif t.get("building") and a not in ("terminal", "hangar"):
            pts = coords(w, nodes, 0.6)
            if len(pts) < 4:
                continue
            c = centroid(pts)
            if dist0(c) > BUILDING_RADIUS_M:
                continue
            out["buildings"].append({"h": height_of(t, 7 if t.get("building") in ("house", "residential", "yes") else 9),
                                     "poly": pts})
        elif t.get("natural") == "water" or t.get("water") or t.get("landuse") in ("reservoir", "basin"):
            pts = coords(w, nodes, 1)
            if len(pts) >= 4 and dist0(centroid(pts)) < WATER_RADIUS_M:
                out["water"].append(pts)
        elif t.get("landuse") in ("grass", "meadow", "recreation_ground") or t.get("leisure") in ("park", "golf_course", "pitch") or t.get("natural") in ("wood", "scrub", "grassland"):
            pts = coords(w, nodes, 1)
            if len(pts) >= 4 and dist0(centroid(pts)) < WATER_RADIUS_M:
                out["green"].append({"kind": t.get("leisure") or t.get("landuse") or t.get("natural"), "poly": pts})
        elif t.get("highway") in ("motorway", "trunk", "primary", "secondary", "tertiary",
                                  "motorway_link", "trunk_link", "primary_link", "residential", "service", "unclassified"):
            pts = coords(w, nodes, 1)
            if pts and min(dist0(p) for p in pts) < ROAD_RADIUS_M:
                if t["highway"] in ("residential", "service", "unclassified") and min(dist0(p) for p in pts) > 1800:
                    continue
                out["roads"].append({"cls": t["highway"].replace("_link", ""), "name": t.get("name", ""),
                                     "bridge": t.get("bridge") == "yes", "line": pts})
        elif t.get("railway") in ("rail", "subway", "light_rail", "construction"):
            pts = coords(w, nodes, 1)
            if pts and min(dist0(p) for p in pts) < ROAD_RADIUS_M:
                out["rail"].append({"kind": t.get("railway"), "name": t.get("name", ""),
                                    "colour": t.get("colour", ""), "line": pts})

    have = {s["ref"] for s in out["stands"] if s["ref"]}
    for nid, t in ntags.items():
        a = t.get("aeroway")
        p = list(nodes[nid])
        if a in ("parking_position", "gate"):
            ref = stand_ref(t.get("ref", ""))
            if a == "parking_position" and ref and ref not in have:
                out["stands"].append({"ref": ref, "at": p})
                have.add(ref)
        elif a == "holding_position":
            out["holds"].append({"at": p, "ref": t.get("ref", "")})
        elif a == "threshold":
            out["thresholds"].append({"at": p, "ref": t.get("ref", "")})
        elif a == "navigationaid":
            out["lights"].append({"at": p, "kind": t.get("navigationaid", "")})
        elif a == "tower":
            out["tower"] = {"at": p, "h": height_of(t, 45)}
        elif a == "windsock":
            out["windsocks"].append(p)
        if t.get("railway") == "station" or (t.get("public_transport") == "station" and t.get("train") == "yes") or t.get("station") == "subway":
            if dist0(p) < ROAD_RADIUS_M:
                out["stations"].append({"name": t.get("name", ""), "at": p,
                                        "kind": "metro" if t.get("station") == "subway" or t.get("subway") == "yes" else "rail"})

    # Name unlabelled stand ways from the nearest bay node.
    named = [s for s in out["stands"] if "at" in s]
    for s in out["stands"]:
        if s.get("_way") and not s["ref"] and named:
            end = s["line"][-1]
            near = min(named, key=lambda n: math.dist(n["at"], end))
            if math.dist(near["at"], end) < 45:
                s["ref"] = near["ref"]
        s.pop("_way", None)

    # ---- AIP overrides: the eAIP is the authority for runways, thresholds and stands. ----
    out["runways"] = []
    out["thresholds"] = []
    for r in AIP_RUNWAYS:
        a, b = (list(pdms(*e)) for e in r["ends"])
        out["runways"].append({"ref": r["ref"], "width": r["width"], "length": r["length"], "main": r["main"],
                               "line": [a, b], "heading": round(bearing(a, b), 1)})
        for end, c in r["thr"].items():
            out["thresholds"].append({"ref": end, "at": list(pdms(*c)), "ils": r["ils"].get(end, "")})
    out["stopways"] = []
    out["mosque"] = list(pdms(*AIP_MOSQUE))

    # Stands: AIP positions; heading from the matching OSM stand line where one is near, else
    # "nose toward the nearest terminal/apron edge" is decided by the client.
    osm_lines = [s for s in out["stands"] if "line" in s]
    stands = []
    for st in aip_stands():
        near = min(osm_lines, key=lambda s: math.dist(s["line"][-1], st["at"]), default=None)
        if near and math.dist(near["line"][-1], st["at"]) < 30:
            st["heading"] = near["heading"]
            st["lead"] = near["line"]
        stands.append(st)
    # Stands without a matching OSM line: nose-in stands face away from their taxilane, and the
    # taxilane point is where the lead-in starts.
    segs = [(a, b) for t in out["taxiways"] for a, b in zip(t["line"], t["line"][1:])]
    def nearest_on_taxiway(p):
        best, bp = 1e18, None
        for a, b in segs:
            dx, dy = b[0] - a[0], b[1] - a[1]
            L = dx * dx + dy * dy or 1e-9
            t = max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L))
            q = (a[0] + t * dx, a[1] + t * dy)
            d = math.dist(p, q)
            if d < best:
                best, bp = d, q
        return best, bp
    for st in stands:
        d, q = nearest_on_taxiway(st["at"])
        if q is None:
            continue
        if "lead" not in st:
            st["lead"] = [[round(q[0], 1), round(q[1], 1)], st["at"]]
        if "heading" not in st and d > 5:
            st["heading"] = round(bearing(q, st["at"]), 1)
    out["stands"] = stands

    for t in out["taxiways"]:
        if t["ref"] in AIP_TWY_WIDTH:
            t["width"] = AIP_TWY_WIDTH[t["ref"]]

    # X-Plane Scenery Gateway (GPL): the taxi network with taxiway names, signs and service roads,
    # which OpenStreetMap lacks at CCU. data/xplane/VECC.dat is scenery pack 103669.
    xp = xplane(ROOT / "data/xplane/VECC.dat")
    out.update(xp)

    out["buildings"].sort(key=lambda b: -b["h"])
    path = ROOT / "public/data/airport.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(out, separators=(",", ":")))
    summary = {k: (len(v) if isinstance(v, list) else bool(v)) for k, v in out.items() if k not in ("origin", "attribution")}
    print(path, f"{path.stat().st_size/1e6:.2f} MB", summary, file=sys.stderr)


if __name__ == "__main__":
    main()
