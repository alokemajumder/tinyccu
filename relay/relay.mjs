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

import { fetchCCU, UA } from "./feeds.mjs";

const BUSY_MS = 3000; // someone is watching
const IDLE_MS = 30_000; // nobody is: keep the site's buffer warm, gently

const SITE = (process.env.TINYCCU_URL || "https://tinyccu.com").replace(/\/$/, "");
const TOKEN = process.env.RELAY_TOKEN;
if (!TOKEN) {
	console.error("Set RELAY_TOKEN (the same value as the Worker secret RELAY_TOKEN).");
	process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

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
		const data = await fetchCCU(process.env);
		if (data.note) log(data.note);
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
