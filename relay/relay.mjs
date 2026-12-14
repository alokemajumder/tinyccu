#!/usr/bin/env node
/**
 * Tiny CCU relay.
 *
 * adsb.fi and the OpenSky Network both see CCU's ground traffic (a receiver near the airport
 * feeds them), but neither answers requests from Cloudflare, where the site runs. This small
 * program runs anywhere else (a Raspberry Pi, a spare laptop, a cheap server), fetches the
 * area around the airport and pushes it to the site's POST /api/ingest.
 *
 * It asks adsb.fi every 3 s while someone is watching the site and every 30 s otherwise, well
 * inside adsb.fi's limit of 1 request a second. If adsb.fi fails it falls back to OpenSky.
 *
 *   RELAY_TOKEN=...  node relay/relay.mjs
 *
 * Settings (environment variables):
 *   RELAY_TOKEN            required; the same value as the Worker secret RELAY_TOKEN
 *   TINYCCU_URL            default https://tinyccu.com
 *   OPENSKY_CLIENT_ID      optional OpenSky API client, for the fallback
 *   OPENSKY_CLIENT_SECRET  (both, or neither)
 *
 * Needs Node 18 or newer. No packages.
 */

const ARP = { lat: 22.65389, lon: 88.44667 }; // VECC, AAI eAIP AD 2.2
const RADIUS_NM = 40;
const BUSY_MS = 3000; // someone is watching
const IDLE_MS = 30_000; // nobody is: keep the site's buffer warm, gently
const UA = "tinyccu-relay (+https://github.com/alokemajumder/tinyccu)";

const SITE = (process.env.TINYCCU_URL || "https://tinyccu.com").replace(/\/$/, "");
const TOKEN = process.env.RELAY_TOKEN;
const OS_ID = process.env.OPENSKY_CLIENT_ID;
const OS_SECRET = process.env.OPENSKY_CLIENT_SECRET;
if (!TOKEN) {
	console.error("Set RELAY_TOKEN (the same value as the Worker secret RELAY_TOKEN).");
	process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** Only the fields the site reads, to keep each push small. */
const KEEP = ["hex", "flight", "r", "t", "desc", "category", "lat", "lon", "alt_baro", "alt_geom", "gs", "track", "true_heading", "baro_rate", "geom_rate", "squawk", "seen_pos"];
const slim = (a) => Object.fromEntries(KEEP.filter((k) => a[k] != null).map((k) => [k, a[k]]));

async function fromAdsbFi() {
	const res = await fetch(`https://opendata.adsb.fi/api/v3/lat/${ARP.lat}/lon/${ARP.lon}/dist/${RADIUS_NM}`, {
		headers: { "user-agent": UA, accept: "application/json" },
		signal: AbortSignal.timeout(8000),
	});
	if (!res.ok) throw new Error(`adsb.fi HTTP ${res.status}`);
	const j = await res.json();
	return { source: "adsb.fi", ac: (j.ac ?? j.aircraft ?? []).map(slim) };
}

let osToken = null;
async function openSkyToken() {
	if (!OS_ID || !OS_SECRET) return null;
	if (osToken && Date.now() < osToken.until) return osToken.token;
	const res = await fetch("https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ grant_type: "client_credentials", client_id: OS_ID, client_secret: OS_SECRET }),
		signal: AbortSignal.timeout(8000),
	});
	if (!res.ok) throw new Error(`OpenSky token HTTP ${res.status}`);
	const j = await res.json();
	osToken = { token: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
	return osToken.token;
}

/** OpenSky state vectors, turned into the readsb shape the site already reads. */
async function fromOpenSky() {
	const d = RADIUS_NM / 60;
	const qs = `lamin=${(ARP.lat - d).toFixed(2)}&lomin=${(ARP.lon - d).toFixed(2)}&lamax=${(ARP.lat + d).toFixed(2)}&lomax=${(ARP.lon + d).toFixed(2)}`;
	const token = await openSkyToken();
	const res = await fetch(`https://opensky-network.org/api/states/all?${qs}`, {
		headers: { "user-agent": UA, ...(token ? { authorization: `Bearer ${token}` } : {}) },
		signal: AbortSignal.timeout(12_000),
	});
	if (!res.ok) throw new Error(`OpenSky HTTP ${res.status}`);
	const j = await res.json();
	const now = Date.now() / 1000;
	const ac = (j.states ?? [])
		.filter((s) => s[5] != null && s[6] != null)
		.map((s) =>
			slim({
				hex: s[0],
				flight: s[1],
				lat: s[6],
				lon: s[5],
				alt_baro: s[8] ? "ground" : s[7] != null ? Math.round(s[7] * 3.28084) : undefined,
				gs: s[9] != null ? Math.round(s[9] * 1.94384) : undefined,
				track: s[10],
				baro_rate: s[11] != null ? Math.round(s[11] * 196.85) : undefined,
				squawk: s[14],
				seen_pos: s[3] ? Math.max(0, now - s[3]) : 0,
			}),
		);
	return { source: "OpenSky", ac };
}

async function push(body) {
	const res = await fetch(`${SITE}/api/ingest`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "user-agent": UA },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(10_000),
	});
	if (res.status === 401) throw Object.assign(new Error("the site refused the token: check RELAY_TOKEN matches the Worker secret"), { fatal: true });
	if (!res.ok) throw new Error(`site HTTP ${res.status}`);
	return res.json();
}

let watching = true;
let lastNote = "";
let failures = 0;
log(`relaying CCU traffic to ${SITE}`);
for (;;) {
	const started = Date.now();
	try {
		let data;
		try {
			data = await fromAdsbFi();
		} catch (err) {
			if (!OS_ID) throw err;
			log(`${err.message}; trying OpenSky`);
			data = await fromOpenSky();
		}
		const r = await push(data);
		watching = !!r.watching;
		failures = 0;
		const ground = data.ac.filter((a) => a.alt_baro === "ground").length;
		const note = `${data.source}: ${r.aircraft} aircraft (${ground} on the ground)${watching ? "" : ", nobody watching"}`;
		if (note !== lastNote) log(note);
		lastNote = note;
	} catch (err) {
		if (err.fatal) {
			log(err.message);
			process.exit(1);
		}
		failures++;
		log(`failed: ${err.message}`);
	}
	// Back off after repeated failures (up to 2 min), otherwise keep the pace.
	const wait = failures ? Math.min(120_000, 5000 * 2 ** Math.min(failures, 5)) : watching ? BUSY_MS : IDLE_MS;
	await sleep(Math.max(0, wait - (Date.now() - started)));
}
