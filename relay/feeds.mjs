/**
 * The feeds that see CCU's ground traffic, shared by relay.mjs (a long-running program that
 * pushes to the site) and api/ccu.mjs (a Vercel function the site asks). Node 18+, no packages.
 */

export const ARP = { lat: 22.65389, lon: 88.44667 }; // VECC, AAI eAIP AD 2.2
export const RADIUS_NM = 40;
export const UA = "tinyccu-relay (+https://github.com/alokemajumder/tinyccu)";

/** Only the fields the site reads, to keep each push small. */
const KEEP = ["hex", "flight", "r", "t", "desc", "category", "lat", "lon", "alt_baro", "alt_geom", "gs", "track", "true_heading", "baro_rate", "geom_rate", "squawk", "seen_pos"];
const slim = (a) => Object.fromEntries(KEEP.filter((k) => a[k] != null).map((k) => [k, a[k]]));

export async function fromAdsbFi() {
	const res = await fetch(`https://opendata.adsb.fi/api/v3/lat/${ARP.lat}/lon/${ARP.lon}/dist/${RADIUS_NM}`, {
		headers: { "user-agent": UA, accept: "application/json" },
		signal: AbortSignal.timeout(8000),
	});
	if (!res.ok) throw new Error(`adsb.fi HTTP ${res.status}`);
	const j = await res.json();
	return { source: "adsb.fi", ac: (j.ac ?? j.aircraft ?? []).map(slim) };
}

let osToken = null;
async function openSkyToken(id, secret) {
	if (!id || !secret) return null;
	if (osToken && Date.now() < osToken.until) return osToken.token;
	const res = await fetch("https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
		signal: AbortSignal.timeout(8000),
	});
	if (!res.ok) throw new Error(`OpenSky token HTTP ${res.status}`);
	const j = await res.json();
	osToken = { token: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
	return osToken.token;
}

/** OpenSky state vectors, turned into the readsb shape the site already reads. */
export async function fromOpenSky(id, secret) {
	const d = RADIUS_NM / 60;
	const qs = `lamin=${(ARP.lat - d).toFixed(2)}&lomin=${(ARP.lon - d).toFixed(2)}&lamax=${(ARP.lat + d).toFixed(2)}&lomax=${(ARP.lon + d).toFixed(2)}`;
	const token = await openSkyToken(id, secret);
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

/** adsb.fi, falling back to OpenSky when it fails and a client is given. */
export async function fetchCCU({ OPENSKY_CLIENT_ID: id, OPENSKY_CLIENT_SECRET: secret } = {}) {
	try {
		return await fromAdsbFi();
	} catch (err) {
		if (!id || !secret) throw err;
		const data = await fromOpenSky(id, secret);
		return { ...data, note: `${err.message}; used OpenSky` };
	}
}
