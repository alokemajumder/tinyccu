# Relay

adsb.fi and the OpenSky Network see Kolkata airport's ground traffic (aircraft taxiing and parked, airside vehicles) because a receiver near the airport feeds them. Neither answers requests from Cloudflare, where the site runs, so on its own the site only sees aircraft in the air.

The relay is a small Node program that runs somewhere else, such as a Mac, a Raspberry Pi or a cheap server. It fetches the area around CCU and pushes it to the site's `POST /api/ingest`, which accepts only requests carrying the shared token. While the relay's data is fresh (under 15 s old) it is the site's only source. If the relay stops, the usual feeds take over again by themselves.

It asks adsb.fi every 3 s while someone is watching the site and every 30 s otherwise, well inside adsb.fi's limit of one request a second, and falls back to OpenSky if adsb.fi fails.

There are two ways round:

- **Pull** (Vercel, Netlify): a small function the site asks every 4 s while someone is watching. It fetches adsb.fi (OpenSky as a fallback) and answers. Nothing runs between requests, so it fits free plans that only run code on a request. Set the Worker secrets `RELAY_URL` and `RELAY_TOKEN`.
- **Push** (Railway, a Mac, a Pi): `relay.mjs` runs all the time and sends the traffic to the site's `POST /api/ingest`. Set only `RELAY_TOKEN`.

## On Vercel (free Hobby plan)

1. At [vercel.com](https://vercel.com), **Add New → Project →** import this repository.
2. Set **Root Directory** to `relay`, Framework Preset **Other**, and deploy. The function is at `https://<project>.vercel.app/api/ccu`.
3. On your computer, in this repository: `sh relay/new-token.sh`. It makes a token, gives it to the Worker as `RELAY_TOKEN`, and copies it to your clipboard without printing it.
4. In the Vercel project's **Settings → Environment Variables**, add `RELAY_TOKEN` (paste), then **Redeploy**. Optionally add `OPENSKY_CLIENT_ID` and `OPENSKY_CLIENT_SECRET` for the fallback.
5. Tell the site where to ask: `npx wrangler secret put RELAY_URL` and paste `https://<project>.vercel.app/api/ccu`.

`https://tinyccu.com/api/health` then shows the `relay` source with a growing `ok` count and `"fresh": true`.

The Hobby plan is free for personal, non-commercial projects: 1 million function calls and 4 CPU-hours a month. At one call every 4 s, only while someone is watching, Tiny CCU stays under that even if watched all day. If a limit is ever reached, Vercel pauses the function and the site goes back to its other feeds by itself.

## On Netlify (free plan)

Same function, same steps: **Add new site → Import an existing project →** this repository, **Base directory** `relay`, no build command. It is at `https://<site>.netlify.app/api/ccu`; add `RELAY_TOKEN` under **Site configuration → Environment variables**, redeploy, then `npx wrangler secret put RELAY_URL` with that address. Netlify's free plan has a monthly credit limit that stops, rather than bills, when used up.

## On Railway (free, always on)

Railway's Free plan ($5 of usage credit a month, no card) is plenty: the relay uses well under $1 of it. Free services sleep only when they stop making outbound requests, and the relay makes one every few seconds.

1. Sign in at [railway.com](https://railway.com) with GitHub, then **New project → Deploy from GitHub repo →** this repository.
2. In the service's **Settings**, set **Root Directory** to `relay`. Railway runs `npm start` (`node relay.mjs`).
3. On your computer, in this repository: `sh relay/new-token.sh`. It makes a token, gives it to the Worker as the secret `RELAY_TOKEN`, and copies it to your clipboard without printing it.
4. In the service's **Variables**, add `RELAY_TOKEN` and paste. Optionally add `OPENSKY_CLIENT_ID` and `OPENSKY_CLIENT_SECRET` for the fallback.
5. The deploy logs should show `adsb.fi: N aircraft (M on the ground)`, and `https://tinyccu.com/api/health` shows `"relay": { ..., "fresh": true }`.

If the logs show adsb.fi failing (some providers block cloud servers), the relay falls back to OpenSky when those variables are set; otherwise run it on a Mac instead.

## On a Mac (free, easiest)

```sh
npx wrangler login          # once, if you have not already
sh relay/setup-mac.sh
```

This creates a random token in `~/Library/Application Support/tinyccu-relay/token` (readable only by you), sets the same value as the Worker secret `RELAY_TOKEN`, and starts the relay now and at every login. It relays whenever the Mac is awake.

- Logs: `tail -f ~/Library/Logs/tinyccu-relay.log`
- Status: `https://tinyccu.com/api/health` shows `"relay": { ..., "fresh": true }`
- Stop and remove: `sh relay/setup-mac.sh uninstall`

## Anywhere else (Linux, Raspberry Pi, a server)

Node 18 or newer, no packages:

```sh
RELAY_TOKEN=<the Worker secret> node relay/relay.mjs
```

Optional: `TINYCCU_URL` (default `https://tinyccu.com`), and `OPENSKY_CLIENT_ID` with `OPENSKY_CLIENT_SECRET` for the OpenSky fallback. Run it under systemd, pm2 or similar so it restarts.

For around-the-clock coverage on a free server, Oracle Cloud's Always Free VM works well.

Data stays under its sources' terms: adsb.fi (personal, non-commercial, with attribution) and OpenSky (non-commercial, with attribution). Both are credited on the site's Sources page.
