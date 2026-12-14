# Tiny CCU

**A live, miniature Netaji Subhas Chandra Bose International Airport (নেতাজি সুভাষচন্দ্র বসু আন্তর্জাতিক বিমানবন্দর), Kolkata, in your browser.** Every aircraft you see is real: landing, taxiing to its bay, waiting at the holding point and taking off at CCU / VECC, drawn over satellite imagery two minutes behind real life.

**[tinyccu.com](https://tinyccu.com)**

![Tiny CCU by day: both runways, the terminal and the taxiways over satellite imagery of Kolkata, with the information panel at the top left](docs/day.jpg)

![Tiny CCU at night: green taxiway centrelines, runway edge and approach lights, and floodlit aprons](docs/night.jpg)

![A flight card: Air India Express IX 1197 from Delhi, inbound 22 km out and descending, with a photo of the aircraft and a Follow button](docs/card.jpg)

<p>
  <img src="docs/retro.jpg" alt="The retro style on a laptop: pixel clouds, blocky green fields and runways, a top bar with the time, weather and runway in use, and a flight ticker along the bottom" width="72%">
  <img src="docs/retro-phone.jpg" alt="The retro style on a phone: the wordmark and seven icon buttons fit across the top bar" width="25%">
</p>

Tiny CCU is a non-commercial, open-source project. It is not affiliated with the Airports Authority of India or any airline. **Not for navigation.**

## Features

- **Real traffic, smooth motion.** Aircraft are shown two minutes behind real life, so every plane moves only between positions that have already been received: nothing is guessed ahead, and nothing jumps.
- **The real airfield.** Runways and bays from the AAI eAIP; taxiways, aprons and buildings from OpenStreetMap; taxiway names, signs and the taxi network from the X-Plane Scenery Gateway; all on a Copernicus Sentinel-2 satellite image.
- **One calm panel.** The airport's name, a live count, one sentence about what is happening ("Runway 01R in use · 5 aircraft moving, 3 parked"), the weather in words, and sections for flights, your logbook, the airport, sources, an About page and how to contribute.
- **Flight cards.** Tap any aircraft, or a row in the flight list, to see where it is from and going, what it is doing in plain words ("Taxiing to the terminal apron via A · 9 kt", "On final for runway 01R · 4 km out"), a photo of the aircraft, and its model, registration and type. **Follow** zooms in and tracks it.
- **Taxi routes** drawn along the real taxiway network.
- **Everything in sync.** The flight list, counts and card all describe the same moment the map shows.
- **Day, dusk and night**, following the sun over Kolkata. At night the taxiway centrelines, runway edges and apron floodlights come on, and the sequenced flashing approach lights run toward each runway. Live weather (METAR) brings mist, fog and rain.
- **Easy to explore.** Pan and zoom stay around the airfield with a soft, rubber-band edge, and one button (or the 0 key) glides back to the whole airport.
- **Fast on phones.** No framework, no build step: one canvas renderer that never blocks a frame.
- A **retro, blocky style** is one click away: the **Retro** button switches styles (your choice is remembered), or link straight to it with [`?style=retro`](https://tinyccu.com/?style=retro).

## How it works

```
Browser (public/)                          Cloudflare Worker (src/worker.ts)
┌───────────────────────────┐  /api/live   ┌──────────────────────────────────┐
│ app.js: canvas map,       │ ───────────▶ │ Radar (one Durable Object)       │
│ 2-minute replay, panel,   │  ?since=…    │  polls ADS-B sources in turn,    │
│ cards                     │ ◀─────────── │  keeps 3 minutes of positions,   │
│ airport.json, ground.webp │  /api/photo  │  remembers parked aircraft       │
└───────────────────────────┘              └──────────────────────────────────┘
```

- **One poller for everyone.** A single Durable Object asks the upstream feeds for aircraft near CCU, and every visitor reads its shared result, so requests to the data providers stay flat however many people are watching. Each source has its own minimum interval and backs off on errors and rate limits.
- **The replay.** The poller keeps the last three minutes of positions for every aircraft. A page first receives all of it, then asks only for newer positions (`?since=`), and draws the map two minutes behind real life. The poller keeps running for ten minutes after the last visitor leaves, so the next visitor's replay is full straight away; after a quiet spell a page starts closer to live and eases back to two minutes.
- **Static map data.** `public/data/airport.json` and `ground.webp` are built ahead of time by the scripts in `scripts/` and served as static files.
- **Rendering.** The map is drawn into an off-screen canvas in small time slices, so it never stalls a frame, and moved with CSS while you pan and zoom. Aircraft, lights and effects are drawn every frame on a separate canvas.

### API

| Endpoint | What it returns |
|---|---|
| `GET /api/live` | Aircraft near CCU (route guesses, phase), parked aircraft, and recent position history (`trails`). Add `?since=<ms>` for only newer positions |
| `GET /api/photo?reg=VT-EXD` | A photo of that aircraft from Planespotters.net, with the photographer's name and a link (also `?hex=`) |
| `GET /api/weather` | Current METAR and conditions |
| `GET /api/board` | Live departures and arrivals, when a schedule source is configured |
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

Live data works out of the box: adsb.lol answers without a key (500 requests a day, so it is asked every 3 minutes; a free key raises that to 1,000 a day and every 90 seconds). Handy URL parameters while developing:

| Parameter | Effect |
|---|---|
| `?hour=21` | Preview another time of day (IST) |
| `?wx=clear` / `fog` / `rain` | Preview weather |
| `?style=retro` | The blocky retro style |

Keyboard: `+` and `-` zoom, `0` goes back to the whole airport, `Esc` closes the card.

### Optional keys

Every key is optional; without them the site runs on keyless sources. Set them as Worker secrets (`npx wrangler secret put NAME`), or locally in a `.dev.vars` file (never commit it).

| Secret | Source | What it adds |
|---|---|---|
| `ADSBLOL_KEY` | [adsb.lol](https://www.adsb.lol/request) (free) | 1,000 requests a day instead of 500, so adsb.lol is asked every 90 s instead of every 3 min |
| `FLYITALY_KEY` | [FlyItalyADSB](https://flyitalyadsb.com/data/api/) | A second position feed (free key) |
| `AIRPLANES_LIVE_KEY` | [airplanes.live](https://airplanes.live) | Another position feed |
| `OPENSKY_CLIENT_ID`, `OPENSKY_CLIENT_SECRET` (or `clientId`, `clientSecret`, as in OpenSky's credentials file) | [OpenSky Network](https://opensky-network.org) API client | Sees CCU's ground traffic; asked every 25 s with a client instead of every 4 min |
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
3. `npm run deploy`. It stamps asset URLs so visitors get the new version straight away, then runs `wrangler deploy`. The poller picks up new code immediately (`code_update_strategy: immediate`).

4. Optional, for ground traffic: run the [relay](relay/README.md) somewhere outside Cloudflare: Railway's free plan keeps it on around the clock, or a Mac is enough (`sh relay/setup-mac.sh`). adsb.fi and OpenSky see CCU's taxiing and parked aircraft but do not answer Cloudflare, so the relay fetches them and pushes them to the site.

Building for another airport? Most of the work is the data: change `ORIGIN` and the AIP tables in `scripts/build_airport.py`, the bounds in `scripts/fetch_osm.sh` and `scripts/build_ground.py`, and `ARP` in `src/worker.ts`.

## Contributing

Contributions are welcome, from fixing a taxiway name to new features. See [CONTRIBUTING.md](CONTRIBUTING.md). Spotted something wrong on the map? Open a [data correction](https://github.com/alokemajumder/tinyccu/issues/new?template=data_correction.yml), or better, fix it in [OpenStreetMap](https://www.openstreetmap.org/#map=15/22.6539/88.4467) so everyone benefits.

## Support

Tiny CCU is free and has no ads. The only running costs are data APIs. If you would like to help with them, see the **Contribute** section on the site. Every donor is thanked by name on the site (or as Anonymous, if you prefer); maintainers add names to `donors` in `public/config.js`.

## Licence and credits

The **code** is released under the [MIT licence](LICENSE). The **data** keeps its own terms, some of them non-commercial; see [DATA-LICENSES.md](DATA-LICENSES.md) before reusing it.

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL) · Contains modified Copernicus Sentinel data 2026 · AAI eAIP India · X-Plane Scenery Gateway (GPL) · Virtual Radar Server standing data (CC0) · Live positions from adsb.lol (ODbL), FlyItalyADSB (CC BY-SA 4.0), adsb.fi and The OpenSky Network · Extra routes from [adsbdb.com](https://www.adsbdb.com) · Aircraft photos from [Planespotters.net](https://www.planespotters.net), © their photographers · Weather from aviationweather.gov and Open-Meteo.
