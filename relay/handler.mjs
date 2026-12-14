/**
 * The site asks this for CCU's traffic (pull), for hosts that only run code on a request:
 * Vercel (api/ccu.mjs) and Netlify (netlify/functions/ccu.mjs). It needs the shared token in
 * `Authorization: Bearer ...`, fetches adsb.fi (OpenSky as a fallback) and answers in the
 * readsb shape the site already reads.
 */
import { timingSafeEqual } from "node:crypto";
import { fetchCCU } from "./feeds.mjs";

export async function handle(request, env) {
	const token = env.RELAY_TOKEN ?? "";
	const given = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
	const a = Buffer.from(given);
	const b = Buffer.from(token);
	if (!token || a.length !== b.length || !timingSafeEqual(a, b)) return Response.json({ error: "unauthorized" }, { status: 401 });
	try {
		const data = await fetchCCU(env);
		return Response.json(data, { headers: { "cache-control": "no-store" } });
	} catch (err) {
		return Response.json({ error: String(err?.message ?? err) }, { status: 502 });
	}
}
