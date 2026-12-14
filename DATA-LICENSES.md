# Data licences

The code in this repository is MIT-licensed (see `LICENSE`). The data it uses is not:
each source keeps its own terms, and some are **non-commercial only**. Tiny CCU is a
non-commercial project; if you fork it for commercial use, you must replace or license
these sources yourself.

| Data | Source | Terms |
|---|---|---|
| Map geometry (`public/data/airport.json`) | © OpenStreetMap contributors | ODbL 1.0: attribute, share derived databases alike |
| Runways, thresholds, stands (`data/aip/`) | AAI eAIP India, AD 2 VECC | Public aeronautical information; not for navigation |
| Ground imagery (`public/data/ground.webp`, built by `scripts/build_ground.py`) | Copernicus Sentinel-2 L2A true-colour image, 28 Jan 2026, tile 45QXF | Copernicus data licence: free and open; credit "Contains modified Copernicus Sentinel data 2026" |
| Taxi network, taxiway names, signs, service roads (`data/xplane/VECC.dat` → `airport.json`) | X-Plane Scenery Gateway, VECC scenery 103669 by SkyChek | GPL v2 or later: the converted data in `airport.json` stays GPL |
| Routes (`src/routes.json`) | VRS standing data | CC0 |
| Routes for callsigns missing from the bundled table | adsbdb.com public API (free, no key) | Looked up one callsign at a time, at most one a second, remembered for a day; credited on the Sources page |
| Aircraft photos (flight card) | Planespotters.net public photo API | Shown as thumbnails linked to the photo page, with the photographer's name; copyright stays with each photographer |
| Live aircraft | adsb.lol | ODbL; attribution required |
| Live aircraft | FlyItalyADSB | CC BY-SA 4.0; attribution required; API key |
| Live aircraft | adsb.fi | Non-commercial use only; attribution required |
| Live aircraft | The OpenSky Network | Non-commercial / research use; attribution required |
| Schedules (optional keys) | AirLabs, SerpApi, aviationstack | Their free-tier terms; keys are the operator's own |
| Weather | aviationweather.gov (NOAA), Open-Meteo | US public domain; Open-Meteo CC BY 4.0 |

Not affiliated with the Airports Authority of India, any airline or any data provider.
Not for navigation or operational use.
