# Tiny CCU

**A live, miniature Kolkata airport in your browser.** Every aircraft you see is real: taxiing, lining up, landing and parked at Netaji Subhas Chandra Bose International Airport (CCU / VECC), drawn over satellite imagery and updated every few seconds.

**[tinyccu.com](https://tinyccu.com)**

![Tiny CCU by day: both runways, the terminal and aircraft over satellite imagery of Kolkata](docs/day.jpg)
![Tiny CCU at night: green taxiway centrelines, runway edge lights and apron floodlights](docs/night.jpg)

Tiny CCU is a non-commercial, open-source project in the spirit of [Tiny SFO](https://tinysfo.com) and [Tiny BLR](https://tiny-blr.notacp.workers.dev/). It is built by volunteers and is not affiliated with the Airports Authority of India or any airline. **Not for navigation.**

## Features

- **Live traffic** from community ADS-B networks, shown a few seconds behind real time so movement is smooth, never jumpy.
- **The real airfield**: runways and stands from the AAI eAIP, taxiways, aprons and buildings from OpenStreetMap, taxiway names, signs and the taxi network from the X-Plane Scenery Gateway, on a Copernicus Sentinel-2 satellite image.
- **Tap any aircraft** to follow it and zoom right in. The flight card says what it is doing in plain words ("Taxiing to runway 01R via F1, A and D", "On final for runway 19L · 4.2 km out") with the route, aircraft model and tail number.
- **Planned taxi routes** drawn along the real taxiway network.
- **Day, dusk and night**, following the sun over Kolkata: shadows move, and at night the taxiway centrelines, runway edges and apron floodlights come on. Live weather (METAR) adds mist and rain.
- **Flight board, logbook and split-flap ticker** for arrivals, departures and what is on the ground.
- **Fast on phones**: no framework, no build step, a single canvas renderer that never blocks a frame.
- A **retro blocky style** is one URL away: [`?style=retro`](https://tinyccu.com/?style=retro).

## How it works

```
Browser (public/)                Cloudflare Worker (src/worker.ts)
┌──────────────────────┐  /api/live  ┌───────────────────────────────┐
│ app.js: canvas map,  │ ──────────▶ │ Radar (one Durable Object)    │
│ interpolation, cards │  /api/weather│  polls ADS-B sources in turn, │
│ airport.json, ground │ ◀────────── │  keeps parked aircraft, caches │
└──────────────────────┘             └───────────────────────────────┘
```

- **One poller for everyone.** A single Durable Object asks the upstream feeds for aircraft near CCU and every visitor reads its cached snapshot, so traffic to the data providers stays flat however many people are watching. Each source has a minimum interval and backs off on errors and rate limits.
- **Static map data.** `public/data/airport.json` and `ground.webp` are built ahead of time by the scripts in `scripts/` and served as static assets.
- **Rendering.** The map is drawn once into an off-screen canvas, in small time slices so it never stalls a frame, and moved with CSS while you pan and zoom. Aircraft, labels and effects are drawn every frame on a separate canvas.

### API

| Endpoint | What it returns |
|---|---|
| `GET /api/live` | Aircraft near CCU, with route guesses, phase and parked aircraft |
| `GET /api/weather` | Current METAR and conditions |
| `GET /api/board` | Live departures/arrivals board, when a schedule source is configured |
| `GET /api/health` | Source status, poll counts and errors |

## Running it locally

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
git clone https://github.com/alokemajumder/tinyccu.git
cd tinyccu
npm install
npm run types   # generate Cloudflare type definitions
npm run dev     # http://localhost:8787
```

Live data works out of the box: adsb.lol needs no key. Handy URL parameters while developing:

| Parameter | Effect |
|---|---|
| `?hour=21` | Preview another time of day (IST) |
| `?wx=clear` / `fog` / `rain` | Preview weather |
| `?style=retro` | The blocky retro style |

### Optional keys

Every key is optional; without them the site still runs on keyless sources. Set them as Worker secrets (`npx wrangler secret put NAME`), or locally in a `.dev.vars` file (never commit it).

| Secret | Source | What it adds |
|---|---|---|
| `ADSBLOL_KEY` | [adsb.lol](https://adsb.lol) | Steadier access to the main position feed |
| `FLYITALY_KEY` | [FlyItalyADSB](https://flyitalyadsb.com/data/api/) | A second position feed (free key) |
| `AIRPLANES_LIVE_KEY` | [airplanes.live](https://airplanes.live) | Another position feed |
| `OPENSKY_CLIENT_ID`, `OPENSKY_CLIENT_SECRET` | [OpenSky Network](https://opensky-network.org) | Backup position feed |
| `READSB_URL` | Your own receiver | Positions from a local ADS-B receiver (readsb `aircraft.json`) |
| `AIRLABS_KEY`, `SERPAPI_KEY`, `AVIATIONSTACK_KEY` | Schedule providers | Live gates and confirmed routes, within each free tier's monthly budget |

### Rebuilding the map data

The built files are committed, so you only need this to update them. Python scripts use [uv](https://docs.astral.sh/uv/).

```bash
./scripts/fetch_osm.sh                 # OpenStreetMap extracts → data/osm/
npm run build:airport                  # → public/data/airport.json
uv run scripts/build_ground.py         # Sentinel-2 image → public/data/ground.webp
uv run --no-project python scripts/build_routes.py data/vrs   # see the script for the VRS checkout
```

## Deploying your own

1. Change `account_id` and the custom-domain `routes` in `wrangler.jsonc` (or remove `routes` to use a `workers.dev` address).
2. Put your links in `public/config.js` (GitHub, donation page, UPI ID; empty values are hidden).
3. `npm run deploy`. It stamps asset URLs so visitors get the new version straight away, then runs `wrangler deploy`.

Building for another airport? Most of the work is the data: change `ORIGIN` and the AIP tables in `scripts/build_airport.py`, the bounds in `scripts/fetch_osm.sh` and `scripts/build_ground.py`, and `ARP` in `src/worker.ts`.

## Contributing

Contributions are welcome, from fixing a taxiway name to new features. See [CONTRIBUTING.md](CONTRIBUTING.md). Spotted something wrong on the map? Open a [data correction](https://github.com/alokemajumder/tinyccu/issues/new?template=data_correction.yml), or better, fix it in [OpenStreetMap](https://www.openstreetmap.org/#map=15/22.6539/88.4467) so everyone benefits.

## Support

Tiny CCU is free and has no ads. The only running costs are data APIs. If you would like to help with them, see the **Contribute** page on the site.

## Licence and credits

The **code** is released under the [MIT licence](LICENSE). The **data** keeps its own terms, some of them non-commercial; see [DATA-LICENSES.md](DATA-LICENSES.md) before reusing it.

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL) · Contains modified Copernicus Sentinel data 2026 · AAI eAIP India · X-Plane Scenery Gateway (GPL) · Virtual Radar Server standing data (CC0) · Live positions from adsb.lol (ODbL), FlyItalyADSB (CC BY-SA 4.0), adsb.fi and The OpenSky Network · Weather from aviationweather.gov and Open-Meteo.
