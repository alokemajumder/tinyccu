/**
 * Tiny CCU — Cloudflare Worker.
 *
 * Static files (public/) are served by Workers static assets without invoking this script.
 * /api/* lands here and is forwarded to one Durable Object ("VECC"): the only thing that talks to
 * upstream feeds. However many people watch, each free feed sees at most one request per its own
 * minimum interval, and the DO only polls while someone is actually asking.
 */

import { DurableObject } from "cloudflare:workers";
import ROUTES from "./routes.json";

export interface Env {
	RADAR: DurableObjectNamespace<Radar>;
	ASSETS: Fetcher;
	/** Optional keys: a source whose key is missing is skipped. `wrangler secret put NAME` */
	ADSBLOL_KEY?: string;
	FLYITALY_KEY?: string;
	AIRPLANES_LIVE_KEY?: string;
	/** Optional OpenSky OAuth2 client (4,000 credits/day instead of 400 anonymous). */
	OPENSKY_CLIENT_ID?: string;
	OPENSKY_CLIENT_SECRET?: string;
	/**
	 * Shared secret for relay/relay.mjs, which runs outside Cloudflare (adsb.fi and OpenSky do not
	 * answer Cloudflare) and pushes CCU's traffic, ground included, to POST /api/ingest.
	 */
	RELAY_TOKEN?: string;
	/**
	 * Or the other way round: a URL the site asks for CCU's traffic, for hosts that only run code
	 * on a request (relay/api/ccu.mjs on Vercel, relay/netlify/functions/ccu.mjs on Netlify).
	 * Sent the same RELAY_TOKEN.
	 */
	RELAY_URL?: string;
	/** The same OpenSky client under the names OpenSky's own credentials file uses. */
	clientId?: string;
	clientSecret?: string;
	/** Optional, budgeted: AirLabs (free 1,000/month) for live schedules with gate/terminal/belt/delay. */
	AIRLABS_KEY?: string;
	/** Optional: your own ADS-B receiver's readsb/tar1090 aircraft.json (e.g. https://rx.example/data/aircraft.json). */
	READSB_URL?: string;
	/** Optional, budgeted: SerpApi Flightradar24 engine (free 250/month) for today's real routes. */
	SERPAPI_KEY?: string;
	/** Optional, budgeted: aviationstack (free 100/month) for gates, terminals and schedule times. */
	AVIATIONSTACK_KEY?: string;
}

/** What the flight board knows about one callsign, merged from the enrichment sources. */
type BoardEntry = {
	callsign: string;
	at: number;
	flight?: string; // IATA flight number, e.g. 6E254
	from?: string; // IATA
	to?: string; // IATA
	gate?: string;
	terminal?: string;
	belt?: string;
	delayMin?: number;
	scheduled?: string;
	estimated?: string;
	status?: string;
	src: string;
};
type EnrichState = { last: number; month: string; used: number; error?: string };
type Enricher = {
	name: string;
	everyMs: number;
	cost: number; // requests per run
	monthlyBudget: number; // stay under the free tier
	enabled: (env: Env) => boolean;
	run: (env: Env) => Promise<BoardEntry[]>;
};

const ENRICHERS: Enricher[] = [
	{
		// 1,000 free queries/month (personal use): departures + arrivals schedules every 2 h ≈ 720.
		// The best free source for gate, terminal, baggage belt and delay at CCU.
		name: "airlabs",
		everyMs: 2 * 3600_000,
		cost: 2,
		monthlyBudget: 900,
		enabled: (env) => !!env.AIRLABS_KEY,
		run: async (env) => {
			const out: BoardEntry[] = [];
			const at = Date.now();
			for (const dir of ["dep", "arr"] as const) {
				const url = `https://airlabs.co/api/v9/schedules?${dir}_iata=CCU&api_key=${encodeURIComponent(env.AIRLABS_KEY!)}`;
				const res = await fetch(url, { headers: { "user-agent": UA } });
				if (!res.ok) throw new Error(`airlabs ${res.status}`);
				const j = (await res.json()) as any;
				if (j.error) throw new Error(`airlabs ${j.error.code ?? ""} ${j.error.message ?? ""}`);
				for (const f of (j.response ?? []) as any[]) {
					if (!f.flight_icao || f.cs_flight_iata) continue; // skip codeshare duplicates
					const d = dir === "dep";
					out.push({
						callsign: f.flight_icao,
						at,
						flight: f.flight_iata,
						from: f.dep_iata,
						to: f.arr_iata,
						gate: (d ? f.dep_gate : f.arr_gate) ?? undefined,
						terminal: (d ? f.dep_terminal : f.arr_terminal) ?? undefined,
						belt: d ? undefined : (f.arr_baggage ?? undefined),
						scheduled: (d ? f.dep_time : f.arr_time) ?? undefined,
						estimated: (d ? f.dep_estimated : f.arr_estimated) ?? undefined,
						delayMin: (d ? f.dep_delayed : f.arr_delayed) ?? undefined,
						status: f.status,
						src: "AirLabs",
					});
				}
			}
			return out;
		},
	},
	{
		// 250 free searches/month: one every 3 h ≈ 240. Gives every live CCU flight with its real route today.
		name: "serpapi-fr24",
		everyMs: 3 * 3600_000,
		cost: 1,
		monthlyBudget: 240,
		enabled: (env) => !!env.SERPAPI_KEY,
		run: async (env) => {
			const url = `https://serpapi.com/search.json?engine=flightradar24&airport=CCU&api_key=${encodeURIComponent(env.SERPAPI_KEY!)}`;
			const res = await fetch(url, { headers: { "user-agent": UA } });
			if (!res.ok) throw new Error(`serpapi ${res.status}`);
			const j = (await res.json()) as any;
			const at = Date.now();
			return ((j.flights ?? []) as any[])
				.filter((f) => f.callsign)
				.map((f) => ({
					callsign: String(f.callsign).trim(),
					at,
					flight: f.flight_number,
					from: f.departure_airport?.id,
					to: f.arrival_airport?.id,
					src: "Flightradar24 via SerpApi",
				}));
		},
	},
	{
		// 100 free requests/month: departures + arrivals boards every 16 h ≈ 90.
		name: "aviationstack",
		everyMs: 16 * 3600_000,
		cost: 2,
		monthlyBudget: 96,
		enabled: (env) => !!env.AVIATIONSTACK_KEY,
		run: async (env) => {
			const out: BoardEntry[] = [];
			const at = Date.now();
			for (const dir of ["dep", "arr"] as const) {
				const url = `https://api.aviationstack.com/v1/flights?access_key=${encodeURIComponent(env.AVIATIONSTACK_KEY!)}&${dir}_iata=CCU&limit=100`;
				const res = await fetch(url, { headers: { "user-agent": UA } });
				if (!res.ok) throw new Error(`aviationstack ${res.status}`);
				const j = (await res.json()) as any;
				if (j.error) throw new Error(`aviationstack ${j.error.code ?? ""} ${j.error.message ?? ""}`);
				for (const f of (j.data ?? []) as any[]) {
					const cs = f.flight?.icao;
					if (!cs || f.flight?.codeshared) continue; // codeshares duplicate the operating flight
					const side = dir === "dep" ? f.departure : f.arrival;
					out.push({
						callsign: cs,
						at,
						flight: f.flight?.iata,
						from: f.departure?.iata,
						to: f.arrival?.iata,
						gate: side?.gate ?? undefined,
						terminal: side?.terminal ?? undefined,
						scheduled: side?.scheduled ?? undefined,
						estimated: side?.estimated ?? undefined,
						status: f.flight_status,
						src: "aviationstack",
					});
				}
			}
			return out;
		},
	},
];

function stripEmpty<T extends object>(o: T): Partial<T> {
	return Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== "")) as Partial<T>;
}

const ARP = { lat: 22.65389, lon: 88.44667 }; // VECC ARP, AAI eAIP AD 2.2
const RADIUS_NM = 40;
const POLL_MS = 2000;
/** Pages draw traffic this far behind live (see public/app.js); history covers it with room to spare. */
const HISTORY_MS = 180_000;
/** Keep polling this long after the last viewer, so the next one gets a full replay buffer. */
const WARM_MS = 10 * 60_000;
/** Relay data younger than this replaces polling; older, the usual sources take over again. */
const RELAY_FRESH_MS = 15_000;
const M_PER_DEG_LAT = 110_574;
const M_PER_DEG_LON = 111_320 * Math.cos((ARP.lat * Math.PI) / 180);
const UA = "TinyCCU/0.1 (+https://tinyccu.com)";
const WEATHER_TTL_MS = 10 * 60_000;

type Airport = { icao: string; iata: string; name: string; city: string; country: string };
type Route = { from?: Airport; to?: Airport; via?: Airport[] };

export type Plane = {
	hex: string;
	callsign: string;
	reg?: string;
	type?: string;
	desc?: string;
	category?: string;
	airline?: { icao: string; iata: string; name: string };
	pos: [number, number]; // metres from ARP, x east, y south
	alt: number; // feet; 0 on the ground
	ground: boolean;
	speed: number; // knots
	track: number; // degrees true
	climb: number; // ft/min
	squawk?: string;
	seenAt: number; // ms epoch of the position
	route?: Route;
	flight?: string;
	gate?: string;
	terminal?: string;
	belt?: string;
	status?: string;
	delayMin?: number;
	scheduled?: string;
	estimated?: string;
	phase?: "arr" | "dep" | "ground" | "over";
};

/* ----------------------------------------------------------------------------------------------
 * Sources. readsb-style feeds (adsb.fi, adsb.lol, airplanes.live) share one JSON shape.
 * -------------------------------------------------------------------------------------------- */

type Source = {
	name: string;
	minIntervalMs: number; // never ask this source more often than this
	enabled: (env: Env) => boolean;
	request: (env: Env, radar: Radar) => Promise<Request>;
	parse: (body: any, at: number) => (Plane | null)[];
};

const readsb = (body: any, at: number) => ((body.ac ?? body.aircraft ?? []) as any[]).map((a) => fromReadsb(a, at));

const SOURCES: Source[] = [
	{
		// A relay function outside Cloudflare (Vercel or Netlify): adsb.fi with CCU's ground traffic.
		// Every 4 s at most, and only while someone is watching: well inside the free plans.
		name: "relay",
		minIntervalMs: 4000,
		enabled: (env) => !!env.RELAY_URL && !!env.RELAY_TOKEN,
		request: async (env) => new Request(env.RELAY_URL!, { headers: { authorization: `Bearer ${env.RELAY_TOKEN}` } }),
		parse: readsb,
	},
	{
		// Your own receiver near CCU: free, unlimited, and the only thing that reliably sees taxiing aircraft.
		name: "own-receiver",
		minIntervalMs: 1000,
		enabled: (env) => !!env.READSB_URL,
		request: async (env) => new Request(env.READSB_URL!),
		parse: (body, at) => {
			// aircraft.json carries lat/lon but no distance filter: keep what is within RADIUS_NM.
			const now = typeof body.now === "number" ? body.now * 1000 : at;
			return readsb(body, now).filter((p) => p && Math.hypot(p.pos[0], p.pos[1]) < RADIUS_NM * 1852);
		},
	},
	{
		// Free, no key, 1 req/s, personal/non-commercial with attribution.
		name: "adsb.fi",
		minIntervalMs: 2000,
		enabled: () => true,
		request: async () =>
			new Request(`https://opendata.adsb.fi/api/v3/lat/${ARP.lat}/lon/${ARP.lon}/dist/${RADIUS_NM}`),
		parse: readsb,
	},
	{
		// Keyless: 500 requests a day per IP (a fixed 24 h bucket; over it, 429 with Retry-After).
		// A free key gives 1,000 a day. Every 3 min without a key and 90 s with one stays inside
		// those even with viewers all day; the other feeds fill the gaps in between.
		name: "adsb.lol",
		minIntervalMs: 180_000,
		enabled: () => true,
		request: async (env) =>
			new Request(`https://api.adsb.lol/v2/point/${ARP.lat}/${ARP.lon}/${RADIUS_NM}`, {
				headers: env.ADSBLOL_KEY ? { "x-api-key": env.ADSBLOL_KEY } : {},
			}),
		parse: readsb,
	},
	{
		// FlyItalyADSB community feed (CC BY-SA 4.0). Needs a free key, sent as X-Api-Key.
		name: "flyitalyadsb",
		minIntervalMs: 20_000,
		enabled: (env) => !!env.FLYITALY_KEY,
		request: async (env) =>
			// Radius in km here, not nm. Free plan: 30 req/min and 300,000/month; every 20 s is ~130,000.
			new Request(`https://api.flyitalyadsb.com/v2/lat/${ARP.lat}/lon/${ARP.lon}/dist/${Math.round(RADIUS_NM * 1.852)}`, {
				headers: { "X-Api-Key": env.FLYITALY_KEY! },
			}),
		parse: readsb,
	},
	{
		name: "airplanes.live",
		minIntervalMs: 10_000,
		enabled: (env) => !!env.AIRPLANES_LIVE_KEY,
		request: async (env) =>
			new Request(`https://api.airplanes.live/v2/point/${ARP.lat}/${ARP.lon}/${RADIUS_NM}`, {
				headers: { "x-api-key": env.AIRPLANES_LIVE_KEY! },
			}),
		parse: readsb,
	},
	{
		// Anonymous: 400 credits/day (this box costs 1) → one call per 4 min. With an OAuth client: 4,000/day → 25 s.
		name: "opensky",
		minIntervalMs: 240_000,
		enabled: () => true,
		request: async (env, radar) => {
			const d = RADIUS_NM / 60;
			const qs = `lamin=${(ARP.lat - d).toFixed(2)}&lomin=${(ARP.lon - d).toFixed(2)}&lamax=${(ARP.lat + d).toFixed(2)}&lomax=${(ARP.lon + d).toFixed(2)}`;
			const token = await radar.openSkyToken();
			return new Request(`https://opensky-network.org/api/states/all?${qs}&extended=1`, {
				headers: token ? { authorization: `Bearer ${token}` } : {},
			});
		},
		parse: (body, at) => ((body.states ?? []) as any[]).map((s) => fromOpenSky(s, at)),
	},
];

/** OpenSky OAuth2 client, under either set of names. */
function openSkyClient(env: Env) {
	const id = env.OPENSKY_CLIENT_ID ?? env.clientId;
	const secret = env.OPENSKY_CLIENT_SECRET ?? env.clientSecret;
	return id && secret ? { id, secret } : null;
}

/** With OpenSky credentials the rate rises from anonymous 400/day to 4,000/day. */
function minInterval(src: Source, env: Env) {
	if (src.name === "opensky" && openSkyClient(env)) return 25_000;
	if (src.name === "adsb.lol" && env.ADSBLOL_KEY) return 90_000;
	return src.minIntervalMs;
}

/* ----------------------------------------------------------------------------------------------
 * Worker entry
 * -------------------------------------------------------------------------------------------- */

export default {
	async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(req.url);
		if (url.hostname === "www.tinyccu.com") {
			url.hostname = "tinyccu.com";
			return Response.redirect(url.toString(), 301);
		}
		if (url.pathname === "/api/photo") return photo(url, ctx);
		if (url.pathname.startsWith("/api/")) {
			const stub = env.RADAR.get(env.RADAR.idFromName("VECC"));
			return stub.fetch(req);
		}
		return env.ASSETS.fetch(req);
	},
} satisfies ExportedHandler<Env>;

type Health = { last: number; until: number; ok: number; fail: number; status: number; error?: string };

export class Radar extends DurableObject<Env> {
	private snapshot: { now: number; aircraft: Plane[]; source: string; parked?: Plane[] } | null = null;
	/** Aircraft that went quiet on the ground at CCU: transponders go off at the gate. */
	private parked: Map<string, Plane & { parkedAt: number }> | null = null;
	private parkedSavedAt = 0;
	private inflight: Promise<void> | null = null;
	private lastPoll = 0;
	private failures = 0;
	private cursor = 0;
	private health: Record<string, Health> = {};
	private weatherCache: { at: number; data: unknown } | null = null;
	private osToken: { token: string; until: number } | null = null;
	/**
	 * Recent track of every aircraft, so pages can replay traffic REPLAY_MS behind live and only
	 * ever move between positions they already know. Sample: [t, x, y, alt, track, speed, ground].
	 */
	private history = new Map<string, { info: Plane; s: number[][] }>();
	private lastViewer = 0;

	async fetch(req: Request): Promise<Response> {
		const { pathname } = new URL(req.url);
		try {
			if (pathname === "/api/live") {
				const since = Number(new URL(req.url).searchParams.get("since")) || 0;
				return json(await this.live(since), 1);
			}
			if (pathname === "/api/ingest" && req.method === "POST") return await this.ingest(req);
			if (pathname === "/api/weather") return json(await this.weather(), 120);
			if (pathname === "/api/health") {
				const enrichers: Record<string, unknown> = {};
				for (const e of ENRICHERS)
					enrichers[e.name] = {
						enabled: e.enabled(this.env),
						monthlyBudget: e.monthlyBudget,
						...(await this.ctx.storage.get<EnrichState>(`enrich:${e.name}`)),
					};
				return json({ ...this.status(), enrichers, board: Object.keys(await this.loadBoard()).length }, 0);
			}
			if (pathname === "/api/board") return json(Object.values(await this.loadBoard()), 60);
		} catch (err) {
			return json({ error: String(err) }, 0, 502);
		}
		return json({ error: "not found" }, 60, 404);
	}

	private status() {
		return {
			lastPoll: this.lastPoll,
			failures: this.failures,
			source: this.snapshot?.source,
			aircraft: this.snapshot?.aircraft.length ?? 0,
			relay: { push: this.health["relay-push"] ?? null, pull: !!this.env.RELAY_URL, fresh: Date.now() - this.relayAt < RELAY_FRESH_MS },
			sources: SOURCES.map((s) => ({
				name: s.name,
				enabled: s.enabled(this.env),
				minIntervalMs: minInterval(s, this.env),
				...this.health[s.name],
			})),
		};
	}

	/* ------------------------------------------------------------------------------------------
	 * Budgeted enrichment: paid APIs with small free tiers. Each run is counted per calendar month
	 * in DO storage, so a free quota can never be exceeded however often the page is opened.
	 * ---------------------------------------------------------------------------------------- */

	private board: Record<string, BoardEntry> | null = null;
	private enriching: Promise<void> | null = null;

	private async loadBoard() {
		this.board ??= (await this.ctx.storage.get<Record<string, BoardEntry>>("board")) ?? {};
		return this.board;
	}

	private async maybeEnrich() {
		if (this.enriching) return;
		this.enriching = (async () => {
			const month = new Date().toISOString().slice(0, 7);
			for (const e of ENRICHERS) {
				if (!e.enabled(this.env)) continue;
				const key = `enrich:${e.name}`;
				const st = (await this.ctx.storage.get<EnrichState>(key)) ?? { last: 0, month, used: 0 };
				if (st.month !== month) Object.assign(st, { month, used: 0 });
				if (Date.now() - st.last < e.everyMs || st.used + e.cost > e.monthlyBudget) continue;
				st.last = Date.now();
				st.used += e.cost;
				await this.ctx.storage.put(key, st); // count before calling: a crash must not cause a retry storm
				try {
					const entries = await e.run(this.env);
					const board = await this.loadBoard();
					const cutoff = Date.now() - 18 * 3600_000;
					for (const [k, v] of Object.entries(board)) if (v.at < cutoff) delete board[k];
					for (const n of entries) board[n.callsign] = { ...board[n.callsign], ...stripEmpty(n) };
					await this.ctx.storage.put("board", board);
					st.error = undefined;
				} catch (err) {
					st.error = String(err);
				}
				await this.ctx.storage.put(key, st);
			}
		})().finally(() => (this.enriching = null));
	}

	/** Poll on demand: the first request after POLL_MS refreshes, everyone else shares the result. */
	private async live(since: number) {
		const now = Date.now();
		this.lastViewer = now;
		this.ctx.waitUntil(this.maybeEnrich());
		this.ctx.waitUntil(this.keepWarm());
		if (!this.snapshot || now - this.lastPoll >= POLL_MS) {
			this.inflight ??= this.poll().finally(() => (this.inflight = null));
			if (!this.snapshot || now - this.snapshot.now > 30_000) await this.inflight;
		}
		const snap = this.snapshot ?? { now, aircraft: [], source: "none" };
		// Positions newer than what this page already has; everything we hold on its first request.
		const current = new Set(snap.aircraft.map((p) => p.hex));
		const trails: Record<string, { s: number[][]; info?: Plane }> = {};
		let oldest = now;
		for (const [hex, h] of this.history) {
			if (h.s.length) oldest = Math.min(oldest, h.s[0][0]);
			const s = since ? h.s.filter((x) => x[0] > since) : h.s;
			if (!s.length) continue;
			trails[hex] = current.has(hex) ? { s } : { s, info: h.info };
		}
		return { ...snap, now, oldest, trails };
	}

	/**
	 * Keep polling for a while after the last viewer leaves, so the replay buffer is already full
	 * for the next person to arrive. Each source still keeps its own minimum interval.
	 */
	private async keepWarm() {
		if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + POLL_MS);
	}

	async alarm() {
		const now = Date.now();
		if (now - this.lastViewer > WARM_MS) return; // nobody watching: let the object sleep
		if (now - this.lastPoll >= POLL_MS) {
			this.inflight ??= this.poll().finally(() => (this.inflight = null));
			await this.inflight;
		}
		await this.ctx.storage.setAlarm(Date.now() + POLL_MS);
	}

	private record(aircraft: Plane[], at: number) {
		for (const p of aircraft) {
			let h = this.history.get(p.hex);
			if (!h) this.history.set(p.hex, (h = { info: p, s: [] }));
			h.info = p;
			const last = h.s[h.s.length - 1];
			if (last && p.seenAt <= last[0]) continue;
			h.s.push([
				Math.round(p.seenAt),
				Math.round(p.pos[0]),
				Math.round(p.pos[1]),
				Math.round(p.alt),
				Math.round(p.track),
				Math.round(p.speed),
				p.ground ? 1 : 0,
			]);
		}
		const cutoff = at - HISTORY_MS;
		for (const [hex, h] of this.history) {
			while (h.s.length && h.s[0][0] < cutoff) h.s.shift();
			if (!h.s.length) this.history.delete(hex);
		}
	}

	/**
	 * Round-robin over the sources that are due, falling through to the next if one fails. Each
	 * keeps its own minimum interval and cooldown (long after a 429/403), so together we refresh
	 * every POLL_MS while no single free feed is asked more often than its terms allow.
	 */
	/** When the relay last delivered; while it is fresh it is the only source. */
	private relayAt = 0;

	/**
	 * Traffic pushed by the relay: { source, ac: [readsb aircraft] }. Same pipeline as a poll, so
	 * the page cannot tell the difference except by the source name. Answers whether anyone is
	 * watching, so the relay can slow down when nobody is.
	 */
	private async ingest(req: Request) {
		const token = this.env.RELAY_TOKEN;
		const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
		const enc = new TextEncoder();
		const a = enc.encode(given);
		const b = enc.encode(token ?? "");
		if (!token || a.byteLength !== b.byteLength || !crypto.subtle.timingSafeEqual(a, b)) return json({ error: "unauthorized" }, 0, 401);
		if (Number(req.headers.get("content-length") ?? 0) > 1_000_000) return json({ error: "too large" }, 0, 413);
		const body = (await req.json()) as { source?: string; ac?: unknown[] };
		if (!Array.isArray(body.ac) || body.ac.length > 3000) return json({ error: "bad body" }, 0, 400);
		const at = Date.now();
		const name = `${String(body.source ?? "relay").replace(/[^\w. -]/g, "").slice(0, 30)} (relay)`;
		const aircraft = readsb(body, at).filter((p): p is Plane => !!p && Math.hypot(p.pos[0], p.pos[1]) < RADIUS_NM * 1852);
		const board = await this.loadBoard();
		for (const p of aircraft) enrich(p, board[p.callsign]);
		lookUpRoutes(aircraft);
		const parked = await this.updateParked(aircraft, at);
		this.record(aircraft, at);
		this.snapshot = { now: at, aircraft, source: name, parked };
		this.relayAt = at;
		this.lastPoll = at;
		this.failures = 0;
		const h = (this.health["relay-push"] ??= { last: 0, until: 0, ok: 0, fail: 0, status: 0 });
		h.last = at;
		h.ok++;
		h.status = 200;
		return json({ ok: true, aircraft: aircraft.length, watching: at - this.lastViewer < WARM_MS }, 0);
	}

	private async poll() {
		this.lastPoll = Date.now();
		// While the relay is fresh (pushed or pulled) it is the only source; it is always asked first.
		const fresh = Date.now() - this.relayAt < RELAY_FRESH_MS;
		const order = SOURCES.map((_, k) => (this.cursor + k) % SOURCES.length).sort((a, b) => Number(SOURCES[b].name === "relay") - Number(SOURCES[a].name === "relay"));
		for (const i of order) {
			const src = SOURCES[i];
			if (fresh && src.name !== "relay") continue;
			const st = (this.health[src.name] ??= { last: 0, until: 0, ok: 0, fail: 0, status: 0 });
			const now = Date.now();
			if (!src.enabled(this.env) || now < st.until || now - st.last < minInterval(src, this.env)) continue;
			st.last = now;
			try {
				const req = await src.request(this.env, this);
				req.headers.set("user-agent", UA);
				req.headers.set("accept", "application/json");
				// OpenSky can be slow to answer; everyone else gets 6 s.
				const res = await fetch(req, { signal: AbortSignal.timeout(src.name === "opensky" ? 12_000 : 6000) });
				st.status = res.status;
				if (!res.ok) {
					const retryAfter = (Number(res.headers.get("retry-after")) || 0) * 1000;
					// 403/401: blocked or key needed, retry rarely. 429: rate-limited, pause briefly.
					const cool = res.status === 403 || res.status === 401 ? 10 * 60_000 : res.status === 429 ? 60_000 : 20_000;
					throw Object.assign(new Error(`HTTP ${res.status}`), { cool: Math.max(retryAfter, cool) });
				}
				const at = Date.now();
				const aircraft = src.parse(await res.json(), at).filter((p): p is Plane => p !== null);
				const board = await this.loadBoard();
				for (const p of aircraft) enrich(p, board[p.callsign]);
		lookUpRoutes(aircraft);
				const parked = await this.updateParked(aircraft, at);
				this.record(aircraft, at);
				this.snapshot = { now: at, aircraft, source: src.name, parked };
				st.ok++;
				st.error = undefined;
				this.failures = 0;
				this.cursor = (i + 1) % SOURCES.length;
				if (src.name === "relay") this.relayAt = at;
				return;
			} catch (err: any) {
				st.fail++;
				st.error = String(err?.message ?? err);
				st.until = Date.now() + (err?.cool ?? 30_000);
				console.warn("poll failed", src.name, st.error);
			}
		}
		this.failures++;
	}

	private async updateParked(aircraft: Plane[], at: number) {
		this.parked ??= new Map(Object.entries((await this.ctx.storage.get<Record<string, Plane & { parkedAt: number }>>("parked")) ?? {}));
		const now = new Set(aircraft.map((p) => p.hex));
		// Seen again: it is live, no longer parked.
		for (const hex of now) this.parked.delete(hex);
		// Gone since the last snapshot while slow on the ground near the terminal: assume it parked.
		for (const p of this.snapshot?.aircraft ?? []) {
			if (now.has(p.hex) || !p.ground || p.speed > 8) continue;
			if (Math.hypot(p.pos[0], p.pos[1]) > 3500 || at - p.seenAt > 120_000) continue;
			this.parked.set(p.hex, { ...p, parkedAt: at });
		}
		for (const [hex, p] of this.parked) if (at - p.parkedAt > 10 * 3600_000) this.parked.delete(hex);
		if (at - this.parkedSavedAt > 60_000) {
			this.parkedSavedAt = at;
			await this.ctx.storage.put("parked", Object.fromEntries(this.parked));
		}
		return [...this.parked.values()];
	}

	/** OAuth2 client-credentials token for OpenSky, if configured; cached until shortly before expiry. */
	async openSkyToken(): Promise<string | null> {
		const client = openSkyClient(this.env);
		if (!client) return null;
		const { id, secret } = client;
		if (this.osToken && Date.now() < this.osToken.until) return this.osToken.token;
		const res = await fetch(
			"https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token",
			{
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
				signal: AbortSignal.timeout(8000),
			},
		).catch((err) => {
			throw new Error(`OpenSky token: ${err?.message ?? err}`);
		});
		if (!res.ok) throw new Error(`OpenSky token: HTTP ${res.status}`);
		const j = (await res.json()) as { access_token: string; expires_in: number };
		this.osToken = { token: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
		return j.access_token;
	}

	/** METAR (the airport's own observation) plus Open-Meteo for rain, visibility and sun times. */
	private async weather() {
		const now = Date.now();
		if (this.weatherCache && now - this.weatherCache.at < WEATHER_TTL_MS) return this.weatherCache.data;
		const [metar, meteo] = await Promise.allSettled([
			fetch("https://aviationweather.gov/api/data/metar?ids=VECC&format=json", {
				headers: { "user-agent": UA },
			}).then((r) => (r.ok ? r.json() : Promise.reject(r.status))),
			fetch(
				`https://api.open-meteo.com/v1/forecast?latitude=${ARP.lat}&longitude=${ARP.lon}` +
					"&current=temperature_2m,relative_humidity_2m,precipitation,rain,visibility,cloud_cover,weather_code,wind_speed_10m,wind_direction_10m,is_day" +
					"&daily=sunrise,sunset&timezone=Asia%2FKolkata&forecast_days=1",
				{ headers: { "user-agent": UA } },
			).then((r) => (r.ok ? r.json() : Promise.reject(r.status))),
		]);
		const m = metar.status === "fulfilled" ? (metar.value as any[])[0] : null;
		const o = meteo.status === "fulfilled" ? (meteo.value as any) : null;
		const data = {
			metar: m
				? {
						raw: m.rawOb,
						time: m.reportTime ?? m.obsTime,
						tempC: m.temp,
						dewpointC: m.dewp,
						windDir: m.wdir,
						windKt: m.wspd,
						gustKt: m.wgst ?? null,
						visibility: m.visib,
						wx: m.wxString ?? "",
						category: m.fltCat ?? "",
						clouds: m.clouds ?? [],
					}
				: null,
			current: o?.current ?? null,
			sunrise: o?.daily?.sunrise?.[0] ?? null,
			sunset: o?.daily?.sunset?.[0] ?? null,
			runway: runwayInUse(m?.wdir, m?.wspd),
		};
		// Keep a stale copy rather than nothing if both upstreams fail.
		if (m || o || !this.weatherCache) this.weatherCache = { at: now, data };
		return this.weatherCache.data;
	}
}

/* ----------------------------------------------------------------------------------------------
 * Normalisation & enrichment
 * -------------------------------------------------------------------------------------------- */

/** Callsigns arrive space- or '@'-padded, sometimes all padding. */
function cleanCallsign(raw: unknown): string {
	return String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function local(lat: number, lon: number): [number, number] {
	return [
		Math.round((lon - ARP.lon) * M_PER_DEG_LON * 10) / 10,
		Math.round(-(lat - ARP.lat) * M_PER_DEG_LAT * 10) / 10,
	];
}

function fromReadsb(a: any, at: number): Plane | null {
	if (a.lat == null || a.lon == null) return null;
	if ((a.seen_pos ?? 0) > 30) return null;
	const ground = a.alt_baro === "ground";
	return {
		hex: a.hex,
		callsign: cleanCallsign(a.flight),
		reg: a.r,
		type: a.t,
		desc: a.desc,
		category: a.category,
		pos: local(a.lat, a.lon),
		alt: ground ? 0 : Math.max(0, Number(a.alt_baro ?? a.alt_geom ?? 0)),
		ground,
		speed: a.gs ?? 0,
		track: a.track ?? a.true_heading ?? 0,
		climb: a.baro_rate ?? a.geom_rate ?? 0,
		squawk: a.squawk,
		seenAt: Math.round(at - (a.seen_pos ?? 0) * 1000),
	};
}

/** OpenSky state vector: [icao24, callsign, country, timePos, lastContact, lon, lat, baroAlt(m), onGround, velocity(m/s), track, vRate(m/s), sensors, geoAlt, squawk, spi, posSource, category] */
function fromOpenSky(s: any[], at: number): Plane | null {
	if (s[5] == null || s[6] == null) return null;
	const ground = !!s[8];
	const timePos = s[3] ? s[3] * 1000 : at;
	if (at - timePos > 60_000) return null;
	return {
		hex: s[0],
		callsign: cleanCallsign(s[1]),
		pos: local(s[6], s[5]),
		alt: ground ? 0 : Math.max(0, Math.round((s[7] ?? s[13] ?? 0) * 3.28084)),
		ground,
		speed: Math.round((s[9] ?? 0) * 1.94384),
		track: s[10] ?? 0,
		climb: Math.round((s[11] ?? 0) * 196.85),
		squawk: s[14] ?? undefined,
		seenAt: timePos,
	};
}

const R = ROUTES as unknown as {
	routes: Record<string, string>;
	airports: Record<string, [string, string, string, string]>;
	airlines: Record<string, [string, string]>;
};

function airport(icao: string): Airport {
	const a = R.airports[icao];
	return { icao, iata: a?.[0] ?? "", name: a?.[1] ?? icao, city: a?.[2] ?? "", country: a?.[3] ?? "" };
}

const BY_IATA = new Map(Object.entries(R.airports).map(([icao, a]) => [a[0], icao]));
BY_IATA.set("CCU", "VECC");

function airportIata(iata: string): Airport {
	const icao = BY_IATA.get(iata);
	return icao ? airport(icao) : { icao: "", iata, name: iata, city: "", country: "" };
}

/**
 * Routes for callsigns the bundled table does not know, from adsbdb.com (free, no key, community
 * maintained). Looked up one at a time, at most one a second, and remembered: a day for an
 * answer, six hours for "unknown", so each callsign costs a request or two a day at most.
 */
const LOOKED_UP = new Map<string, { route: Route | null; until: number }>();
const toLookUp = new Set<string>();
let lookingUp = false;

function lookUpRoutes(aircraft: Plane[]) {
	const now = Date.now();
	for (const p of aircraft) {
		if (p.route || !/^[A-Z]{3}\d/.test(p.callsign) || toLookUp.size > 50) continue;
		const known = LOOKED_UP.get(p.callsign);
		if (!known || known.until < now) toLookUp.add(p.callsign);
	}
	if (lookingUp || !toLookUp.size) return;
	lookingUp = true;
	(async () => {
		for (const cs of toLookUp) {
			toLookUp.delete(cs);
			try {
				const res = await fetch(`https://api.adsbdb.com/v0/callsign/${cs}`, {
					headers: { "user-agent": UA, accept: "application/json" },
					signal: AbortSignal.timeout(6000),
				});
				if (res.status === 429) {
					await new Promise((r) => setTimeout(r, 60_000));
					continue;
				}
				const j = (await res.json()) as { response?: { flightroute?: { origin?: AdsbdbAirport; destination?: AdsbdbAirport } } | string };
				const fr = typeof j.response === "object" ? j.response.flightroute : undefined;
				const route = fr?.origin && fr.destination ? { from: fromAdsbdb(fr.origin), to: fromAdsbdb(fr.destination) } : null;
				LOOKED_UP.set(cs, { route, until: Date.now() + (route ? 24 : 6) * 3600_000 });
			} catch (err) {
				console.warn("adsbdb", cs, String(err));
			}
			await new Promise((r) => setTimeout(r, 1100));
		}
	})().finally(() => (lookingUp = false));
}

type AdsbdbAirport = { icao_code?: string; iata_code?: string; name?: string; municipality?: string; country_name?: string };
function fromAdsbdb(a: AdsbdbAirport): Airport {
	const icao = a.icao_code ?? "";
	// Prefer our own table's names (shorter, consistent), else adsbdb's.
	if (R.airports[icao]) return airport(icao);
	return { icao, iata: a.iata_code ?? "", name: a.name ?? icao, city: a.municipality ?? "", country: a.country_name ?? "" };
}

function enrich(p: Plane, live?: BoardEntry) {
	const op = /^[A-Z]{3}(?=\d)/.exec(p.callsign)?.[0];
	if (op) {
		const al = R.airlines[op];
		p.airline = { icao: op, iata: al?.[0] ?? "", name: al?.[1] ?? "" };
	}
	const codes = R.routes[p.callsign]?.split("-");
	if (codes && codes.length >= 2) {
		p.route = { from: airport(codes[0]), to: airport(codes[codes.length - 1]) };
		if (codes.length > 2) p.route.via = codes.slice(1, -1).map(airport);
		// Multi-leg routes: pick the leg that touches CCU.
		const k = codes.indexOf("VECC");
		if (codes.length > 2 && k >= 0) {
			p.route = k === 0 ? { from: airport(codes[0]), to: airport(codes[1]) } : { from: airport(codes[k - 1]), to: airport(codes[k]) };
			// The same callsign departs CCU onward too: decide by vertical motion below.
			if (k > 0 && k < codes.length - 1 && p.climb > 300) p.route = { from: airport(codes[k]), to: airport(codes[k + 1]) };
		}
	}
	if (!p.route) p.route = LOOKED_UP.get(p.callsign)?.route ?? undefined;
	// Today's real data (AirLabs / FR24 / aviationstack) beats schedule-derived guesses.
	if (live?.from && live.to) p.route = { from: airportIata(live.from), to: airportIata(live.to) };
	if (live) {
		p.flight = live.flight;
		p.gate = live.gate;
		p.terminal = live.terminal;
		p.belt = live.belt;
		p.status = live.status;
		p.delayMin = live.delayMin;
		p.scheduled = live.scheduled;
		p.estimated = live.estimated;
	}
	p.phase = phaseOf(p);
}

function phaseOf(p: Plane): Plane["phase"] {
	if (p.ground || p.alt < 50) return "ground";
	if (p.route?.to?.icao === "VECC") return "arr";
	if (p.route?.from?.icao === "VECC") return "dep";
	const dist = Math.hypot(p.pos[0], p.pos[1]);
	if (p.alt < 8000 && dist < 40_000) return p.climb > 300 ? "dep" : p.climb < -300 ? "arr" : "over";
	return "over";
}

/** Runways are 006°/186° true (AIP). Prefer the main runway: 19L into a southerly wind, else 01R. */
function runwayInUse(dir?: number | string, kt?: number) {
	if (typeof dir !== "number" || !kt || kt < 4) return null; // calm or variable: no inference
	const headwind19 = Math.cos(((dir - 186) * Math.PI) / 180) * kt;
	return headwind19 >= 0 ? "19L" : "01R";
}

/**
 * A photo of one aircraft from Planespotters.net, by registration (or transponder hex). Their
 * terms: show the photographer's name and link to the photo page. Cached for a day at the edge,
 * so each aircraft is looked up at most once a day however many people open it.
 */
async function photo(url: URL, ctx: ExecutionContext): Promise<Response> {
	const reg = (url.searchParams.get("reg") ?? "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 10);
	const hex = (url.searchParams.get("hex") ?? "").toLowerCase().replace(/[^0-9a-f]/g, "").slice(0, 6);
	if (!reg && !hex) return json({ error: "reg or hex needed" }, 3600, 400);
	const key = new Request(`https://tinyccu.com/api/photo?${reg ? `reg=${reg}` : `hex=${hex}`}`);
	const cache = caches.default;
	const hit = await cache.match(key);
	if (hit) return hit;
	let body: { thumb?: string; w?: number; h?: number; link?: string; by?: string } = {};
	try {
		const res = await fetch(`https://api.planespotters.net/pub/photos/${reg ? `reg/${reg}` : `hex/${hex}`}`, {
			headers: { "user-agent": UA, accept: "application/json" },
			signal: AbortSignal.timeout(5000),
		});
		if (res.ok) {
			const j: any = await res.json();
			const p = j?.photos?.[0];
			const t = p?.thumbnail_large ?? p?.thumbnail;
			if (t?.src && p?.link)
				body = { thumb: t.src, w: t.size?.width, h: t.size?.height, link: p.link, by: p.photographer };
		}
	} catch {
		return json({}, 300); // try again later; do not cache the failure for long
	}
	const out = json(body, 86400);
	ctx.waitUntil(cache.put(key, out.clone()));
	return out;
}

function json(body: unknown, maxAge: number, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store",
			"access-control-allow-origin": "*",
		},
	});
}
