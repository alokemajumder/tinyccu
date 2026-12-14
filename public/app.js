// Tiny CCU — client. Canvas 2D diorama of Kolkata airport with live aircraft.
//
// World: metres from the aerodrome reference point, x east, y south. The view is rotated so the
// runways (006°/186° true) run across the screen with the terminal in front, and tilted for a
// diorama look; buildings and aircraft rise "up" the screen by their height.

const ARP = { lat: 22.65389, lon: 88.44667 };
const ROT = (-96 * Math.PI) / 180; // runway heading 006° → pointing left; west (terminal) → down
// The camera looks down at `pitch` degrees: the ground is squashed by sin(pitch), and heights rise
// by cos(pitch). 51° is the classic diorama view; lower looks across the airfield to the horizon.
const PITCH_DEFAULT = 51;
const PITCH_MIN = 30;
const PITCH_MAX = 85;
let pitch = PITCH_DEFAULT;
let pitchGoal = null; // eased tilt change
let TILT = 0.78;
let HEIGHT_K = 0.62; // screen pixels per metre of height, per unit zoom
function setPitch(deg) {
	pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, deg));
	TILT = Math.sin((pitch * Math.PI) / 180);
	HEIGHT_K = Math.cos((pitch * Math.PI) / 180);
}
setPitch(PITCH_DEFAULT);
// Traffic is replayed this far behind live: every aircraft then only moves between positions we
// already know, so nothing is guessed ahead and nothing jumps. The server keeps the history.
const REPLAY_MS = 120_000;
const MIN_DELAY_MS = 9000; // when the server has little history yet (it was idle), start here
let delayMs = null; // current delay; grows to REPLAY_MS by playing slightly slow
let playT = null; // the moment being shown (server clock, ms)
let playAt = 0; // performance.now() of the last playT step
const POLL_MS = 2000;
const KT = 0.514444; // m/s per knot
const FT = 0.3048;

const $ = (s) => document.querySelector(s);
const base = $("#base");
const lights = $("#lights");
const live = $("#live");
let bctx = base.getContext("2d");
let lctx = lights.getContext("2d");
const ctx = live.getContext("2d");

let W = 0;
let H = 0;
let DPR = 1;
const PIXEL = 1 / Math.min(window.devicePixelRatio || 1, 2); // map pixels at device resolution: crisp toy blocks
let A = null; // airport.json
const cam = { x: -250, y: -150, z: 0.3 }; // z: CSS px per metre
let baseCam = null; // camera the base layer was last drawn with
let baseTilt = 0.78; // and its tilt
let baseDirty = true;
let lastBaseDraw = 0;

/* --------------------------------------------------------------------------------------------
 * Projection
 * ------------------------------------------------------------------------------------------ */

const cosR = Math.cos(ROT);
const sinR = Math.sin(ROT);

/** Canvas transform for world coordinates under camera c, in device pixels. */
function worldMatrix(c, lift = 0) {
	const z = c.z * DPR;
	const a = z * cosR;
	const cc = -z * sinR;
	const b = z * TILT * sinR;
	const d = z * TILT * cosR;
	const e = (W * DPR) / 2 - (a * c.x + cc * c.y);
	const f = (H * DPR) / 2 - (b * c.x + d * c.y) - lift * z * HEIGHT_K;
	return [a, b, cc, d, e, f];
}

/** World → CSS pixel. */
function toScreen(x, y, c = cam, h = 0) {
	const dx = x - c.x;
	const dy = y - c.y;
	return [
		W / 2 + (dx * cosR - dy * sinR) * c.z,
		H / 2 + (dx * sinR + dy * cosR) * c.z * TILT - h * c.z * HEIGHT_K,
	];
}

/** CSS pixel → world (on the ground). */
function toWorld(sx, sy, c = cam) {
	const rx = (sx - W / 2) / c.z;
	const ry = (sy - H / 2) / (c.z * TILT);
	return [c.x + rx * cosR + ry * sinR, c.y - rx * sinR + ry * cosR];
}

// Base redraws are built off-screen in small time slices and swapped in when complete, so a
// redraw never stalls a frame; meanwhile the previous image is moved and scaled with CSS.
let MARGIN = 0;
const backBase = document.createElement("canvas");
const backLights = document.createElement("canvas");
let baseJob = null;
// If the browser discards a canvas (memory pressure, GPU reset), draw it again.
for (const cv of [base, lights, backBase, backLights])
	cv.addEventListener("contextrestored", () => {
		baseJob = null;
		baseDirty = true;
	});

function resize() {
	DPR = Math.min(window.devicePixelRatio || 1, 2);
	W = window.innerWidth;
	H = window.innerHeight;
	live.width = Math.round(W * DPR);
	live.height = Math.round(H * DPR);
	// The map is pixel art: drawn at 1/PIXEL resolution and shown with nearest-neighbour scaling.
	MARGIN = Math.round(Math.max(W, H) * 0.2);
	for (const cv of [base, backBase]) {
		cv.width = Math.ceil((W + 2 * MARGIN) / PIXEL);
		cv.height = Math.ceil((H + 2 * MARGIN) / PIXEL);
	}
	// Glows are soft: half resolution is indistinguishable and a quarter of the memory.
	for (const cv of [lights, backLights]) {
		cv.width = Math.ceil((W + 2 * MARGIN) / PIXEL / 2);
		cv.height = Math.ceil((H + 2 * MARGIN) / PIXEL / 2);
	}
	for (const cv of [base, lights])
		Object.assign(cv.style, {
			left: `${-MARGIN}px`,
			top: `${-MARGIN}px`,
			right: "auto",
			bottom: "auto",
			width: `${W + 2 * MARGIN}px`,
			height: `${H + 2 * MARGIN}px`,
		});
	baseJob = null;
	baseDirty = true;
}

/* --------------------------------------------------------------------------------------------
 * Sky: sun elevation (NOAA-style approximation) → night factor
 * ------------------------------------------------------------------------------------------ */

function sunElevation(ms, lat, lon) {
	const rad = Math.PI / 180;
	const n = ms / 86400000 - 10957.5;
	const g = (357.528 + 0.9856003 * n) * rad;
	const L = (280.46 + 0.9856474 * n + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
	const e = (23.439 - 0.0000004 * n) * rad;
	const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
	const dec = Math.asin(Math.sin(e) * Math.sin(L));
	const gmst = 18.697374558 + 24.06570982441908 * n;
	const ha = (gmst * 15 + lon) * rad - ra;
	const s = Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha);
	return Math.asin(s) / rad;
}

const QS = new URLSearchParams(location.search);
const HOUR = QS.has("hour") ? Number(QS.get("hour")) : null; // ?hour=13 previews another time of day (IST)

/** Sun azimuth (degrees from north, clockwise) at ARP. */
function sunAzimuth(ms, lat, lon) {
	const rad = Math.PI / 180;
	const n = ms / 86400000 - 10957.5;
	const g = (357.528 + 0.9856003 * n) * rad;
	const L = (280.46 + 0.9856474 * n + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
	const e = (23.439 - 0.0000004 * n) * rad;
	const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
	const dec = Math.asin(Math.sin(e) * Math.sin(L));
	const gmst = 18.697374558 + 24.06570982441908 * n;
	const ha = (gmst * 15 + lon) * rad - ra;
	const az = Math.atan2(-Math.sin(ha), Math.tan(dec) * Math.cos(lat * rad) - Math.sin(lat * rad) * Math.cos(ha));
	return (az / rad + 360) % 360;
}

function skyTime() {
	if (HOUR == null) return Date.now();
	// ?hour=H previews that IST hour today (IST = UTC+5:30).
	const d = new Date();
	return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0) + (HOUR - 5.5) * 3600_000;
}

function nightFactor() {
	const el = sunElevation(skyTime(), ARP.lat, ARP.lon);
	// Full day above +6°, full night below -8°.
	return Math.min(1, Math.max(0, (6 - el) / 14));
}

/**
 * The sky's phase and its colour grade. Dawn and dusk differ in hue: rising sun is pink-peach,
 * setting sun orange-magenta; golden hour is a warm wash; night is deep blue.
 */
function sky() {
	const t = skyTime();
	const el = sunElevation(t, ARP.lat, ARP.lon);
	const rising = sunElevation(t + 600_000, ARP.lat, ARP.lon) > el;
	const az = sunAzimuth(t, ARP.lat, ARP.lon);
	let phase;
	if (el < -8) phase = "night";
	else if (el < 2) phase = rising ? "dawn" : "dusk";
	else if (el < 14) phase = rising ? "morning" : "golden";
	else phase = "day";
	const night = Math.min(1, Math.max(0, (6 - el) / 14));
	// Warm tint strongest with the sun near the horizon, fading by 18°.
	const warm = el > -6 && el < 18 ? Math.max(0, 1 - Math.abs(el - 1) / 17) : 0;
	const tint = rising ? [255, 168, 150] : [255, 140, 70];
	return { el, az, rising, phase, night, warm, tint };
}
const PHASE_LABEL = { night: "☾ Night", dawn: "◐ Dawn", morning: "☀ Morning", day: "☀ Day", golden: "☀ Golden hour", dusk: "◑ Dusk" };

/* --------------------------------------------------------------------------------------------
 * Base layer: ground, water, roads, airfield, buildings. Redrawn only when the camera settles.
 * ------------------------------------------------------------------------------------------ */

const REAL = !document.documentElement.classList.contains("retro");
const INK = REAL ? "rgba(22,24,28,0.55)" : "#1a1a1a";
const C = {
	land: "#8fb85a",
	airfield: "#a3cc68",
	green: "#6e9f45",
	water: "#3f76e4",
	waterEdge: INK,
	road: "#d8c88f",
	roadEdge: "#a8955e",
	trunk: "#a5a5a5",
	trunkEdge: "#6b6b6b",
	rail: "#8c8577",
	metro: "#e1b10e",
	apron: "#9e9e9e",
	apronEdge: INK,
	taxiway: "#878787",
	taxiLine: "#ffd400",
	runway: "#4d4d4d",
	runwayEdge: INK,
	mark: "#ffffff",
	roof: "#b08a52",
	wall: "#7d5f34",
	termRoof: "#bfe3f2",
	termWall: "#4f8fb0",
	hangarRoof: "#d0d0d0",
	hangarWall: "#8a8a8a",
};

// Realistic: satellite ground, asphalt and concrete, muted roofs.
if (REAL)
	Object.assign(C, {
		land: "#3d4036",
		airfield: "#5d6248",
		water: "#26343c",
		apron: "#8b8e92",
		apronEdge: "rgba(25,27,31,0.35)",
		taxiway: "#4a4d52",
		taxiLine: "#d9b44a",
		runway: "#2c2f33",
		runwayEdge: "rgba(18,20,24,0.5)",
		mark: "#e8eaec",
		roof: "#9b988f",
		wall: "#6c6a64",
		termRoof: "#c4c8cd",
		termWall: "#76828c",
		hangarRoof: "#b3b7bc",
		hangarWall: "#767b82",
	});
let ground = null; // { img, x0, y0, x1, y1 } Sentinel-2 texture, when loaded

function pathPoly(g, pts) {
	g.moveTo(pts[0][0], pts[0][1]);
	for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
	g.closePath();
}
function pathLine(g, pts) {
	g.moveTo(pts[0][0], pts[0][1]);
	for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
}

/** World bounding box of what is on screen (with a margin), for culling. */
function viewBounds(c, margin = 200) {
	const corners = [
		toWorld(0, 0, c),
		toWorld(W, 0, c),
		toWorld(0, H, c),
		toWorld(W, H, c),
	];
	const xs = corners.map((p) => p[0]);
	const ys = corners.map((p) => p[1]);
	// Tall things drawn below the screen can poke up into it.
	return [Math.min(...xs) - margin, Math.min(...ys) - margin - 400, Math.max(...xs) + margin, Math.max(...ys) + margin + 400];
}
function bboxOf(pts) {
	let x0 = Infinity;
	let y0 = Infinity;
	let x1 = -Infinity;
	let y1 = -Infinity;
	for (const [x, y] of pts) {
		if (x < x0) x0 = x;
		if (y < y0) y0 = y;
		if (x > x1) x1 = x;
		if (y > y1) y1 = y;
	}
	return [x0, y0, x1, y1];
}
const visible = (bb, v) => !(bb[2] < v[0] || bb[0] > v[2] || bb[3] < v[1] || bb[1] > v[3]);

function prepare(a) {
	// Precompute bounding boxes, areas, depth order and lookup grids once.
	const depth = (pts) => {
		let s = 0;
		for (const [x, y] of pts) s += x * sinR + y * cosR;
		return s / pts.length;
	};
	const area = (pts) => {
		let s = 0;
		for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]);
		return Math.abs(s / 2);
	};
	// The airport is the subject: keep only a thin band of neighbourhood around the airfield,
	// and within it drop sheds under 100 m².
	const fb = a.boundary.map(bboxOf).reduce((m, b) => [Math.min(m[0], b[0]), Math.min(m[1], b[1]), Math.max(m[2], b[2]), Math.max(m[3], b[3])]);
	a.field = fb;
	const near = (bb, m) => bb[2] > fb[0] - m && bb[0] < fb[2] + m && bb[3] > fb[1] - m && bb[1] < fb[3] + m;
	a.buildings = a.buildings
		.map((b) => ({ ...b, bb: bboxOf(b.poly), d: depth(b.poly), area: area(b.poly) }))
		.filter((b) => b.area >= 100 && near(b.bb, 120));
	a.water = a.water.filter((w) => near(bboxOf(w), 150));
	a.green = a.green.filter((g) => near(bboxOf(g.poly), 150));
	a.roads = a.roads.filter((r) => ["trunk", "primary", "motorway", "secondary"].includes(r.cls) || near(bboxOf(r.line), 120));
	for (const t of a.terminals) Object.assign(t, { bb: bboxOf(t.poly), d: depth(t.poly), kind: "terminal" });
	for (const t of a.hangars) Object.assign(t, { bb: bboxOf(t.poly), d: depth(t.poly), kind: "hangar" });
	// Roofs: a quiet whitewash-and-terracotta palette so the airport stays the subject.
	// Block roofs: planks, brick, stone, sandstone, terracotta.
	const ROOFS = REAL
		? ["#a29e95", "#8f8b84", "#b3ab9d", "#8c6f60", "#9a9ea3", "#7c746a", "#b9b3a7", "#a07a62"]
		: ["#b08a52", "#9c7444", "#9b5c48", "#8c8c8c", "#d6cc9a", "#b5643a"];
	a.buildings.forEach((b, i) => (b.roof = ROOFS[Math.floor(rnd(i + 0.5) * ROOFS.length)]));
	a.water = a.water.map((w) => ({ poly: w, bb: bboxOf(w) }));
	for (const g of a.green) g.bb = bboxOf(g.poly);
	a.trees = makeTrees(a);
	a.solids = [...a.buildings, ...a.terminals, ...a.hangars, ...a.trees].sort((p, q) => p.d - q.d);
	for (const r of a.roads) r.bb = bboxOf(r.line);
	for (const r of a.rail) r.bb = bboxOf(r.line);

	// Snap grid of taxiway and runway centreline segments (50 m cells).
	const segs = [];
	for (const t of a.taxiways) for (let i = 1; i < t.line.length; i++) segs.push([t.line[i - 1], t.line[i], t.ref, false]);
	for (const r of a.runways) segs.push([r.line[0], r.line[1], r.ref, true]);
	for (const s of a.stands) if (s.lead) segs.push([s.lead[0], s.lead[s.lead.length - 1], `bay ${s.ref}`, false]);
	a.segGrid = new Map();
	for (const s of segs) {
		const [x0, y0, x1, y1] = bboxOf([s[0], s[1]]);
		for (let gx = Math.floor(x0 / 50); gx <= Math.floor(x1 / 50); gx++)
			for (let gy = Math.floor(y0 / 50); gy <= Math.floor(y1 / 50); gy++) {
				const k = gx * 100000 + gy;
				if (!a.segGrid.has(k)) a.segGrid.set(k, []);
				a.segGrid.get(k).push(s);
			}
	}
}

/** A comic halftone: ink dots on transparency, used for shadows. */
let halftone = null;
function halftonePattern(g, alpha) {
	if (!halftone) {
		const c = document.createElement("canvas");
		c.width = c.height = 6 * DPR;
		const h = c.getContext("2d");
		h.fillStyle = INK;
		h.beginPath();
		h.arc(1.5 * DPR, 1.5 * DPR, 1.1 * DPR, 0, Math.PI * 2);
		h.arc(4.5 * DPR, 4.5 * DPR, 1.1 * DPR, 0, Math.PI * 2);
		h.fill();
		halftone = c;
	}
	g.save();
	g.globalAlpha = alpha;
	const pat = g.createPattern(halftone, "repeat");
	g.restore();
	return pat;
}

/** Ink a closed screen-space outline with a slightly offset second pass, like a quick pen sketch. */
function inkPoly(g, pts, w, seed) {
	g.strokeStyle = INK;
	g.lineWidth = Math.max(1, w * DPR);
	g.beginPath();
	g.moveTo(pts[0][0] * DPR, pts[0][1] * DPR);
	for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0] * DPR, pts[i][1] * DPR);
	g.closePath();
	g.stroke();
	return;
	const j = 0.6 + rnd(seed) * 0.6;
	g.globalAlpha = 0.35;
	g.lineWidth = w * 0.6 * DPR;
	g.beginPath();
	g.moveTo((pts[0][0] + j) * DPR, (pts[0][1] - j) * DPR);
	for (let i = 1; i < pts.length; i++) g.lineTo((pts[i][0] + j * (i % 2 ? -1 : 1)) * DPR, (pts[i][1] + j) * DPR);
	g.stroke();
	g.globalAlpha = 1;
}

/** Deterministic pseudo-random in [0,1). */
function rnd(i) {
	const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
	return x - Math.floor(x);
}

/** Trees: palms and mango/neem rings around Kolkata's ponds, and scatter in parks. Never on the airfield. */
function makeTrees(a) {
	const out = [];
	const inside = (pt, poly) => {
		let c = false;
		for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
			const [xi, yi] = poly[i];
			const [xj, yj] = poly[j];
			if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
		}
		return c;
	};
	const onAirfield = (pt) => a.boundary.some((b) => inside(pt, b));
	const depth = (x, y) => x * sinR + y * cosR;
	let k = 0;
	const add = (x, y) => {
		k++;
		if (onAirfield([x, y])) return;
		const palm = rnd(k) < 0.35;
		const r = palm ? 3 + rnd(k + 1) * 1.5 : 4 + rnd(k + 2) * 4;
		out.push({ kind: "tree", x, y, r, h: palm ? 10 + rnd(k + 3) * 6 : 7 + rnd(k + 4) * 6, palm, shade: Math.floor(rnd(k + 5) * 4), bb: [x - r, y - r, x + r, y + r], d: depth(x, y) });
	};
	for (const w of a.water) {
		const pts = w.poly;
		for (let i = 1; i < pts.length; i++) {
			const [p, q] = [pts[i - 1], pts[i]];
			const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
			for (let u = 0; u < L; u += 13) {
				const f = u / L;
				add(p[0] + (q[0] - p[0]) * f + (rnd(k + 9) - 0.5) * 6, p[1] + (q[1] - p[1]) * f + (rnd(k + 7) - 0.5) * 6);
			}
		}
	}
	for (const g of a.green) {
		const [x0, y0, x1, y1] = g.bb;
		const n = Math.min(120, Math.floor(((x1 - x0) * (y1 - y0)) / 900));
		for (let i = 0; i < n; i++) {
			const x = x0 + rnd(k + 11) * (x1 - x0);
			const y = y0 + rnd(k + 13) * (y1 - y0);
			if (inside([x, y], g.poly)) add(x, y);
			else k++;
		}
	}
	return out;
}

/** Draw the whole base now (boot, arrival). */
function drawBase() {
	startBaseJob();
	stepBaseJob(Infinity);
}
function startBaseJob() {
	baseDirty = false;
	baseJob = { cam: { ...cam }, tilt: [TILT, HEIGHT_K], it: drawBasePixels(), started: performance.now() };
}
/**
 * Advance the off-screen redraw for at most `budget` ms. While it runs, the drawing code sees the
 * camera, pixel scale, canvas size and contexts it started with, whatever the live view does.
 */
function stepBaseJob(budget) {
	const job = baseJob;
	if (!job) return;
	const liveCam = { ...cam };
	const saved = [DPR, W, H, bctx, lctx, TILT, HEIGHT_K];
	Object.assign(cam, job.cam);
	[TILT, HEIGHT_K] = job.tilt;
	DPR = 1 / PIXEL;
	W += 2 * MARGIN;
	H += 2 * MARGIN;
	bctx = backBase.getContext("2d");
	lctx = backLights.getContext("2d");
	sliceEnd = performance.now() + budget;
	let done = false;
	let failed = false;
	try {
		done = job.it.next().done;
	} catch (err) {
		// Never swap in a half-drawn map: log it and draw again on a later frame.
		console.error("map redraw failed", err);
		failed = true;
	} finally {
		[DPR, W, H, bctx, lctx, TILT, HEIGHT_K] = saved;
		Object.assign(cam, liveCam);
	}
	if (failed) {
		baseJob = null;
		baseDirty = true;
		return;
	}
	if (!done) return;
	// Swap the finished image in.
	for (const [front, back] of [
		[base, backBase],
		[lights, backLights],
	]) {
		const g = front.getContext("2d");
		g.setTransform(1, 0, 0, 1, 0, 0);
		g.clearRect(0, 0, front.width, front.height);
		g.drawImage(back, 0, 0);
	}
	baseCam = job.cam;
	baseTilt = job.tilt[0];
	baseJob = null;
	lastBaseDraw = performance.now();
	placeBase();
}
let sliceEnd = Infinity;

function* drawBasePixels() {
	const g = bctx;
	const z = cam.z;
	const v = viewBounds(cam);
	g.setTransform(1, 0, 0, 1, 0, 0);
	g.fillStyle = C.land;
	g.fillRect(0, 0, base.width, base.height);
	g.setTransform(...worldMatrix(cam));
	g.lineJoin = "round";
	g.lineCap = "round";
	if (REAL && ground) {
		g.imageSmoothingEnabled = true;
		g.imageSmoothingQuality = "low"; // bilinear: the texture is pre-blurred, and "high" stalls the GPU
		g.drawImage(ground.img, ground.x0, ground.y0, ground.x1 - ground.x0, ground.y1 - ground.y0);
	}
	if (!REAL || !ground) yield* drawLandVectors(g, z, v);
	if (performance.now() > sliceEnd) yield;
	yield* drawAirside(g, z, v);
}

/** Flat-colour land: grass, mowing stripes, parks, ponds, roads, rail (retro, or no imagery). */
function* drawLandVectors(g, z, v) {

	// Airfield grass.
	g.fillStyle = C.airfield;
	g.beginPath();
	for (const b of A.boundary) pathPoly(g, b);
	g.fill();

	// Mowing stripes along the runways, clipped to the airfield.
	if (z > 0.1 && A.runways[0]) {
		const [ra, rb] = A.runways[0].line;
		const L = Math.hypot(rb[0] - ra[0], rb[1] - ra[1]);
		const ux = (rb[0] - ra[0]) / L;
		const uy = (rb[1] - ra[1]) / L;
		g.save();
		g.beginPath();
		for (const b of A.boundary) pathPoly(g, b);
		g.clip();
		g.fillStyle = "rgba(255,255,220,0.16)";
		g.beginPath();
		for (let off = -2400; off < 2400; off += 60) {
			const cx = -uy * off;
			const cy = ux * off;
			const p = [
				[cx - ux * 6000, cy - uy * 6000],
				[cx + ux * 6000, cy + uy * 6000],
				[cx + ux * 6000 - uy * 30, cy + uy * 6000 + ux * 30],
				[cx - ux * 6000 - uy * 30, cy - uy * 6000 + ux * 30],
			];
			pathPoly(g, p);
		}
		g.fill();
		g.restore();
	}

	g.fillStyle = C.green;
	g.beginPath();
	for (const p of A.green) if (visible(p.bb, v)) pathPoly(g, p.poly);
	g.fill();

	// Kolkata's ponds.
	g.fillStyle = C.water;
	g.strokeStyle = C.waterEdge;
	g.lineWidth = 1.4 / cam.z;
	g.beginPath();
	for (const w of A.water) if (visible(w.bb, v)) pathPoly(g, w.poly);
	g.fill();
	g.stroke();

	// Roads: casing then fill, minor before major.
	const roadW = { motorway: 22, trunk: 20, primary: 16, secondary: 12, tertiary: 10, residential: 6, unclassified: 6, service: 4 };
	const order = ["service", "residential", "unclassified", "tertiary", "secondary", "primary", "trunk", "motorway"];
	for (const pass of ["edge", "fill"]) {
		for (const cls of order) {
			const lane = cls === "service" || cls === "residential" || cls === "unclassified";
			// Neighbourhood lanes are quiet: no casing, a tint just lighter than the land, and only up close.
			if (lane && (z < 0.3 || pass === "edge" || (cls === "service" && z < 0.6))) continue;
			const big = cls === "trunk" || cls === "motorway" || cls === "primary";
			g.strokeStyle = lane ? "#c2b27c" : pass === "edge" ? (big ? C.trunkEdge : C.roadEdge) : big ? C.trunk : C.road;
			g.lineWidth = (lane ? roadW[cls] * 0.8 : roadW[cls]) + (pass === "edge" ? 3 / z / 1.5 : 0);
			g.beginPath();
			for (const r of A.roads) if (r.cls === cls && visible(r.bb, v)) pathLine(g, r.line);
			g.stroke();
		}
	}

	// Railways (Sealdah–Bangaon line) and the metro (mostly underground: dashed).
	for (const r of A.rail) {
		if (!visible(r.bb, v)) continue;
		g.beginPath();
		pathLine(g, r.line);
		if (r.kind === "subway" || r.kind === "construction") {
			g.setLineDash([18, 14]);
			g.strokeStyle = C.metro;
			g.globalAlpha = 0.7;
			g.lineWidth = 5;
		} else {
			g.setLineDash([]);
			g.strokeStyle = C.rail;
			g.globalAlpha = 1;
			g.lineWidth = 4;
		}
		g.stroke();
	}
	g.setLineDash([]);
	g.globalAlpha = 1;
}

/** Pavement, markings, buildings and everything else on the airfield. */
function* drawAirside(g, z, v) {
	// Aprons.
	g.fillStyle = C.apron;
	g.strokeStyle = C.apronEdge;
	g.lineWidth = 1.6 / cam.z;
	g.beginPath();
	for (const ap of A.aprons) pathPoly(g, ap.poly);
	g.fill();
	g.stroke();

	// Stand pads: every AIP bay gets pavement sized for its largest aircraft, so newer aprons
	// (e.g. Apron 4, bays 101–115) are paved even where OSM has not mapped them yet.
	g.fillStyle = C.apron;
	g.beginPath();
	for (const s of A.stands) {
		const big = /777|747|A300|A 300|B777/.test(s.max || "");
		const len = big ? 74 : 50;
		const wid = big ? 70 : 42;
		const h = ((s.heading ?? 0) * Math.PI) / 180;
		const fx = Math.sin(h);
		const fy = -Math.cos(h);
		// The stand point is near the nose; the pad extends back toward the taxilane.
		const cx = s.at[0] - fx * (len / 2 - 6);
		const cy = s.at[1] - fy * (len / 2 - 6);
		const corners = [
			[-wid / 2, -len / 2],
			[wid / 2, -len / 2],
			[wid / 2, len / 2],
			[-wid / 2, len / 2],
		].map(([u, v]) => [cx + u * -fy + v * fx, cy + u * fx + v * fy]);
		pathPoly(g, corners);
		if (s.lead) {
			// Pave the lead-in too.
			const [p0, p1] = [s.lead[0], s.lead[s.lead.length - 1]];
			const L = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1;
			const nx = -(p1[1] - p0[1]) / L;
			const ny = (p1[0] - p0[0]) / L;
			const w2 = 12;
			pathPoly(g, [
				[p0[0] + nx * w2, p0[1] + ny * w2],
				[p1[0] + nx * w2, p1[1] + ny * w2],
				[p1[0] - nx * w2, p1[1] - ny * w2],
				[p0[0] - nx * w2, p0[1] - ny * w2],
			]);
		}
	}
	g.fill();

	// Taxiways: pavement, then yellow centrelines.
	g.strokeStyle = C.taxiway;
	for (const t of A.taxiways) {
		g.lineWidth = t.width;
		g.beginPath();
		pathLine(g, t.line);
		g.stroke();
	}
	g.strokeStyle = C.taxiLine;
	g.lineWidth = Math.max(0.6, 1.2 / z);
	g.beginPath();
	for (const t of A.taxiways) pathLine(g, t.line);
	g.stroke();

	// Stand lead-in lines and bay numbers.
	g.beginPath();
	for (const s of A.stands) if (s.lead) pathLine(g, s.lead);
	g.stroke();

	for (const r of A.runways) drawRunway(g, r);

	// Hold points.
	g.fillStyle = "#d94b2b";
	for (const h of A.holds) {
		g.beginPath();
		g.arc(h.at[0], h.at[1], 4, 0, Math.PI * 2);
		g.fill();
	}

	// Jet bridges sit on the apron, under the buildings.
	g.strokeStyle = "#8b96a3";
	g.lineWidth = 4;
	g.beginPath();
	for (const j of A.jetBridges) pathLine(g, j.line);
	g.stroke();

	// Bay numbers when close enough to read.
	if (z > 0.55) {
		g.setTransform(1, 0, 0, 1, 0, 0);
		g.font = `600 ${Math.round(9 * DPR)}px ui-sans-serif, system-ui`;
		g.textAlign = "center";
		g.fillStyle = "rgba(60,60,50,0.75)";
		for (const s of A.stands) {
			const [x, y] = toScreen(s.at[0], s.at[1]);
			g.fillText(s.ref, x * DPR, (y + 12) * DPR);
		}
		g.setTransform(...worldMatrix(cam));
	}

	drawTaxiwayNames(g);
	if (performance.now() > sliceEnd) yield;
	yield* drawSolids(g, v);
	drawMosque(g);
	drawTower(g);
	drawSigns(g);
	drawLights();
}

function drawRunway(g, r) {
	const [a, b] = r.line;
	const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
	const ux = (b[0] - a[0]) / len;
	const uy = (b[1] - a[1]) / len;
	const nx = -uy;
	const ny = ux;
	const w = r.width;
	// Runway frame: u along (from the 01 end), v across.
	const P = (u, v2) => [a[0] + ux * u + nx * v2, a[1] + uy * u + ny * v2];
	const quad = (u0, u1, v0, v1) => {
		const p = [P(u0, v0), P(u1, v0), P(u1, v1), P(u0, v1)];
		g.moveTo(p[0][0], p[0][1]);
		for (let i = 1; i < 4; i++) g.lineTo(p[i][0], p[i][1]);
		g.closePath();
	};

	// Shoulders and pavement.
	g.fillStyle = "#a9aaa4";
	g.beginPath();
	quad(-30, len + 30, -w / 2 - 7.5, w / 2 + 7.5);
	g.fill();
	g.strokeStyle = INK;
	g.lineWidth = 2 / cam.z;
	g.stroke();
	g.fillStyle = C.runway;
	g.beginPath();
	quad(0, len, -w / 2, w / 2);
	g.fill();

	// Thresholds (published) for this runway's two ends.
	const ends = r.ref.split("/");
	const thrU = (end) => {
		const t = A.thresholds.find((x) => x.ref === end);
		if (!t) return end.startsWith("01") ? 0 : len;
		return (t.at[0] - a[0]) * ux + (t.at[1] - a[1]) * uy;
	};
	const u01 = thrU(ends[0]);
	const u19 = thrU(ends[1]);

	g.fillStyle = C.mark;
	g.beginPath();
	// Edge lines.
	quad(u01, u19, -w / 2 + 0.5, -w / 2 + 1.4);
	quad(u01, u19, w / 2 - 1.4, w / 2 - 0.5);
	// Centreline: 30 m dashes, 20 m gaps, between the designators.
	for (let u = u01 + 80; u < u19 - 80; u += 50) quad(u, Math.min(u + 30, u19 - 80), -0.45, 0.45);
	// Piano keys: 12 stripes across 45 m.
	for (const [u0, dir] of [
		[u01, 1],
		[u19, -1],
	]) {
		for (let i = 0; i < 6; i++) {
			const off = 3 + i * 3.4;
			quad(u0 + dir * 6, u0 + dir * 36, -off - 1.8, -off);
			quad(u0 + dir * 6, u0 + dir * 36, off, off + 1.8);
		}
		// Aiming point blocks at 400 m, touchdown zone bars every 150 m.
		quad(u0 + dir * 400, u0 + dir * 445, -10, -4);
		quad(u0 + dir * 400, u0 + dir * 445, 4, 10);
		for (let k = 150; k <= 900; k += 150) {
			if (k === 450 || k === 400) continue;
			quad(u0 + dir * k, u0 + dir * (k + 22), -9, -7);
			quad(u0 + dir * k, u0 + dir * (k + 22), 7, 9);
		}
	}
	// Tyre marks in the touchdown zones.
	g.fill();
	g.fillStyle = "rgba(28,28,30,0.35)";
	g.beginPath();
	for (const [u0, dir] of [
		[u01, 1],
		[u19, -1],
	]) {
		for (let i = 0; i < 9; i++) {
			const s0 = 280 + rnd(i + u0) * 300;
			const len2 = 60 + rnd(i * 3 + u0) * 160;
			const off = (rnd(i * 7 + u0) - 0.5) * 9;
			quad(u0 + dir * s0, u0 + dir * (s0 + len2), off - 0.6, off + 0.6);
		}
	}
	g.fill();
	g.fillStyle = C.mark;
	g.beginPath();
	// Threshold bars.
	quad(u01 + 1, u01 + 4, -w / 2 + 1, w / 2 - 1);
	quad(u19 - 4, u19 - 1, -w / 2 + 1, w / 2 - 1);
	g.fill();

	// Displaced-threshold arrows on the pavement before a displaced threshold.
	g.fillStyle = "rgba(244,244,240,0.9)";
	g.beginPath();
	for (const [from, to] of [
		[0, u01],
		[len, u19],
	]) {
		if (Math.abs(to - from) < 30) continue;
		const dir = Math.sign(to - from);
		for (let u = from + dir * 20; dir * (to - u) > 30; u += dir * 60) {
			const tip = P(u + dir * 18, 0);
			const l = P(u, -1.2);
			const rr = P(u, 1.2);
			g.moveTo(l[0], l[1]);
			g.lineTo(tip[0], tip[1]);
			g.lineTo(rr[0], rr[1]);
			g.closePath();
		}
	}
	g.fill();

	// Designators, painted after the piano keys, reading from the approach.
	for (const [u0, dir, label] of [
		[u01, 1, ends[0]],
		[u19, -1, ends[1]],
	]) {
		const at = P(u0 + dir * 75, 0);
		g.save();
		g.translate(at[0], at[1]);
		// Text "up" points along the landing direction.
		g.rotate(Math.atan2(uy * dir, ux * dir) + Math.PI / 2);
		g.fillStyle = C.mark;
		g.font = "bold 18px ui-sans-serif, system-ui";
		g.textAlign = "center";
		g.textBaseline = "middle";
		g.fillText(label, 0, 0);
		g.restore();
	}
}

function* drawSolids(g, v) {
	const z = cam.z;
	const lowDetail = z < 0.22;
	const minArea = z < 0.15 ? 400 : z < 0.3 ? 200 : 0;
	const sk = currentSky;
	skyDrawnFor = sk;
	g.setTransform(1, 0, 0, 1, 0, 0);
	g.lineJoin = "round";
	const items = A.solids.filter((s) => visible(s.bb, v) && !(s.area !== undefined && s.area < minArea) && !(s.kind === "tree" && z < 0.16));

	// Shadows first, all of them, so no shadow lands on a roof drawn earlier. They point away
	// from the sun and lengthen as it sinks; at night there are none. Each one is a solid outline
	// (the hull of the footprint and its offset copy) drawn opaque on a scratch layer, which then
	// goes down once at shadow strength, so overlapping shadows do not darken twice.
	if (sk.el > 1 && !lowDetail) {
		const len = Math.min(4, 1 / Math.tan((Math.max(sk.el, 8) * Math.PI) / 180));
		const b = ((sk.az + 180) * Math.PI) / 180;
		const sx = Math.sin(b) * len;
		const sy = -Math.cos(b) * len;
		// Half resolution: soft edges suit shadows, and it is a quarter of the memory.
		const sw = Math.ceil(g.canvas.width / 2);
		const sh = Math.ceil(g.canvas.height / 2);
		if (shadowCv.width !== sw || shadowCv.height !== sh) {
			shadowCv.width = sw;
			shadowCv.height = sh;
		}
		const sg = shadowCv.getContext("2d");
		sg.setTransform(1, 0, 0, 1, 0, 0);
		sg.clearRect(0, 0, sw, sh);
		sg.setTransform(0.5, 0, 0, 0.5, 0, 0);
		sg.fillStyle = "rgb(20,30,10)";
		let path = new Path2D();
		let n = 0;
		for (const s of items) {
			if (n >= 150) {
				sg.fill(path);
				path = new Path2D();
				n = 0;
				if (performance.now() > sliceEnd) yield;
			}
			if (s.kind === "tree") {
				const [x, y] = toScreen(s.x + sx * s.h * 0.9, s.y + sy * s.h * 0.9);
				path.moveTo((x + s.r * z) * DPR, y * DPR);
				path.ellipse(x * DPR, y * DPR, s.r * z * DPR, s.r * z * TILT * DPR, 0, 0, Math.PI * 2);
				n++;
				continue;
			}
			if (s.h < 4) continue;
			const dx = sx * s.h;
			const dy = sy * s.h;
			const pts = [];
			for (const [x, y] of s.poly) {
				const p = toScreen(x, y);
				const q = toScreen(x + dx, y + dy);
				pts.push([p[0] * DPR, p[1] * DPR], [q[0] * DPR, q[1] * DPR]);
			}
			const hull = convexHull(pts);
			path.moveTo(hull[0][0], hull[0][1]);
			for (let i = 1; i < hull.length; i++) path.lineTo(hull[i][0], hull[i][1]);
			path.closePath();
			n++;
		}
		sg.fill(path);
		g.save();
		g.setTransform(1, 0, 0, 1, 0, 0);
		g.globalAlpha = 0.22 + 0.08 * Math.min(1, sk.el / 40);
		g.drawImage(shadowCv, 0, 0, g.canvas.width, g.canvas.height);
		g.restore();
	}
	if (performance.now() > sliceEnd) yield;

	// Homes and trees are many and small: collect a run of them into one path per colour, and
	// fill those together (back to front by run), instead of five fills per house.
	const TREE = ["#3f8f2f", "#4a9a35", "#367f28", "#57a63c"];
	const TREE_REAL = ["#2e4429", "#34502e", "#283d25", "#3b5733"];
	const X = (q) => Math.round(q * DPR);
	let walls = new Map();
	let roofs = new Map();
	let pencil = null;
	let trunks = null;
	let crowns = new Map();
	let glints = null;
	let darks = null;
	let n = 0;
	const pathFor = (m, key) => {
		let p = m.get(key);
		if (!p) m.set(key, (p = new Path2D()));
		return p;
	};
	const flush = () => {
		for (const [c, p] of walls) {
			g.fillStyle = c;
			g.fill(p);
		}
		for (const [c, p] of roofs) {
			g.fillStyle = c;
			g.fill(p);
		}
		if (pencil) {
			g.strokeStyle = "rgba(0,0,0,0.35)";
			g.lineWidth = 1;
			g.stroke(pencil);
		}
		if (trunks) {
			g.fillStyle = "#6b4a2b";
			g.fill(trunks);
		}
		for (const [c, p] of crowns) {
			g.fillStyle = c;
			g.fill(p);
		}
		if (glints) {
			g.fillStyle = REAL ? "rgba(190,210,150,0.16)" : "rgba(255,255,200,0.22)";
			g.fill(glints);
		}
		if (darks) {
			g.fillStyle = "rgba(0,0,0,0.18)";
			g.fill(darks);
		}
		walls = new Map();
		roofs = new Map();
		crowns = new Map();
		pencil = trunks = glints = darks = null;
		n = 0;
	};

	for (const s of items) {
		if (n >= 120 || (n && performance.now() > sliceEnd)) {
			flush();
			if (performance.now() > sliceEnd) yield;
		}
		if (s.kind === "tree") {
			const [x, y] = toScreen(s.x, s.y);
			const h = lowDetail ? 0 : s.h * z * HEIGHT_K;
			const r = Math.max(1.5, s.r * z);
			if (REAL) {
				// Seen from above: a dark crown with a sunlit cap.
				const cy = y - h * 0.6;
				const crown = pathFor(crowns, TREE_REAL[s.shade]);
				crown.moveTo((x + r) * DPR, cy * DPR);
				crown.arc(x * DPR, cy * DPR, r * DPR, 0, Math.PI * 2);
				glints ??= new Path2D();
				glints.moveTo((x - r * 0.15 + r * 0.6) * DPR, (cy - r * 0.2) * DPR);
				glints.arc((x - r * 0.15) * DPR, (cy - r * 0.2) * DPR, r * 0.6 * DPR, 0, Math.PI * 2);
				n++;
				continue;
			}
			if (h > 2) (trunks ??= new Path2D()).rect(X(x - r * 0.2), X(y - h * 0.5), Math.max(1, X(r * 0.4)), X(h * 0.5));
			const top = y - h - r;
			pathFor(crowns, TREE[s.shade]).rect(X(x - r), X(top), X(2 * r), X(2 * r));
			(glints ??= new Path2D()).rect(X(x - r), X(top), X(2 * r), Math.max(1, X(r * 0.5)));
			(darks ??= new Path2D()).rect(X(x + r * 0.4), X(top), Math.max(1, X(r * 0.6)), X(2 * r));
			n++;
			continue;
		}
		const big = s.kind === "terminal" || s.kind === "hangar";
		const pts = s.poly.map(([x, y]) => toScreen(x, y));
		const h = lowDetail ? 0 : s.h * z * HEIGHT_K;
		const roof = s.kind === "terminal" ? C.termRoof : s.kind === "hangar" ? C.hangarRoof : s.roof ?? C.roof;
		const wall = s.kind === "terminal" ? C.termWall : s.kind === "hangar" ? C.hangarWall : C.wall;
		if (!big) {
			// Only the walls facing the viewer show; the roof covers the rest.
			if (h > 0.6) {
				let area = 0;
				for (let i = 0; i < pts.length - 1; i++) area += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
				const sgn = area > 0 ? 1 : -1;
				for (let i = 0; i < pts.length - 1; i++) {
					const p = pts[i];
					const q = pts[i + 1];
					if (sgn * (p[0] - q[0]) <= 0) continue; // faces away
					const path = pathFor(walls, shadeC(wall, sgn * (q[1] - p[1]) > 0 ? 1 : 0.86));
					path.moveTo(p[0] * DPR, p[1] * DPR);
					path.lineTo(q[0] * DPR, q[1] * DPR);
					path.lineTo(q[0] * DPR, (q[1] - h) * DPR);
					path.lineTo(p[0] * DPR, (p[1] - h) * DPR);
					path.closePath();
				}
			}
			const rp = pathFor(roofs, roof);
			rp.moveTo(pts[0][0] * DPR, (pts[0][1] - h) * DPR);
			for (let i = 1; i < pts.length; i++) rp.lineTo(pts[i][0] * DPR, (pts[i][1] - h) * DPR);
			rp.closePath();
			if (z > 0.45 && !REAL) {
				pencil ??= new Path2D();
				pencil.moveTo(pts[0][0] * DPR, (pts[0][1] - h) * DPR);
				for (let i = 1; i < pts.length; i++) pencil.lineTo(pts[i][0] * DPR, (pts[i][1] - h) * DPR);
				pencil.closePath();
			}
			n++;
			continue;
		}
		// Terminals and hangars: drawn one by one, in order, with ink and details.
		flush();
		if (h > 0.6) {
			for (let i = 0; i < pts.length - 1; i++) {
				const p = pts[i];
				const q = pts[i + 1];
				const nx = q[1] - p[1];
				g.fillStyle = shadeC(wall, nx > 0 ? 1 : 0.86);
				g.beginPath();
				g.moveTo(p[0] * DPR, p[1] * DPR);
				g.lineTo(q[0] * DPR, q[1] * DPR);
				g.lineTo(q[0] * DPR, (q[1] - h) * DPR);
				g.lineTo(p[0] * DPR, (p[1] - h) * DPR);
				g.closePath();
				g.fill();
			}
		}
		g.beginPath();
		g.moveTo(pts[0][0] * DPR, (pts[0][1] - h) * DPR);
		for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0] * DPR, (pts[i][1] - h) * DPR);
		g.closePath();
		g.fillStyle = roof;
		g.fill();
		if (z > 0.15) {
			inkPoly(g, pts.map(([x, y]) => [x, y - h]), REAL ? 0.8 : 1.6, s.d);
			if (h > 2) {
				// Vertical corner strokes where walls meet.
				g.lineWidth = 1.6 * 0.8 * DPR;
				g.beginPath();
				for (const [x, y] of pts) {
					g.moveTo(x * DPR, y * DPR);
					g.lineTo(x * DPR, (y - h) * DPR);
				}
				g.stroke();
			}
		}
		if (s.kind === "terminal" && z > 0.35) {
			// Roof skylights: a row of panels along the terminal's long axis.
			g.beginPath();
			g.moveTo(pts[0][0] * DPR, (pts[0][1] - h) * DPR);
			for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0] * DPR, (pts[i][1] - h) * DPR);
			g.closePath();
			g.save();
			g.clip();
			g.strokeStyle = "rgba(150,175,200,0.35)";
			g.lineWidth = 2 * DPR * z;
			const [x0, y0, x1, y1] = s.bb;
			g.beginPath();
			for (let yy = y0; yy < y1; yy += 18) {
				const a1 = toScreen(x0, yy, cam, s.h);
				const b1 = toScreen(x1, yy, cam, s.h);
				g.moveTo(a1[0] * DPR, a1[1] * DPR);
				g.lineTo(b1[0] * DPR, b1[1] * DPR);
			}
			g.stroke();
			g.restore();
		}
	}
	flush();
	g.setTransform(...worldMatrix(cam));
}

const shadowCv = document.createElement("canvas");

/** Convex hull (monotone chain) of [x, y] points. */
function convexHull(pts) {
	const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	if (p.length < 3) return p;
	const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
	const lo = [];
	for (const q of p) {
		while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop();
		lo.push(q);
	}
	const up = [];
	for (let i = p.length - 1; i >= 0; i--) {
		const q = p[i];
		while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop();
		up.push(q);
	}
	return lo.slice(0, -1).concat(up.slice(0, -1));
}

const shadeMemo = new Map();
function shadeC(hex, k) {
	const key = hex + k;
	let c = shadeMemo.get(key);
	if (!c) shadeMemo.set(key, (c = shade(hex, k)));
	return c;
}
function shade(hex, k) {
	const n = parseInt(hex.slice(1), 16);
	const r = Math.round(((n >> 16) & 255) * k);
	const gg = Math.round(((n >> 8) & 255) * k);
	const b = Math.round((n & 255) * k);
	return `rgb(${r},${gg},${b})`;
}

/* --------------------------------------------------------------------------------------------
 * Taxiway names and signs (X-Plane Scenery Gateway, GPL), the planned taxi route
 * ------------------------------------------------------------------------------------------ */

/** One name tag per taxiway, on its longest stretch, styled like a location sign. */
let twyTags = null;
function taxiwayTags() {
	if (twyTags || !A.taxinet) return twyTags ?? [];
	const best = new Map();
	const N = A.taxinet.nodes;
	for (const [a, b, name, kind] of A.taxinet.edges) {
		if (kind !== "taxiway" || !name) continue;
		const L = Math.hypot(N[b][0] - N[a][0], N[b][1] - N[a][1]);
		if (!best.has(name) || best.get(name).L < L) best.set(name, { L, at: [(N[a][0] + N[b][0]) / 2, (N[a][1] + N[b][1]) / 2] });
	}
	twyTags = [...best].map(([name, t]) => ({ name, at: t.at }));
	return twyTags;
}
function signBox(g, x, y, parts, h) {
	// A row of sign panels: Y yellow/black, L black/yellow, R red/white, B black/white.
	const STY = { Y: ["#ffd400", "#111"], L: ["#111", "#ffd400"], R: ["#c8102e", "#fff"], B: ["#111", "#fff"] };
	g.font = `800 ${Math.round(h * 0.72)}px ui-monospace, Menlo, monospace`;
	const widths = parts.map(([, t]) => g.measureText(t).width + h * 0.5);
	let cx = x - widths.reduce((a, b) => a + b, 0) / 2;
	g.textAlign = "center";
	g.textBaseline = "middle";
	parts.forEach(([st, t], i) => {
		const [bg, fg] = STY[st] ?? STY.L;
		g.fillStyle = bg;
		g.fillRect(Math.round(cx), Math.round(y - h / 2), Math.ceil(widths[i]), Math.round(h));
		g.fillStyle = fg;
		g.fillText(t, cx + widths[i] / 2, y + h * 0.04);
		cx += widths[i];
	});
	g.strokeStyle = "#111";
	g.lineWidth = Math.max(1, h * 0.08);
	const total = widths.reduce((a, b) => a + b, 0);
	g.strokeRect(Math.round(x - total / 2), Math.round(y - h / 2), Math.ceil(total), Math.round(h));
}
function drawTaxiwayNames(g) {
	if (cam.z < 0.3) return;
	g.setTransform(1, 0, 0, 1, 0, 0);
	const h = Math.round(Math.min(16, 9 + cam.z * 3) * DPR);
	for (const t of taxiwayTags()) {
		const [x, y] = toScreen(t.at[0], t.at[1]);
		signBox(g, x * DPR, y * DPR, [["L", t.name]], h);
	}
	g.setTransform(...worldMatrix(cam));
}
/** The real signs, as little boards on legs, when zoomed right in. */
function drawSigns(g) {
	if (cam.z < 1.4 || !A.signs) return;
	g.setTransform(1, 0, 0, 1, 0, 0);
	const h = Math.max(10, Math.min(20, 3.4 * cam.z)) * DPR;
	for (const sg of A.signs) {
		const [x, y] = toScreen(sg.at[0], sg.at[1]);
		const top = (y - 1.6 * cam.z * HEIGHT_K) * DPR;
		g.fillStyle = "#555";
		g.fillRect(x * DPR - DPR, top, 2 * DPR, y * DPR - top);
		signBox(g, x * DPR, top - h / 2, sg.parts, h);
	}
	g.setTransform(...worldMatrix(cam));
}

/** Shortest path over the taxi network (Dijkstra; runways only to cross). */
let netAdj = null;
function taxiRoute(from, to) {
	const N = A.taxinet?.nodes;
	if (!N) return null;
	if (!netAdj) {
		netAdj = N.map(() => []);
		for (const [a, b, name, kind] of A.taxinet.edges) {
			const w = Math.hypot(N[b][0] - N[a][0], N[b][1] - N[a][1]) * (kind === "runway" ? 4 : 1);
			const label = kind === "runway" ? "" : name;
			netAdj[a].push([b, w, label]);
			netAdj[b].push([a, w, label]);
		}
	}
	const near = (p) => {
		let bi = -1;
		let bd = Infinity;
		N.forEach((q, i) => {
			const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
			if (d < bd && netAdj[i].length) [bd, bi] = [d, i];
		});
		return bi;
	};
	const s0 = near(from);
	const t0 = near(to);
	if (s0 < 0 || t0 < 0) return null;
	const dist = N.map(() => Infinity);
	const prev = N.map(() => -1);
	const via = N.map(() => "");
	const done = N.map(() => false);
	dist[s0] = 0;
	for (;;) {
		let u = -1;
		for (let i = 0; i < N.length; i++) if (!done[i] && dist[i] < Infinity && (u < 0 || dist[i] < dist[u])) u = i;
		if (u < 0 || u === t0) break;
		done[u] = true;
		for (const [v, w, name] of netAdj[u]) if (dist[u] + w < dist[v]) [dist[v], prev[v], via[v]] = [dist[u] + w, u, name];
	}
	if (dist[t0] === Infinity) return null;
	const path = [];
	const names = [];
	for (let u = t0; u >= 0; u = prev[u]) {
		path.unshift(N[u]);
		if (via[u] && via[u] !== names[0]) names.unshift(via[u]);
	}
	const out = [from, ...path, to];
	out.via = names;
	return out;
}

/**
 * Where a taxiing aircraft is probably headed: departures to the runway in use, arrivals to the
 * apron in front of the terminal (or the bay the live board gives, when there is one).
 */
function taxiGoal(p) {
	if (!A.taxinet) return null;
	const dep = p.phase === "dep" || p.route?.from?.icao === "VECC";
	if (dep) {
		const rwy = weather?.runway ?? "01R";
		const th = A.thresholds.find((t) => t.ref === rwy) ?? A.thresholds[0];
		return th ? { at: th.at, what: `to runway ${th.ref}` } : null;
	}
	if (p.gate) {
		const st = A.stands.find((s) => s.ref === String(p.gate));
		if (st) return { at: st.at, what: `to bay ${st.ref}` };
	}
	const tb = A.terminals.flatMap((t) => t.poly);
	const c = [tb.reduce((a, q) => a + q[0], 0) / tb.length, tb.reduce((a, q) => a + q[1], 0) / tb.length];
	// The apron edge nearest the terminal: the closest stand to it.
	let st = A.stands[0];
	for (const s of A.stands) if (Math.hypot(s.at[0] - c[0], s.at[1] - c[1]) < Math.hypot(st.at[0] - c[0], st.at[1] - c[1])) st = s;
	return { at: st.at, what: "to the terminal apron" };
}

let routeCache = { hex: null, t: 0, path: null };
function drawTaxiRoute(T) {
	if (!selected) return;
	const tr = tracks.get(selected);
	const st = tr && stateAt(tr, T);
	if (!st || !st.gnd || st.spd < 2 || isVehicle(tr.info)) return;
	const now = performance.now();
	if (routeCache.hex !== selected || now - routeCache.t > 2000) {
		const goal = taxiGoal(tr.info);
		routeCache = { hex: selected, t: now, path: goal && taxiRoute([st.x, st.y], goal.at), what: goal?.what };
	}
	const path = routeCache.path;
	if (!path) return;
	path[0] = [st.x, st.y];
	ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
	ctx.strokeStyle = "rgba(255,212,0,0.95)";
	ctx.lineWidth = Math.max(2, 3 * Math.min(1, cam.z));
	ctx.setLineDash([8, 6]);
	ctx.lineDashOffset = -now / 50;
	ctx.beginPath();
	path.forEach(([x, y], i) => {
		const [sx, sy] = toScreen(x, y);
		i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy);
	});
	ctx.stroke();
	ctx.setLineDash([]);
	const [ex, ey] = toScreen(...path[path.length - 1]);
	ctx.fillStyle = "#ffd400";
	ctx.strokeStyle = "#111";
	ctx.lineWidth = 2;
	ctx.beginPath();
	ctx.rect(ex - 5, ey - 5, 10, 10);
	ctx.fill();
	ctx.stroke();
}

function drawMosque(g) {
	if (!A.mosque) return;
	const z = cam.z;
	const [x, y] = toScreen(A.mosque[0], A.mosque[1]);
	g.setTransform(DPR, 0, 0, DPR, 0, 0);
	const s = Math.max(3, 10 * z);
	g.fillStyle = "#f2efe6";
	g.strokeStyle = "#8f8a7c";
	g.lineWidth = 1;
	g.fillRect(x - s, y - s * 1.1, s * 2, s * 1.1);
	g.strokeRect(x - s, y - s * 1.1, s * 2, s * 1.1);
	g.beginPath();
	g.arc(x, y - s * 1.1, s * 0.7, Math.PI, 0);
	g.fillStyle = "#e9e4d3";
	g.fill();
	g.stroke();
	if (z > 0.35) {
		g.font = "600 10px ui-sans-serif, system-ui";
		g.fillStyle = "rgba(60,55,45,0.85)";
		g.textAlign = "center";
		g.fillText("Mosque · মসজিদ (inside the airfield)", x, y + 12);
	}
	g.setTransform(...worldMatrix(cam));
}

function drawTower(g) {
	if (!A.tower) return;
	const z = cam.z;
	const [x, y] = toScreen(A.tower.at[0], A.tower.at[1]);
	const h = A.tower.h * z * HEIGHT_K;
	const w = Math.max(2, 5 * z);
	g.setTransform(DPR, 0, 0, DPR, 0, 0);
	g.fillStyle = "#d8d2c4";
	g.fillRect(x - w / 2, y - h, w, h);
	g.fillStyle = "#3f5566";
	g.beginPath();
	g.ellipse(x, y - h, w * 1.8, w * 1.1, 0, 0, Math.PI * 2);
	g.fill();
	g.setTransform(...worldMatrix(cam));
}

/** Airfield lighting: drawn with the base, shown in proportion to darkness (screen-blended). */
function drawLights() {
	const g = lctx;
	g.setTransform(1, 0, 0, 1, 0, 0);
	g.clearRect(0, 0, g.canvas.width, g.canvas.height);
	g.setTransform(DPR / 2, 0, 0, DPR / 2, 0, 0); // lights canvases are half resolution
	const r = Math.max(1.2, 2.2 * Math.sqrt(cam.z));
	const dot = (x, y, color, rr = r) => {
		const [sx, sy] = toScreen(x, y);
		if (sx < -20 || sy < -20 || sx > W + 20 || sy > H + 20) return;
		const grd = g.createRadialGradient(sx, sy, 0, sx, sy, rr * 3);
		grd.addColorStop(0, "#fff");
		grd.addColorStop(0.25, color);
		grd.addColorStop(1, "rgba(0,0,0,0)");
		g.fillStyle = grd;
		g.fillRect(sx - rr * 3, sy - rr * 3, rr * 6, rr * 6);
	};
	for (const rw of A.runways) {
		const [a, b] = rw.line;
		const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
		const ux = (b[0] - a[0]) / len;
		const uy = (b[1] - a[1]) / len;
		for (let u = 0; u <= len; u += 60) {
			for (const side of [-1, 1]) dot(a[0] + ux * u - uy * side * 24, a[1] + uy * u + ux * side * 24, "rgba(255,244,214,0.9)");
		}
		for (let u = 0; u <= len && cam.z > 0.25; u += 30) dot(a[0] + ux * u, a[1] + uy * u, "rgba(255,255,255,0.6)", r * 0.7);
	}
	for (const t of A.thresholds) dot(t.at[0], t.at[1], "rgba(90,255,140,0.95)", r * 1.6);
	for (const l of A.lights) dot(l.at[0], l.at[1], "rgba(255,250,235,0.95)", r * 1.2);
	if (cam.z > 0.2)
		for (const t of A.taxiways)
			for (let i = 1; i < t.line.length; i++) {
				const [p, q] = [t.line[i - 1], t.line[i]];
				const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
				for (let u = 0; u < L; u += 45) dot(p[0] + ((q[0] - p[0]) * u) / L, p[1] + ((q[1] - p[1]) * u) / L, "rgba(70,255,120,0.75)", r * 0.8);
			}
	// Apron floodlights: warm pools over each bay.
	for (const s of A.stands) {
		const [sx, sy] = toScreen(s.at[0], s.at[1]);
		const rr = (REAL ? 46 : 28) * cam.z;
		const grd = g.createRadialGradient(sx, sy, 0, sx, sy, rr);
		grd.addColorStop(0, REAL ? "rgba(255,220,165,0.42)" : "rgba(255,214,150,0.22)");
		grd.addColorStop(1, "rgba(255,214,150,0)");
		g.fillStyle = grd;
		g.fillRect(sx - rr, sy - rr, rr * 2, rr * 2);
	}
	// Terminal: a band of lit glazing along each facade.
	g.strokeStyle = "rgba(255,222,160,0.8)";
	g.lineWidth = Math.max(1, 3 * cam.z);
	for (const t of A.terminals) {
		g.beginPath();
		for (const lvl of [0.35, 0.7]) {
			const pts = t.poly.map(([x, y]) => toScreen(x, y, cam, t.h * lvl));
			g.moveTo(pts[0][0], pts[0][1]);
			for (const q of pts.slice(1)) g.lineTo(q[0], q[1]);
		}
		g.stroke();
	}
}

/**
 * Sequenced flashing lights ("the rabbit"): a bright flash runs along each approach-light line
 * toward the runway, twice a second, from dusk to dawn and in poor visibility.
 */
let approachLines = null;
function buildApproachLines() {
	approachLines = [];
	const als = A.lights.filter((l) => l.kind === "als");
	for (const t of A.thresholds) {
		// The runway this threshold belongs to, and the direction out along the approach.
		let best = null;
		for (const rw of A.runways)
			for (const [near, far] of [[rw.line[0], rw.line[1]], [rw.line[1], rw.line[0]]]) {
				const d = Math.hypot(near[0] - t.at[0], near[1] - t.at[1]);
				if (!best || d < best.d) best = { d, near, far };
			}
		if (!best) continue;
		const L = Math.hypot(best.near[0] - best.far[0], best.near[1] - best.far[1]);
		const ux = (best.near[0] - best.far[0]) / L;
		const uy = (best.near[1] - best.far[1]) / L;
		const pts = [];
		for (const l of als) {
			const dx = l.at[0] - t.at[0];
			const dy = l.at[1] - t.at[1];
			const along = dx * ux + dy * uy;
			const across = Math.abs(-dx * uy + dy * ux);
			if (along > 20 && along < 1100 && across < 12) pts.push({ at: l.at, along });
		}
		if (pts.length < 4) continue; // no approach lighting on this end
		pts.sort((a, b) => b.along - a.along); // far to near: the flash runs toward the runway
		approachLines.push({ ref: t.ref, pts, phase: Math.random() });
	}
}
function drawApproachFlash(nowMs) {
	const night = currentSky?.night ?? 0;
	const lowVis = hazeAmount() > 0.25;
	if (night < 0.35 && !lowVis) return;
	approachLines ?? buildApproachLines();
	const r = Math.max(2, 3.2 * Math.sqrt(cam.z));
	const strength = Math.min(1, Math.max(night, lowVis ? 0.8 : 0));
	ctx.save();
	ctx.globalCompositeOperation = "lighter";
	for (const line of approachLines) {
		// One run takes 0.35 s of each 0.5 s cycle; each light glows for a moment as it passes.
		const k = (((nowMs / 500 + line.phase) % 1) / 0.7);
		if (k > 1) continue;
		const pos = k * (line.pts.length - 1);
		for (let i = Math.max(0, Math.floor(pos) - 2); i <= Math.min(line.pts.length - 1, Math.ceil(pos)); i++) {
			const a = Math.max(0, 1 - Math.abs(pos - i) / 1.6) * strength;
			if (a <= 0.02) continue;
			const [sx, sy] = toScreen(line.pts[i].at[0], line.pts[i].at[1]);
			if (sx < -40 || sy < -40 || sx > W + 40 || sy > H + 40) continue;
			const rr = r * 4.5;
			const grd = ctx.createRadialGradient(sx, sy, 0, sx, sy, rr);
			grd.addColorStop(0, `rgba(255,255,255,${a})`);
			grd.addColorStop(0.18, `rgba(220,235,255,${a * 0.85})`);
			grd.addColorStop(1, "rgba(160,190,255,0)");
			ctx.fillStyle = grd;
			ctx.fillRect(sx - rr, sy - rr, rr * 2, rr * 2);
		}
	}
	ctx.restore();
}

/** Distance haze: none in the diorama view, thickening as the camera looks across the field. */
let horizonKey = "";
function placeHorizon() {
	const k = Math.min(1, Math.max(0, (47 - pitch) / 17));
	const n = currentSky ? nightFactor() : 0;
	const key = `${k.toFixed(2)}|${n.toFixed(2)}`;
	if (key === horizonKey) return;
	horizonKey = key;
	const el = $("#horizon");
	el.style.opacity = String(k * 0.9);
	// Pale blue-grey by day, deep blue at night.
	const mix = (a, b) => Math.round(a + (b - a) * n);
	el.style.setProperty("--horizon", `rgb(${mix(214, 22)}, ${mix(226, 30)}, ${mix(236, 52)})`);
}

/** While the camera moves, slide the last base drawing with CSS instead of redrawing it. */
function placeBase() {
	if (!baseCam) return;
	const s = cam.z / baseCam.z;
	const sy = (s * TILT) / baseTilt; // a tilt change squashes the ground vertically
	const [bx, by] = toScreen(baseCam.x, baseCam.y);
	const tx = bx + MARGIN - (W / 2 + MARGIN) * s;
	const ty = by + MARGIN - (H / 2 + MARGIN) * sy;
	const t = `translate(${tx}px, ${ty}px) scale(${s}, ${sy})`;
	base.style.transform = t;
	lights.style.transform = t;
}

/* --------------------------------------------------------------------------------------------
 * Aircraft: tracks, interpolation, snapping
 * ------------------------------------------------------------------------------------------ */

const tracks = new Map(); // hex → { samples: [], info }
let clockOffset = 0; // server time - local time
let lastPollOk = 0;
let lastSampleT = 0; // newest position time received; the next poll asks only for newer ones
let liveSource = "";

async function poll() {
	try {
		const res = await fetch(`/api/live${lastSampleT ? `?since=${lastSampleT}` : ""}`, { cache: "no-store" });
		if (!res.ok) throw new Error(res.status);
		const j = await res.json();
		clockOffset = j.now - Date.now();
		if (delayMs == null) {
			// First answer: replay as far back as the server's history allows, up to REPLAY_MS.
			const span = j.oldest ? j.now - j.oldest : 0;
			delayMs = Math.min(REPLAY_MS, Math.max(MIN_DELAY_MS, span - 4000));
		}
		liveSource = j.source;
		$("#live-source").textContent = `Right now aircraft are coming from ${j.source}.`;
		const seen = new Set();
		const now = Date.now() + clockOffset;
		const trackFor = (p) => {
			let t = tracks.get(p.hex);
			if (!t) tracks.set(p.hex, (t = { samples: [], info: p, firstSeen: Date.now() }));
			return t;
		};
		const add = (t, x) => {
			if (t.parked) {
				// Back on the air after sitting at a bay: drop the held parked samples from here on.
				t.parked = false;
				while (t.samples.length && t.samples[t.samples.length - 1].t >= x[0]) t.samples.pop();
			}
			const last = t.samples[t.samples.length - 1];
			if (last && x[0] <= last.t) return;
			t.samples.push({ t: x[0], x: x[1], y: x[2], alt: x[3], trk: x[4], spd: x[5], gnd: !!x[6] });
		};
		for (const p of j.aircraft) {
			if (isFixed(p)) continue;
			seen.add(p.hex);
			trackFor(p).info = p;
			noteCollection(p);
		}
		for (const [hex, tr] of Object.entries(j.trails ?? {})) {
			seen.add(hex);
			if (tr.info && isFixed(tr.info)) continue;
			const t = tracks.get(hex) ?? (tr.info ? trackFor(tr.info) : null);
			if (!t) continue;
			if (tr.info && !t.info) t.info = tr.info;
			for (const x of tr.s) {
				add(t, x);
				if (x[0] > lastSampleT) lastSampleT = x[0];
			}
		}
		// Keep enough to cover the replay, and no more.
		for (const [, t] of tracks) {
			const keep = now - REPLAY_MS - 60_000;
			while (t.samples.length > 2 && t.samples[1].t < keep) t.samples.shift();
		}
		// Parked aircraft (transponder off at the bay): held at the bay. A plane that was just
		// taxiing keeps its track, so the replay still shows it rolling in before it stops.
		for (const p of j.parked ?? []) {
			if (isFixed(p)) continue;
			seen.add(p.hex);
			const t = trackFor(p);
			t.info = { ...p, ground: true, phase: "ground" };
			const hold = { t: now, x: p.pos[0], y: p.pos[1], alt: 0, trk: p.track, spd: 0, gnd: true };
			const last = t.samples[t.samples.length - 1];
			if (!t.samples.length) t.samples.push({ ...hold, t: now - REPLAY_MS - 60_000 });
			else if (t.parked && last.spd === 0 && t.samples.length > 1 && t.samples[t.samples.length - 2].spd === 0) t.samples.pop();
			else if (!t.parked && last) t.samples.push({ ...hold, t: last.t + 1000 }); // stop where it was last heard
			t.parked = true;
			t.samples.push(hold);
		}
		const shown = now - (delayMs ?? MIN_DELAY_MS);
		for (const [hex, t] of tracks) {
			const last = t.samples[t.samples.length - 1];
			if (!seen.has(hex) && (!last || shown - last.t > 60_000)) tracks.delete(hex);
		}
		lastPollOk = Date.now();
		renderList();
		renderTicker();
	} catch (err) {
		console.warn("live poll failed", err);
	}
	setTimeout(poll, POLL_MS);
}

/**
 * The moment the map shows. It advances with the clock, but while the delay is still short (the
 * server had just woken up) it runs at 85% speed until it is REPLAY_MS behind; too far behind
 * (a sleeping tab) it skips forward.
 */
function replayTime() {
	const now = Date.now() + clockOffset;
	const target = delayMs ?? MIN_DELAY_MS;
	const p = performance.now();
	if (playT == null || Math.abs(now - target - playT) > 30_000 && target === REPLAY_MS) playT = now - target;
	else {
		const dt = Math.min(p - playAt, 250);
		playT += dt * (now - playT < REPLAY_MS ? 0.85 : 1);
		if (now - playT > REPLAY_MS) playT = now - REPLAY_MS; // never further back than that
		if (delayMs != null) delayMs = Math.min(REPLAY_MS, now - playT);
	}
	playAt = p;
	return playT;
}
/**
 * An aircraft as it was at the moment the map shows, for lists, counts and the ticker, so they
 * say what you can see rather than what is happening two minutes later. Null if the replay has
 * not reached it yet (or it has gone).
 */
let shownT = null;
function shownInfo(tr) {
	const p = tr.info;
	const T = shownT ?? replayTime();
	const st = tr.shown ?? stateAt(tr, T);
	if (!st) return null;
	let phase = p.phase;
	if (st.gnd) phase = "ground";
	else if (phase === "ground") phase = p.route?.from?.icao === "VECC" ? "dep" : "arr"; // airborne at that moment
	const parkedAt = tr.parked && p.parkedAt && p.parkedAt <= T + 30_000 && st.spd < 1 ? p.parkedAt : undefined;
	return { ...p, pos: [st.x, st.y], alt: st.alt, ground: !!st.gnd, speed: st.spd, track: st.trk, phase, parkedAt, bay: st.bay };
}

const delayLabel = () => {
	const d = Math.round((delayMs ?? MIN_DELAY_MS) / 1000);
	return d >= 90 ? `${Math.round(d / 60)} min` : `${d}s`;
};

const lerp = (a, b, t) => a + (b - a) * t;
function lerpAngle(a, b, t) {
	const d = ((((b - a) % 360) + 540) % 360) - 180;
	return (a + d * t + 360) % 360;
}

/** Where a track is at time T (ms), or null if too stale. */
function stateAt(tr, T) {
	const s = tr.samples;
	if (!s.length) return null;
	let st;
	if (T < s[0].t - 1500) return null; // not heard yet at the moment being replayed
	if (T <= s[0].t) st = { ...s[0] };
	else {
		let i = s.length - 1;
		while (i > 0 && s[i].t > T) i--;
		const a = s[i];
		const b = s[i + 1];
		if (b) {
			const k = (T - a.t) / (b.t - a.t || 1);
			st = {
				x: lerp(a.x, b.x, k),
				y: lerp(a.y, b.y, k),
				alt: lerp(a.alt, b.alt, k),
				trk: lerpAngle(a.trk, b.trk, k),
				spd: lerp(a.spd, b.spd, k),
				gnd: k < 0.5 ? a.gnd : b.gnd,
			};
		} else {
			// Past the newest sample: dead-reckon for a while, then let it fade.
			const dt = Math.min(T - a.t, 20_000) / 1000;
			const d = a.spd * KT * dt;
			const r = (a.trk * Math.PI) / 180;
			st = { ...a, x: a.x + Math.sin(r) * d, y: a.y - Math.cos(r) * d };
			st.stale = T - a.t;
			if (T - a.t > 60_000) return null;
		}
	}
	if (st.gnd && !isVehicle(tr.info)) snapToGround(st);
	return st;
}

/**
 * What is drawn: the interpolated state, with any sudden jump (a fresh feed position, snapping
 * onto a bay or a taxi line) absorbed and eased out over about a second. Steady motion has no lag.
 */
function smoothed(tr, st, nowMs) {
	const m = tr.sm;
	if (!m || nowMs - m.t > 1000) {
		tr.sm = { t: nowMs, x: st.x, y: st.y, ox: 0, oy: 0, trk: st.trk, alt: st.alt };
		return st;
	}
	const dt = (nowMs - m.t) / 1000;
	const r = (st.trk * Math.PI) / 180;
	const v = st.spd * KT;
	const jx = st.x - (m.x + Math.sin(r) * v * dt);
	const jy = st.y - (m.y - Math.cos(r) * v * dt);
	if (Math.hypot(jx, jy) > 600) {
		tr.sm = null;
		return smoothed(tr, st, nowMs);
	}
	const decay = Math.exp(-dt / 0.35);
	m.ox = (m.ox - jx) * decay;
	m.oy = (m.oy - jy) * decay;
	m.x = st.x;
	m.y = st.y;
	m.t = nowMs;
	m.trk = lerpAngle(m.trk, st.trk, 1 - Math.exp(-dt / 0.3));
	m.alt += (st.alt - m.alt) * (1 - Math.exp(-dt / 0.5));
	return { ...st, x: st.x + m.ox, y: st.y + m.oy, trk: m.trk, alt: m.alt };
}

/** On the ground: hold aircraft to the painted lines, and park them on their bay. */
function snapToGround(st) {
	if (st.spd < 3) {
		let best = null;
		let bd = 45;
		for (const s of A.stands) {
			const d = Math.hypot(s.at[0] - st.x, s.at[1] - st.y);
			if (d < bd) {
				bd = d;
				best = s;
			}
		}
		if (best) {
			st.x = best.at[0];
			st.y = best.at[1];
			if (best.heading != null) st.trk = best.heading;
			st.bay = best.ref;
			return;
		}
	}
	const gx = Math.floor(st.x / 50);
	const gy = Math.floor(st.y / 50);
	let bd = 28;
	let bp = null;
	let bdir = null;
	for (let i = -1; i <= 1; i++)
		for (let j = -1; j <= 1; j++) {
			for (const [a, b, , isRwy] of A.segGrid.get((gx + i) * 100000 + gy + j) ?? []) {
				const dx = b[0] - a[0];
				const dy = b[1] - a[1];
				const L = dx * dx + dy * dy || 1e-9;
				const t = Math.max(0, Math.min(1, ((st.x - a[0]) * dx + (st.y - a[1]) * dy) / L));
				const qx = a[0] + t * dx;
				const qy = a[1] + t * dy;
				const d = Math.hypot(st.x - qx, st.y - qy) - (isRwy ? 6 : 0);
				if (d < bd) {
					bd = d;
					bp = [qx, qy];
					bdir = (Math.atan2(dx, -dy) * 180) / Math.PI;
				}
			}
		}
	if (bp) {
		st.x = bp[0];
		st.y = bp[1];
		if (st.spd > 2) {
			// Point along the line, in whichever direction is closer to the reported track.
			const fwd = (bdir + 360) % 360;
			const diff = Math.abs(((((st.trk - fwd) % 360) + 540) % 360) - 180);
			st.trk = diff < 90 ? fwd : (fwd + 180) % 360;
		}
	}
}

/* --------------------------------------------------------------------------------------------
 * Aircraft drawing
 * ------------------------------------------------------------------------------------------ */

// [length m, span m, engines, propeller]
const TYPES = {
	A319: [33.8, 35.8, 2], A320: [37.6, 35.8, 2], A20N: [37.6, 35.8, 2], A321: [44.5, 35.8, 2], A21N: [44.5, 35.8, 2],
	B737: [33.6, 35.8, 2], B738: [39.5, 35.8, 2], B38M: [39.5, 35.9, 2], B739: [42.1, 35.8, 2], B39M: [42.2, 35.9, 2],
	A332: [58.8, 60.3, 2], A333: [63.7, 60.3, 2], A339: [63.7, 64, 2], A359: [66.8, 64.8, 2], A35K: [73.8, 64.8, 2],
	B788: [56.7, 60.1, 2], B789: [62.8, 60.1, 2], B78X: [68.3, 60.1, 2], B772: [63.7, 60.9, 2], B77L: [63.7, 64.8, 2],
	B77W: [73.9, 64.8, 2], B744: [70.7, 64.4, 4], B748: [76.3, 68.4, 4], A388: [72.7, 79.8, 4], A346: [75.3, 63.5, 4],
	B763: [54.9, 47.6, 2], B752: [47.3, 38, 2], A306: [54.1, 44.8, 2], A310: [46.7, 43.9, 2],
	AT72: [27.2, 27.1, 2, 1], AT75: [27.2, 27.1, 2, 1], AT76: [27.2, 27.1, 2, 1], AT45: [22.7, 24.6, 2, 1], AT46: [22.7, 24.6, 2, 1],
	DH8D: [32.8, 28.4, 2, 1], DH8C: [25.7, 27.4, 2, 1], E190: [36.2, 28.7, 2], E195: [38.7, 28.7, 2], E145: [29.9, 20, 2],
	CRJ7: [32.5, 23.2, 2], CRJ9: [36.2, 24.9, 2], C208: [11.5, 15.9, 1, 1], B190: [17.6, 17.7, 2, 1], PC12: [14.4, 16.3, 1, 1],
	C17: [53, 51.7, 4], C130: [29.8, 40.4, 4, 1], C30J: [34.4, 40.4, 4, 1], IL76: [46.6, 50.5, 4], A400: [45.1, 42.4, 4, 1],
	F2TH: [20.2, 19.3, 2], FA7X: [23.2, 26.2, 3], GLF6: [30.4, 30.4, 2], GLEX: [30.3, 28.7, 2], CL60: [20.9, 19.6, 2],
	B350: [14.2, 17.7, 2, 1], C25B: [15.6, 15.5, 2], E55P: [12.8, 15.3, 2], H25B: [15.6, 15.7, 2],
};
const BY_CATEGORY = { A1: [11, 13, 1, 1], A2: [20, 20, 2], A3: [38, 35, 2], A4: [47, 38, 2], A5: [66, 62, 2], A7: [13, 12, 0] };

/*
 * Liveries as seen from above, by airline ICAO. Only what shows from overhead: the top of the
 * fuselage (crown), the fin seen edge-on along the tail (tail), engine cowlings (eng), winglets
 * or wingtips (tips) and the tailplane (stab). Wings are painted grey on nearly every airliner.
 * The fin colour is also the airline's swatch in the lists. Keep entries to the current livery.
 */
const WHITE = "#ffffff";
const GREY = "#cfd4da";
const LIVERY = {
	// India
	IGO: { tail: "#1d2b82", eng: "#1d2b82", tips: "#1d2b82" }, // IndiGo: indigo tail, cowlings, sharklets
	AIC: { tail: "#d1003c", eng: "#5a1f4b", tips: "#d1003c" }, // Air India 2023: red/aubergine, gold window on the fin
	AXB: { tail: "#ff6b1a", eng: "#ff6b1a", tips: "#00a7a0" }, // Air India Express: tangerine, turquoise accents
	IAD: { tail: "#ff6b1a", eng: "#ff6b1a", tips: "#00a7a0" }, // (ex-AirAsia India, now Air India Express)
	AKJ: { tail: "#ff6d38", eng: "#ff6d38", tips: "#ff6d38" }, // Akasa: sunrise orange
	SEJ: { tail: "#e2231a", eng: "#e2231a", tips: "#e2231a" }, // SpiceJet: red
	LLR: { tail: "#e31e24", eng: GREY, tips: "#e31e24" }, // Alliance Air
	SDG: { tail: "#1b3a6b", eng: "#1b3a6b", tips: "#d4a017" }, // Star Air
	FLG: { tail: "#1d4f91", eng: GREY, tips: "#f6a21a" }, // Fly91 / regional
	BDA: { tail: "#4b2c7f", eng: "#4b2c7f", tips: "#f2a900" }, // Blue Dart: purple and gold
	IFC: { crown: "#8a938a", wing: "#7f877f", stab: "#7f877f", tail: "#6b746b", eng: "#6b746b", tips: "#6b746b" }, // Indian Air Force
	// Neighbours
	BBC: { tail: "#d7261e", eng: GREY, tips: "#00703c" }, // Biman: red fin, green accents
	UBG: { tail: "#1b58a8", eng: "#1b58a8", tips: "#e3262e" }, // US-Bangla
	NVQ: { tail: "#0b4ea2", eng: GREY, tips: "#f7a823" }, // Novoair
	DRK: { tail: "#f39200", eng: "#f39200", tips: "#d7261e" }, // Drukair: saffron and orange
	BTN: { tail: "#003a70", eng: "#003a70", tips: "#f7a823" }, // Bhutan Airlines
	RNA: { tail: "#c8102e", eng: GREY, tips: "#1d3c78" }, // Nepal Airlines
	ALK: { tail: "#1d3c78", eng: GREY, tips: "#c8102e" }, // SriLankan: blue peacock fin
	MMA: { tail: "#0a3a7a", eng: GREY, tips: "#c8102e" }, // Myanmar Airways
	// South-east and East Asia
	THA: { tail: "#5a2d82", eng: "#5a2d82", tips: "#d4a017" }, // Thai: purple, magenta and gold orchid
	TLM: { tail: "#e1251b", eng: GREY, tips: "#e1251b" }, // Thai Lion
	TVJ: { tail: "#e31b23", eng: "#e31b23", tips: "#ffd200" }, // Thai Vietjet: red and yellow
	VJC: { tail: "#e31b23", eng: "#e31b23", tips: "#ffd200" }, // Vietjet
	AXM: { tail: "#e00000", eng: "#e00000", tips: "#e00000" }, // AirAsia: red
	AIQ: { tail: "#e00000", eng: "#e00000", tips: "#e00000" }, // Thai AirAsia
	MXD: { tail: "#d71920", eng: GREY, tips: "#4b2c86" }, // Batik Air Malaysia
	MAS: { tail: "#c8102e", eng: GREY, tips: "#003a78" }, // Malaysia Airlines: red and navy kite
	SIA: { tail: "#1d3c78", eng: GREY, tips: "#1d3c78" }, // Singapore: navy fin, gold bird
	BKP: { tail: "#00a3e0", eng: GREY, tips: "#f2a900" }, // Bangkok Airways
	HVN: { tail: "#00426e", eng: "#00426e", tips: "#c9a227" }, // Vietnam Airlines: blue, gold lotus
	CPA: { tail: "#006564", eng: GREY, tips: "#006564" }, // Cathay Pacific: green brushwing
	CES: { tail: "#c8102e", eng: WHITE, tips: "#002e6d" }, // China Eastern
	CCA: { tail: "#c8102e", eng: GREY, tips: "#c8102e" }, // Air China: red phoenix on white
	CSN: { tail: "#0070c0", eng: GREY, tips: "#0070c0" }, // China Southern: blue fin, red kapok
	CAL: { tail: "#e88aa6", eng: GREY, tips: "#1d3c78" }, // China Airlines: plum blossom
	MGL: { tail: "#1f4e9c", eng: GREY, tips: "#c8102e" }, // MIAT
	// Middle East, Europe, Africa
	UAE: { tail: "#d71921", eng: GREY, tips: "#d71921" }, // Emirates: flag fin, grey engines
	QTR: { tail: "#5c0632", eng: GREY, tips: "#5c0632" }, // Qatar: burgundy oryx
	ETD: { crown: "#f2ede4", tail: "#b3925a", eng: GREY, tips: "#b3925a" }, // Etihad: sand tones
	FDB: { tail: "#f15a22", eng: "#1b2a4a", tips: "#1b2a4a" }, // flydubai: orange or blue fin, navy
	ABY: { tail: "#e31b23", eng: GREY, tips: "#e31b23" }, // Air Arabia
	GFA: { tail: "#c8a24a", eng: GREY, tips: "#c8102e" }, // Gulf Air: falcon fin
	OMA: { tail: "#1a7a74", eng: GREY, tips: "#c9a227" }, // Oman Air
	SVA: { crown: "#f4efe3", tail: "#1a6f5c", eng: GREY, tips: "#1a6f5c" }, // Saudia
	KAC: { tail: "#0a5aa8", eng: GREY, tips: "#0a5aa8" }, // Kuwait Airways
	THY: { tail: "#c8102e", eng: GREY, tips: "#c8102e" }, // Turkish
	ETH: { tail: "#00843d", eng: GREY, tips: "#fcdd09" }, // Ethiopian: green, yellow, red
	MSR: { tail: "#1b3f8b", eng: GREY, tips: "#1b3f8b" }, // EgyptAir: blue Horus fin
	DLH: { tail: "#05164d", eng: "#05164d", tips: "#05164d" }, // Lufthansa: deep blue
	KLM: { crown: "#00a1de", tail: "#00a1de", eng: GREY, tips: "#00a1de" }, // KLM: blue upper fuselage
	BAW: { tail: "#1d3c78", eng: GREY, tips: "#c8102e" }, // British Airways: Chatham flag
	AFR: { tail: "#002157", eng: GREY, tips: "#002157" }, // Air France
	QFA: { tail: "#e0001b", eng: GREY, tips: "#e0001b" }, // Qantas
	// Cargo
	FDX: { tail: "#4d148c", eng: GREY, tips: "#ff6600" }, // FedEx: purple fin, orange accents
	UPS: { tail: "#4a2c1a", eng: GREY, tips: "#ffb500" }, // UPS: brown and gold
	DHK: { crown: "#ffcc00", wing: "#ffcc00", stab: "#ffcc00", tail: "#ffcc00", eng: "#ffcc00", tips: "#d40511" }, // DHL: all yellow
	BCS: { crown: "#ffcc00", wing: "#ffcc00", stab: "#ffcc00", tail: "#ffcc00", eng: "#ffcc00", tips: "#d40511" }, // DHL (EAT Leipzig)
	CKS: { tail: "#c8102e", eng: GREY, tips: "#1d3c78" }, // Kalitta
	HFM: { tail: "#1b2a4a", eng: GREY, tips: "#8a8d8f" },
	GJT: { tail: "#103b6b", eng: GREY, tips: "#e31b23" },
};
const DEFAULT_LIVERY = { tail: "#8794a3", eng: GREY, tips: "#8794a3" };

function dims(p) {
	return TYPES[p.type] ?? BY_CATEGORY[p.category] ?? [36, 34, 2];
}
function livery(p) {
	const l = LIVERY[p.airline?.icao] ?? DEFAULT_LIVERY;
	return { crown: WHITE, wing: "#d9dde2", stab: "#d9dde2", ...l };
}
function liveryOf(icao) {
	return LIVERY[icao] ?? DEFAULT_LIVERY;
}

/** The fuselage alone, for painting the crown over the wings. */
function fusePath(g, L, fw) {
	g.moveTo(0, -L / 2);
	g.quadraticCurveTo(fw / 2, -L / 2 + fw * 0.4, fw / 2, -L / 2 + fw * 1.4);
	g.lineTo(fw / 2, L * 0.36);
	g.quadraticCurveTo(fw * 0.3, L / 2, 0, L / 2);
	g.quadraticCurveTo(-fw * 0.3, L / 2, -fw / 2, L * 0.36);
	g.lineTo(-fw / 2, -L / 2 + fw * 1.4);
	g.quadraticCurveTo(-fw / 2, -L / 2 + fw * 0.4, 0, -L / 2);
}
/** Both halves of the tailplane. */
function stabPath(g, L, S, fw, sweep) {
	for (const s of [-1, 1]) {
		const ht = S * 0.17;
		g.moveTo((s * fw) / 3, L * 0.33);
		g.lineTo(s * ht, L * 0.33 + sweep * 0.35 + L * 0.03);
		g.lineTo(s * ht, L * 0.33 + sweep * 0.35 + L * 0.07);
		g.lineTo((s * fw) / 3, L * 0.46);
		g.closePath();
	}
}

/** Top-down aircraft silhouette in metres, nose to -y (north before rotation). */
function planePath(g, L, S, props) {
	const fw = Math.max(2.6, L * 0.1);
	const sweep = props ? 0 : S * 0.2;
	const rootLE = -L * 0.08;
	const rootTE = L * 0.16;
	const tipChord = L * 0.05;
	// Fuselage.
	g.moveTo(0, -L / 2);
	g.quadraticCurveTo(fw / 2, -L / 2 + fw * 0.4, fw / 2, -L / 2 + fw * 1.4);
	g.lineTo(fw / 2, L * 0.36);
	g.quadraticCurveTo(fw * 0.3, L / 2, 0, L / 2);
	g.quadraticCurveTo(-fw * 0.3, L / 2, -fw / 2, L * 0.36);
	g.lineTo(-fw / 2, -L / 2 + fw * 1.4);
	g.quadraticCurveTo(-fw / 2, -L / 2 + fw * 0.4, 0, -L / 2);
	// Wings.
	for (const s of [-1, 1]) {
		g.moveTo((s * fw) / 2, rootLE);
		g.lineTo((s * S) / 2, rootLE + sweep);
		g.lineTo((s * S) / 2, rootLE + sweep + tipChord);
		g.lineTo((s * fw) / 2, rootTE);
		g.closePath();
		// Tailplane.
		const ht = S * 0.17;
		g.moveTo((s * fw) / 3, L * 0.33);
		g.lineTo(s * ht, L * 0.33 + sweep * 0.35 + L * 0.03);
		g.lineTo(s * ht, L * 0.33 + sweep * 0.35 + L * 0.07);
		g.lineTo((s * fw) / 3, L * 0.46);
		g.closePath();
	}
}

/** Passing over Kolkata, not landing or leaving CCU. */
function isOverflight(p) {
	return !!p && p.phase === "over";
}
function isVehicle(p) {
	return /^C[12]$/.test(p.category ?? "") || /^(FLW|FOLLOW|TUG|FIRE|CFT|OPS|AMB)/.test(p.callsign ?? "");
}
/** Fixed transmitters (the tower's test beacon, obstacles): not traffic, so not shown. */
function isFixed(p) {
	const fixed = /^(TWR|TOWER|BEACON|TEST)\d*$/;
	return /^C[3-5]$/.test(p.category ?? "") || [p.callsign, p.reg, p.type].some((v) => fixed.test(v ?? ""));
}
/** fire: crash fire tender · follow: follow-me car · van: other airside service vehicle. */
function vehicleKind(p) {
	const c = p.callsign ?? "";
	if (/^(FIRE|CFT|AMB)/.test(c) || (p.category === "C1" && !/^(FLW|FOLLOW)/.test(c))) return "fire";
	if (/^(FLW|FOLLOW)/.test(c)) return "follow";
	return "van";
}

/**
 * Airside vehicles, true to size from above (then exaggerated a little so they stay visible):
 * crash fire tenders are big red trucks with a light bar, follow-me cars are yellow with a
 * chequered roof sign, other service vans are white with an orange band.
 */
function drawVehicle(g, p, st, sx, sy, z, selected) {
	const m = worldMatrix(cam);
	const kind = vehicleKind(p);
	const [w, l] = kind === "fire" ? [3, 11] : kind === "follow" ? [1.9, 4.6] : [2.1, 5.4];
	const k = Math.max(1, (kind === "fire" ? 12 : 9) / (l * z));
	const blink = Math.floor(performance.now() / 350) % 2;
	g.setTransform(m[0], m[1], m[2], m[3], sx * DPR, sy * DPR);
	g.rotate((st.trk * Math.PI) / 180);
	g.scale(k, k);
	g.fillStyle = "rgba(30,35,30,0.25)";
	g.fillRect(-w / 2 + 0.3, -l / 2 + 0.4, w, l);
	const body = kind === "fire" ? "#c8161d" : kind === "follow" ? "#f6c000" : "#f4f5f6";
	g.fillStyle = body;
	g.fillRect(-w / 2, -l / 2, w, l);
	g.lineWidth = 0.9 / k / z;
	g.strokeStyle = INK;
	g.strokeRect(-w / 2, -l / 2, w, l);
	if (kind === "fire") {
		// Cab at the front, roof monitor (water cannon) behind it, white band and a light bar.
		g.fillStyle = "#2b3440";
		g.fillRect(-w / 2 + 0.3, -l / 2 + 0.5, w - 0.6, 1.3);
		g.fillStyle = "#ffffff";
		g.fillRect(-w / 2, l * 0.1, w, 0.5);
		g.fillStyle = "#9aa3ad";
		g.beginPath();
		g.arc(0, -l / 2 + 3, 0.6, 0, Math.PI * 2);
		g.fill();
		g.fillStyle = blink ? "#ff2a2a" : "#2a6dff";
		g.fillRect(-w / 2 + 0.2, -l / 2 + 2, w * 0.45, 0.45);
		g.fillStyle = blink ? "#2a6dff" : "#ff2a2a";
		g.fillRect(0.05, -l / 2 + 2, w * 0.45, 0.45);
	} else if (kind === "follow") {
		// Windscreen, then the FOLLOW ME roof board in black and yellow checks.
		g.fillStyle = "#2b3440";
		g.fillRect(-w / 2 + 0.2, -l / 2 + 0.9, w - 0.4, 0.8);
		const cw = (w - 0.2) / 4;
		for (let i = 0; i < 4; i++)
			for (let j = 0; j < 2; j++) {
				g.fillStyle = (i + j) % 2 ? "#111" : "#f6c000";
				g.fillRect(-w / 2 + 0.1 + i * cw, -0.2 + j * 0.45, cw, 0.45);
			}
		if (blink) {
			g.fillStyle = "#ffb000";
			g.fillRect(-0.35, 0.8, 0.7, 0.6);
		}
	} else {
		g.fillStyle = "#2b3440";
		g.fillRect(-w / 2 + 0.2, -l / 2 + 0.6, w - 0.4, 0.9);
		g.fillStyle = "#ff7a00";
		g.fillRect(-w / 2, 0.4, w, 0.5);
		if (blink) {
			g.fillStyle = "#ffb000";
			g.fillRect(-0.35, -l / 2 + 1.7, 0.7, 0.5);
		}
	}
	if (selected) {
		g.beginPath();
		g.arc(0, 0, l * 0.8, 0, Math.PI * 2);
		g.lineWidth = 1 / k / z;
		g.strokeStyle = "#c2452d";
		g.stroke();
	}
}

function drawPlane(g, p, st, sx, sy, lift, z, selected) {
	if (isVehicle(p)) return drawVehicle(g, p, st, sx, sy, z, selected);
	const [L, S, eng, props] = dims(p);
	const liv = livery(p);
	const { tail } = liv;
	// "Tiny" exaggeration: never smaller than ~16 px long on screen.
	const k = Math.max(1, 22 / (L * z));
	const m = worldMatrix(cam);
	const r = (st.trk * Math.PI) / 180;

	// Shadow on the ground.
	g.setTransform(m[0], m[1], m[2], m[3], sx * DPR, sy * DPR);
	g.rotate(r);
	g.scale(k, k);
	const shadowAlpha = st.gnd ? 0.22 : Math.max(0.05, 0.2 - lift / 8000);
	g.fillStyle = `rgba(30,35,30,${shadowAlpha})`;
	g.beginPath();
	planePath(g, L, S, props);
	g.fill();
	if (p.category === "A7") return;

	// The aircraft, lifted by altitude.
	g.setTransform(m[0], m[1], m[2], m[3], sx * DPR, (sy - lift * z * HEIGHT_K) * DPR);
	g.rotate(r);
	g.scale(k, k);
	const fw = Math.max(2.6, L * 0.1);
	const sweep = props ? 0 : S * 0.2;
	// Wings (and everything else) in wing grey, then the fuselage crown and tailplane over them.
	g.beginPath();
	planePath(g, L, S, props);
	g.fillStyle = liv.wing;
	g.fill();
	g.beginPath();
	fusePath(g, L, fw);
	g.fillStyle = liv.crown;
	g.fill();
	g.beginPath();
	stabPath(g, L, S, fw, sweep);
	g.fillStyle = liv.stab;
	g.fill();
	g.beginPath();
	planePath(g, L, S, props);
	g.lineWidth = 1.5 / k / z;
	g.lineJoin = "round";
	g.strokeStyle = INK;
	g.stroke();
	// The fin seen from above: its painted edge along the rear fuselage, widest at the root.
	g.fillStyle = tail;
	g.beginPath();
	g.moveTo(0, L * 0.22);
	g.quadraticCurveTo(fw * 0.16, L * 0.32, fw * 0.13, L * 0.49);
	g.lineTo(-fw * 0.13, L * 0.49);
	g.quadraticCurveTo(-fw * 0.16, L * 0.32, 0, L * 0.22);
	g.fill();
	// Engine cowlings.
	g.fillStyle = liv.eng;
	const span = S / 2;
	const pods = eng >= 4 ? [0.3, 0.55] : eng === 3 ? [0] : [0.33];
	for (const f of pods)
		for (const s of [-1, 1]) {
			if (eng === 3 && s === 1) continue;
			const ex = eng === 3 ? 0 : s * span * f;
			const ey = eng === 3 ? L * 0.38 : -L * 0.06 + (props ? 0 : S * 0.2 * f);
			// Nacelle: a rounded pod, wider for big fans (widebodies), slimmer for props.
			const nw = props ? 1.6 : L > 50 ? 3.2 : 2.3;
			const nl = props ? 4.5 : L > 50 ? 6.6 : 5;
			g.beginPath();
			g.roundRect(ex - nw / 2, ey - (props ? 2.6 : 3.2), nw, nl, [nw * 0.45, nw * 0.45, nw * 0.25, nw * 0.25]);
			g.fill();
		}
	// Winglets / wingtips.
	g.fillStyle = liv.tips;
	const tipY = -L * 0.08 + (props ? 0 : S * 0.2);
	for (const s of [-1, 1]) g.fillRect(s > 0 ? span - 1.6 : -span, tipY, 1.6, L * 0.05);

	// Up close: a proper model. Rounded fuselage shading, windscreen, wing panel lines,
	// engine intakes, livery cheatline and red/green navigation lights.
	if (L * k * z > 90) drawPlaneDetail(g, L, S, fw, liv, props, pods, eng, k, z);

	if (selected && L * k * z < 90) {
		g.beginPath();
		g.arc(0, 0, Math.max(L, S) * 0.75, 0, Math.PI * 2);
		g.lineWidth = 2 / k / z;
		g.strokeStyle = "#c2452d";
		g.stroke();
	}
}

function drawPlaneDetail(g, L, S, fw, liv, props, pods, eng, k, z) {
	const hair = 1 / k / z; // ~1 screen px in model units
	const sweep = props ? 0 : S * 0.2;
	// Fuselage: lit along one side, shaded along the other, so it reads as a cylinder.
	const body = g.createLinearGradient(-fw / 2, 0, fw / 2, 0);
	body.addColorStop(0, "rgba(255,255,255,0)");
	body.addColorStop(0.35, "rgba(255,255,255,0.0)");
	body.addColorStop(1, "rgba(60,70,90,0.28)");
	g.fillStyle = body;
	g.beginPath();
	g.moveTo(0, -L / 2);
	g.quadraticCurveTo(fw / 2, -L / 2 + fw * 0.4, fw / 2, -L / 2 + fw * 1.4);
	g.lineTo(fw / 2, L * 0.36);
	g.quadraticCurveTo(fw * 0.3, L / 2, 0, L / 2);
	g.quadraticCurveTo(-fw * 0.3, L / 2, -fw / 2, L * 0.36);
	g.lineTo(-fw / 2, -L / 2 + fw * 1.4);
	g.quadraticCurveTo(-fw / 2, -L / 2 + fw * 0.4, 0, -L / 2);
	g.fill();
	// Painted crowns that are not white show a darker band where the side paint wraps under.
	if (liv.crown !== WHITE) {
		g.fillStyle = "rgba(0,0,0,0.08)";
		g.fillRect(fw * 0.32, -L * 0.36, fw * 0.18, L * 0.7);
	}
	// Windscreen.
	g.fillStyle = "#1f2a38";
	g.beginPath();
	g.moveTo(-fw * 0.32, -L / 2 + fw * 0.9);
	g.lineTo(fw * 0.32, -L / 2 + fw * 0.9);
	g.lineTo(fw * 0.2, -L / 2 + fw * 0.55);
	g.lineTo(-fw * 0.2, -L / 2 + fw * 0.55);
	g.closePath();
	g.fill();
	g.fillStyle = "rgba(160,200,255,0.5)";
	g.fillRect(-fw * 0.22, -L / 2 + fw * 0.62, fw * 0.12, fw * 0.12);
	// Wing panel lines: flaps and ailerons along the trailing edge.
	g.strokeStyle = "rgba(40,50,65,0.35)";
	g.lineWidth = hair;
	g.beginPath();
	for (const s of [-1, 1]) {
		const rootTE = L * 0.16;
		const tipTE = -L * 0.08 + sweep + L * 0.05;
		for (const f of [0.25, 0.55, 0.8]) {
			const x = (s * fw) / 2 + (s * (S - fw) / 2) * f;
			const yTE = rootTE + (tipTE - rootTE) * f;
			g.moveTo(x, yTE);
			g.lineTo(x, yTE - L * 0.035);
		}
		// Flap hinge line.
		g.moveTo((s * fw) / 2, rootTE - L * 0.035);
		g.lineTo((s * S) / 2 * 0.95, tipTE - L * 0.035 * 0.6);
	}
	g.stroke();
	// Engine intakes: dark fronts on each pod.
	g.fillStyle = "#2a2f38";
	for (const f of pods)
		for (const s of [-1, 1]) {
			if (eng === 3 && s === 1) continue;
			const ex = eng === 3 ? 0 : s * (S / 2) * f;
			const ey = eng === 3 ? L * 0.38 : -L * 0.06 + sweep * f;
			g.beginPath();
			const nw = props ? 1.6 : L > 50 ? 3.2 : 2.3;
			g.ellipse(ex, ey - (props ? 2.6 : 3.2) + nw * 0.15, nw * 0.4, nw * 0.18, 0, 0, Math.PI * 2);
			g.fill();
		}
	// Navigation lights: red on the left wingtip, green on the right, white on the tail.
	const tipY = -L * 0.08 + sweep + L * 0.02;
	const dot = (x, y, c) => {
		g.fillStyle = c;
		g.beginPath();
		g.arc(x, y, Math.max(0.35, 2.2 * hair), 0, Math.PI * 2);
		g.fill();
	};
	dot(-S / 2, tipY, "#ff3b30");
	dot(S / 2, tipY, "#34c759");
	dot(0, L / 2, "#ffffff");
	// Door outlines near the nose and tail.
	g.strokeStyle = "rgba(40,50,65,0.3)";
	g.beginPath();
	for (const y of [-L * 0.38, L * 0.3]) {
		g.rect(-fw / 2, y, fw * 0.12, L * 0.02);
		g.rect(fw / 2 - fw * 0.12, y, fw * 0.12, L * 0.02);
	}
	g.stroke();
}

/* --------------------------------------------------------------------------------------------
 * Labels and names
 * ------------------------------------------------------------------------------------------ */

function flightName(p) {
	if (p.flight) return p.flight.replace(/^([A-Z0-9]{2})(\d+)/, "$1 $2");
	const m = /^([A-Z]{3})(\d+[A-Z]?)$/.exec(p.callsign || "");
	if (m && p.airline?.iata) return `${p.airline.iata} ${m[2]}`;
	return p.callsign || p.reg || p.hex.toUpperCase();
}
function code(a) {
	return a?.iata || a?.icao || "?";
}
function cityOf(a) {
	return a?.city || a?.name || code(a);
}
function routeText(p) {
	return p.route ? `${code(p.route.from)} → ${code(p.route.to)}` : "";
}

const listJoin = (a) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);
const ftText = (ft) => `${Math.round(ft / 100) * 100 > 0 ? (Math.round(ft / 100) * 100).toLocaleString("en-IN") : 0} ft`;
const kmText = (m) => (m < 10_000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000)} km`);

/** The runway an aircraft is on or lined up with, named for its direction of travel. */
function runwayFor(st) {
	let best = null;
	let bd = Infinity;
	for (const r of A.runways) {
		const [a, b] = r.line;
		const dx = b[0] - a[0];
		const dy = b[1] - a[1];
		const L = dx * dx + dy * dy;
		const t = Math.max(-2, Math.min(3, ((st.x - a[0]) * dx + (st.y - a[1]) * dy) / L));
		const d = Math.hypot(st.x - (a[0] + t * dx), st.y - (a[1] + t * dy));
		if (d < bd) [bd, best] = [d, r];
	}
	if (!best) return null;
	const [lo, hi] = best.ref.split("/");
	const north = Math.abs(((((st.trk - 6) % 360) + 540) % 360) - 180) < 90;
	return { ref: north ? lo : hi, off: bd };
}

/** A plain-language line about what the aircraft is doing, in the manner of a controller's strip. */
function statusSentence(p, st) {
	if (!st) return phaseText(p, st);
	if (st.bay) return p.parkedAt ? `Parked at bay ${st.bay}, transponder off` : `At bay ${st.bay}`;
	const dist = Math.hypot(st.x, st.y);
	if (p.ground || st.gnd) {
		if (st.spd <= 3) return "Holding on the ground";
		if (st.spd > 40) {
			const rw = runwayFor(st);
			const dep = p.route?.from?.icao === "VECC" || p.phase === "dep";
			return dep ? `Taking off from runway ${rw?.ref ?? ""} at ${Math.round(st.spd)} kt` : `Landed on runway ${rw?.ref ?? ""}, slowing through ${Math.round(st.spd)} kt`;
		}
		const goal = taxiGoal(p);
		const via = routeCache.hex === p.hex ? routeCache.path?.via ?? [] : [];
		return `Taxiing ${goal ? goal.what : ""}${via.length ? ` via ${listJoin(via)}` : ""} · ${Math.round(st.spd)} kt`;
	}
	const climb = p.climb ?? 0;
	const trend = climb > 300 ? "climbing through" : climb < -300 ? "descending through" : "level at";
	if (p.phase === "arr") {
		const rw = runwayFor(st);
		if (st.alt < 3500 && rw && rw.off < 600 && dist < 25_000) return `On final for runway ${rw.ref} · ${kmText(dist)} out at ${ftText(st.alt)}`;
		return `Inbound${p.route?.from ? ` from ${cityOf(p.route.from)}` : ""} · ${kmText(dist)} out, ${trend} ${ftText(st.alt)}`;
	}
	if (p.phase === "dep") return `Departed${p.route?.to ? ` for ${cityOf(p.route.to)}` : ""} · ${kmText(dist)} out, ${trend} ${ftText(st.alt)}`;
	return `Passing over at ${ftText(st.alt)} · ${kmText(dist)} from CCU`;
}

function phaseText(p, st) {
	if (st?.bay) return p.parkedAt ? `Parked at bay ${st.bay} (transponder off)` : `Bay ${st.bay}`;
	if (p.ground || st?.gnd) {
		if (!st || st.spd <= 3) return "On the ground";
		// Over ~40 kt on the ground is a runway roll, not a taxi.
		if (st.spd > 40) return `${p.route?.from?.icao === "VECC" || p.phase === "dep" ? "Take-off roll" : "Landing roll"} ${Math.round(st.spd)} kt`;
		const goal = taxiGoal(p);
		return `Taxiing ${Math.round(st.spd)} kt${goal ? ` · ${goal.what}` : ""}`;
	}
	if (p.phase === "arr") return p.alt < 4000 ? "On approach" : "Arriving";
	if (p.phase === "dep") return p.alt < 4000 ? "Climbing out" : "Departed";
	return "Passing over";
}

/* --------------------------------------------------------------------------------------------
 * Frame loop
 * ------------------------------------------------------------------------------------------ */

let selected = null; // hex
let hover = null;
let drawn = []; // [{hex, x, y}] screen positions from the last frame
let rain = [];
let currentSky = sky();
let skyDrawnFor = currentSky;
setInterval(() => {
	currentSky = sky();
	$("#phase").textContent = PHASE_LABEL[currentSky.phase];
	document.body.dataset.sky = currentSky.phase;
	// Shadows follow the sun: redraw the base when it has moved noticeably.
	if (Math.abs(currentSky.el - skyDrawnFor.el) > 1.5 || Math.abs(currentSky.az - skyDrawnFor.az) > 3) baseDirty = true;
}, 20_000);
let weather = null;
let labelled = new Set(); // labels shown last frame keep their place, so they do not flicker

function frame() {
	requestAnimationFrame(frame);
	if (!A) return;
	const nowMs = performance.now();
	const interacting = nowMs - lastInput < 140;
	if (descent) stepDescent(nowMs);
	stepCamera(nowMs);
	drawFog(nowMs);
	const moving = interacting || zoomGoal || glide || homing;
	if (baseDirty && !baseJob && !descent && (!moving || nowMs - lastBaseDraw > 250)) startBaseJob();
	if (baseJob && !descent) stepBaseJob(moving ? 5 : 9);
	placeBase();
	placeHorizon();

	// Following a selected aircraft moves the camera smoothly.
	const T = replayTime();
	shownT = T;
	directorStep(nowMs);
	if (follow && !tracks.has(follow)) follow = null; // gone out of range: back to the airport
	if (follow) {
		const tr = tracks.get(follow);
		const st = tr && (tr.shown ?? stateAt(tr, T));
		if (st) {
			// Centre the plane as drawn (raised by its altitude), not its shadow on the ground.
			const lift = st.gnd ? 0 : Math.min(st.alt * FT, 1600);
			const ry = (lift * HEIGHT_K) / TILT;
			const gx = st.x - ry * sinR;
			const gy = st.y - ry * cosR;
			const k = cam.z > 1 ? 0.25 : 0.08;
			cam.x += (gx - cam.x) * k;
			cam.y += (gy - cam.y) * k;
			markMoved();
		}
	}

	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.clearRect(0, 0, live.width, live.height);

	// Sky: darkness, then a warm/cool grade for dawn, golden hour and dusk.
	const sk = currentSky;
	const nf = sk.night;
	const [tr, tg, tb] = sk.tint;
	$("#night").style.background =
		`linear-gradient(to bottom, rgba(10,18,52,${(nf * 0.64).toFixed(3)}), rgba(16,24,60,${(nf * 0.56).toFixed(3)})),` +
		`linear-gradient(to bottom, rgba(${tr},${tg},${tb},${(sk.warm * 0.26).toFixed(3)}), rgba(${tr},${Math.round(tg * 0.8)},${tb},${(sk.warm * 0.1).toFixed(3)}))`;
	lights.style.opacity = String(Math.max(0, nf * 1.15 - 0.1));
	drawHaze();

	// Aircraft, back to front.
	const list = [];
	for (const [hex, tr] of tracks) {
		const raw = stateAt(tr, T);
		if (!raw) {
			tr.sm = tr.shown = null;
			continue;
		}
		const st = (tr.shown = smoothed(tr, raw, nowMs));
		const lift = st.gnd ? 0 : Math.min(st.alt * FT, 1600);
		const [sx, sy] = toScreen(st.x, st.y);
		const syAir = sy - lift * cam.z * HEIGHT_K; // where the plane itself is drawn
		if (sx < -200 || sx > W + 200 || (sy < -200 && syAir < -200) || (sy > H + 600 && syAir > H + 200)) continue;
		list.push({ hex, tr, st, sx, sy, lift });
	}
	list.sort((a, b) => a.sy - b.sy);
	ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
	for (const o of list) {
		watchTouchdown(o);
		if (!isVehicle(o.tr.info)) drawGlidePath(o);
	}
	drawPuffs(T);
	drawApproachFlash(nowMs);
	drawTaxiRoute(T);
	drawGroundMarkers(list, nowMs);
	drawn = [];
	for (const o of list) {
		drawPlane(ctx, o.tr.info, o.st, o.sx, o.sy, o.lift, cam.z, o.hex === selected);
		drawn.push({ hex: o.hex, x: o.sx, y: o.sy - o.lift * cam.z * HEIGHT_K });
	}
	ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
	for (const o of list) if (!isVehicle(o.tr.info)) drawAircraftLights(o, nf);
	// Labels: selected and hovered first, then airborne, then ground; skip any that would overlap,
	// and keep vehicles and parked aircraft quiet until zoomed in.
	const boxes = [];
	const rank = (o) => (o.hex === selected || o.hex === hover ? 0 : !o.st.gnd ? 1 : 2) * 2 + (labelled.has(o.hex) ? 0 : 1);
	const nowLabelled = new Set();
	for (const o of [...list].sort((p, q) => rank(p) - rank(q))) {
		const forced = o.hex === selected || o.hex === hover || (auto && o.hex === follow);
		const veh = isVehicle(o.tr.info);
		const show = forced || (veh ? cam.z > 1.1 : o.tr.parked ? cam.z > 0.7 : true);
		if (!show) continue;
		const y = o.sy - o.lift * cam.z * HEIGHT_K;
		const b = [o.sx - 36, y - 42, o.sx + 36, y - 14];
		if (!forced && boxes.some((q) => b[0] < q[2] && b[2] > q[0] && b[1] < q[3] && b[3] > q[1])) continue;
		boxes.push(b);
		nowLabelled.add(o.hex);
		drawLabel(o);
	}
	labelled = nowLabelled;
	drawTaxis(T);
	drawStationLabel();
	drawRain(nf);
	if (selected) updateCard(T);
}

/**
 * A ring on the ground under each aircraft on the ground, so its state reads at any zoom:
 * green breathing = at a gate with the transponder on; amber dashed, still = remembered at a
 * stand after the transponder went quiet; blue pulsing outward = taxiing. Zoomed far out, where a
 * plane is a few pixels, the ring becomes a solid dot.
 */
const MARK = { gate: "74, 222, 128", mem: "245, 166, 35", taxi: "96, 165, 250" };
function drawGroundMarkers(list, nowMs) {
	ctx.save();
	for (const o of list) {
		if (!o.st.gnd || isVehicle(o.tr.info)) continue;
		const kind = o.tr.parked ? "mem" : o.st.spd > 3 ? "taxi" : "gate";
		const rgb = MARK[kind];
		const len = dims(o.tr.info)[0] || 40;
		const r = Math.max(10, len * cam.z * 0.62); // never smaller than the plane icon
		const phase = reduceMotion ? 0.5 : ((nowMs + (parseInt(o.hex, 16) % 997)) % (kind === "taxi" ? 1400 : 2600)) / (kind === "taxi" ? 1400 : 2600);
		ctx.lineWidth = Math.max(1.5, Math.min(3, r / 10));
		if (kind === "mem") {
			ctx.setLineDash([4, 4]);
			ctx.strokeStyle = `rgba(${rgb}, 0.9)`;
			ctx.fillStyle = `rgba(${rgb}, 0.12)`;
			ctx.beginPath();
			ctx.ellipse(o.sx, o.sy, r, r * TILT, 0, 0, Math.PI * 2);
			ctx.fill();
			ctx.stroke();
			ctx.setLineDash([]);
		} else if (kind === "gate") {
			const a = 0.45 + 0.35 * Math.sin(phase * Math.PI * 2);
			ctx.strokeStyle = `rgba(${rgb}, ${0.55 + a * 0.4})`;
			ctx.fillStyle = `rgba(${rgb}, ${a * 0.25})`;
			ctx.beginPath();
			ctx.ellipse(o.sx, o.sy, r, r * TILT, 0, 0, Math.PI * 2);
			ctx.fill();
			ctx.stroke();
		} else {
			ctx.strokeStyle = `rgba(${rgb}, 0.9)`;
			ctx.beginPath();
			ctx.ellipse(o.sx, o.sy, r * 0.8, r * 0.8 * TILT, 0, 0, Math.PI * 2);
			ctx.stroke();
			// The pulse: a ring that grows and fades.
			const rr = r * (0.8 + phase * 0.9);
			ctx.strokeStyle = `rgba(${rgb}, ${0.8 * (1 - phase)})`;
			ctx.beginPath();
			ctx.ellipse(o.sx, o.sy, rr, rr * TILT, 0, 0, Math.PI * 2);
			ctx.stroke();
		}
	}
	ctx.restore();
}

/* --------------------------------------------------------------------------------------------
 * Landing and take-off: glide path, landing lights, strobes, tyre smoke, take-off haze
 * ------------------------------------------------------------------------------------------ */

const puffs = []; // world-space particles: { x, y, t0, life, r, kind }

/** The threshold an aircraft on final is heading for, if any. */
function finalThreshold(st) {
	let best = null;
	let bd = 16000;
	for (const t of A.thresholds) {
		// Landing direction: 01x → 006°, 19x → 186°.
		const hdg = t.ref.startsWith("01") ? 6.2 : 186.2;
		const off = Math.abs(((((st.trk - hdg) % 360) + 540) % 360) - 180);
		if (off > 35) continue;
		const dx = t.at[0] - st.x;
		const dy = t.at[1] - st.y;
		const d = Math.hypot(dx, dy);
		// It must be ahead of the aircraft.
		const brg = (Math.atan2(dx, -dy) * 180) / Math.PI;
		const ahead = Math.abs(((((brg - st.trk) % 360) + 540) % 360) - 180) < 30;
		if (ahead && d < bd) {
			bd = d;
			best = t;
		}
	}
	return best;
}

function drawGlidePath(o) {
	const p = o.tr.info;
	const st = o.st;
	if (st.gnd || st.alt > 3500 || p.phase === "dep" || st.climb > 300) return;
	const t = finalThreshold(st);
	if (!t) return;
	const [tx, ty] = toScreen(t.at[0], t.at[1]);
	const px = o.sx;
	const py = o.sy - o.lift * cam.z * HEIGHT_K;
	const grd = ctx.createLinearGradient(px, py, tx, ty);
	grd.addColorStop(0, "rgba(255,197,49,0.75)");
	grd.addColorStop(1, "rgba(255,197,49,0.08)");
	ctx.strokeStyle = grd;
	ctx.lineWidth = 2;
	ctx.setLineDash([6, 6]);
	ctx.lineDashOffset = -performance.now() / 40; // flows toward the runway
	ctx.beginPath();
	ctx.moveTo(px, py);
	ctx.lineTo(tx, ty);
	ctx.stroke();
	ctx.setLineDash([]);
	// Its shadow track on the ground.
	ctx.strokeStyle = "rgba(40,40,40,0.18)";
	ctx.lineWidth = 1;
	ctx.beginPath();
	ctx.moveTo(o.sx, o.sy);
	ctx.lineTo(tx, ty);
	ctx.stroke();
	// Touchdown target.
	const pulse = 6 + 3 * Math.sin(performance.now() / 300);
	ctx.strokeStyle = "rgba(255,197,49,0.8)";
	ctx.lineWidth = 1.5;
	ctx.beginPath();
	ctx.ellipse(tx, ty, pulse, pulse * TILT, 0, 0, Math.PI * 2);
	ctx.stroke();
}

/** Air → ground near a runway at speed: tyre smoke. Fast on a runway: engine haze or spray. */
function watchTouchdown(o) {
	const tr = o.tr;
	const st = o.st;
	if (isVehicle(tr.info)) return;
	const now = performance.now();
	if (tr.wasAir === false && !st.gnd && st.alt < 1500 && cam.z > 0.18) {
		puffs.push({ x: st.x, y: st.y, t0: now, life: 1800, r: 0, kind: "word", text: "WHOOSH!", rot: -0.12 });
	}
	if (tr.wasAir && st.gnd && st.spd > 70) {
		if (cam.z > 0.18) puffs.push({ x: st.x, y: st.y, t0: now + 100, life: 1800, r: 0, kind: "word", text: rnd(st.x) < 0.5 ? "SCREECH!" : "TOUCHDOWN!", rot: 0.1 });
		const r = (st.trk * Math.PI) / 180;
		for (let i = 0; i < 14; i++) {
			const back = 8 + Math.random() * 20;
			puffs.push({ x: st.x - Math.sin(r) * back + (Math.random() - 0.5) * 8, y: st.y + Math.cos(r) * back + (Math.random() - 0.5) * 8, t0: now + i * 40, life: 2600 + Math.random() * 1200, r: 4 + Math.random() * 6, kind: "smoke" });
		}
	}
	tr.wasAir = !st.gnd;
	// Take-off roll (or landing rollout): a fading wake behind the engines.
	if (st.gnd && st.spd > 55 && (!tr.lastWake || now - tr.lastWake > 70)) {
		tr.lastWake = now;
		const r = (st.trk * Math.PI) / 180;
		const back = 25 + Math.random() * 10;
		puffs.push({ x: st.x - Math.sin(r) * back, y: st.y + Math.cos(r) * back, t0: now, life: 1400, r: 5 + Math.random() * 4, kind: isRaining() ? "spray" : "haze" });
	}
	if (puffs.length > 600) puffs.splice(0, puffs.length - 600);
}

function drawPuffs() {
	const now = performance.now();
	for (let i = puffs.length - 1; i >= 0; i--) {
		const f = puffs[i];
		const age = (now - f.t0) / f.life;
		if (age < 0) continue;
		if (age >= 1) {
			puffs.splice(i, 1);
			continue;
		}
		if (f.kind === "word") {
			const [wx, wy] = toScreen(f.x, f.y, cam, 0);
			const pop = age < 0.15 ? 0.6 + (age / 0.15) * 0.55 : 1.15 - (age - 0.15) * 0.15;
			ctx.save();
			ctx.translate(wx, wy - 30 - age * 18);
			ctx.rotate(f.rot);
			ctx.scale(pop, pop);
			ctx.globalAlpha = age > 0.75 ? (1 - age) / 0.25 : 1;
			ctx.font = `900 20px ${COMIC}`;
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			ctx.lineJoin = "miter";
			ctx.lineWidth = 5;
			ctx.strokeStyle = INK;
			ctx.strokeText(f.text, 2, 2);
			ctx.strokeText(f.text, 0, 0);
			ctx.fillStyle = f.text === "WHOOSH!" ? "#7fd4ff" : "#ffd400";
			ctx.fillText(f.text, 0, 0);
			ctx.restore();
			continue;
		}
		const [sx, sy] = toScreen(f.x, f.y, cam, age * 6);
		const rr = (f.r + age * f.r * 2.2) * cam.z * 1.6;
		const a = (1 - age) * (f.kind === "smoke" ? 0.5 : f.kind === "spray" ? 0.35 : 0.16);
		const col = f.kind === "spray" ? "220,230,240" : f.kind === "smoke" ? "235,235,232" : "250,245,235";
		const grd = ctx.createRadialGradient(sx, sy, 0, sx, sy, Math.max(1, rr));
		grd.addColorStop(0, `rgba(${col},${a})`);
		grd.addColorStop(1, `rgba(${col},0)`);
		ctx.fillStyle = grd;
		ctx.fillRect(sx - rr, sy - rr, rr * 2, rr * 2);
	}
}

/** Strobes, beacon and landing lights, in screen space over the aircraft. */
function drawAircraftLights(o, nf) {
	const p = o.tr.info;
	const st = o.st;
	const [L, S] = dims(p);
	const k = Math.max(1, 22 / (L * cam.z));
	const r = (st.trk * Math.PI) / 180;
	const fx = Math.sin(r);
	const fy = -Math.cos(r);
	const at = (along, side) => toScreen(st.x + fx * along * k - fy * side * k, st.y + fy * along * k + fx * side * k, cam, o.lift);
	const t = performance.now() + (parseInt(p.hex, 16) % 997);
	const glow = (x, y, rad, rgb, a) => {
		const grd = ctx.createRadialGradient(x, y, 0, x, y, rad);
		grd.addColorStop(0, `rgba(255,255,255,${a})`);
		grd.addColorStop(0.3, `rgba(${rgb},${a * 0.8})`);
		grd.addColorStop(1, `rgba(${rgb},0)`);
		ctx.fillStyle = grd;
		ctx.fillRect(x - rad, y - rad, rad * 2, rad * 2);
	};
	const vis = 0.35 + 0.65 * nf;
	// Red beacon: on whenever engines run (moving or airborne).
	if (!st.gnd || st.spd > 1) {
		if (t % 1000 < 120) {
			const [bx, by] = at(0, 0);
			glow(bx, by, 7 + 6 * nf, "255,40,30", 0.9 * vis);
		}
	}
	// White wingtip strobes on the runway and in the air: double flash.
	const onRunwayFast = st.gnd && st.spd > 40;
	if (!st.gnd || onRunwayFast) {
		const ph = t % 1200;
		if (ph < 60 || (ph > 140 && ph < 200)) {
			for (const sd of [-1, 1]) {
				const [wx, wy] = at(-L * 0.05, (sd * S) / 2);
				glow(wx, wy, 6 + 8 * nf, "220,235,255", vis);
			}
		}
	}
	// Landing lights: low and arriving/departing, or rolling fast on the runway.
	const low = !st.gnd && st.alt < 6000 && (p.phase === "arr" || p.phase === "dep");
	if (low || onRunwayFast) {
		const [nx, ny] = at(L * 0.45, 0);
		const [ax, ay] = at(L * 0.45 + 220 / Math.max(1, k * 0.6), 0);
		const ang = Math.atan2(ay - ny, ax - nx);
		const len = Math.hypot(ax - nx, ay - ny) * (0.6 + 0.8 * nf);
		const a = 0.25 + 0.55 * nf;
		ctx.save();
		ctx.translate(nx, ny);
		ctx.rotate(ang);
		const beam = ctx.createLinearGradient(0, 0, len, 0);
		beam.addColorStop(0, `rgba(255,248,225,${a})`);
		beam.addColorStop(1, "rgba(255,248,225,0)");
		ctx.fillStyle = beam;
		ctx.beginPath();
		ctx.moveTo(0, 0);
		ctx.lineTo(len, -len * 0.18);
		ctx.lineTo(len, len * 0.18);
		ctx.closePath();
		ctx.fill();
		ctx.restore();
		glow(nx, ny, 5 + 10 * nf, "255,250,230", 0.9);
	}
}

const COMIC = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';
function drawLabel(o) {
	const p = o.tr.info;
	const tip = o.sy - o.lift * cam.z * HEIGHT_K - Math.max(10, 16 * cam.z);
	const y = tip - 14;
	const text = flightName(p);
	const sub = o.st.gnd ? "" : `${Math.round(o.st.alt / 100) * 100 >= 1000 ? `${Math.round(o.st.alt / 100) / 10}k` : Math.round(o.st.alt)} ft`;
	const sel = o.hex === selected;
	ctx.font = `700 12px ${COMIC}`;
	const tw = ctx.measureText(text).width;
	ctx.font = `400 10px ${COMIC}`;
	const sw = sub ? ctx.measureText(sub).width + 7 : 0;
	const w = tw + sw + 14;
	const x = o.sx - w / 2;
	// Bubble with a tail pointing at the aircraft, then a hard comic shadow.
	const bubble = (dx, dy) => {
		ctx.beginPath();
		ctx.rect(Math.round(x + dx), Math.round(y - 10 + dy), Math.round(w), 19);
		ctx.moveTo(o.sx - 4 + dx, y + 9 + dy);
		ctx.lineTo(o.sx + 1 + dx, tip + dy);
		ctx.lineTo(o.sx + 4 + dx, y + 9 + dy);
	};
	ctx.fillStyle = INK;
	bubble(2, 2);
	ctx.fill();
	ctx.fillStyle = sel ? "#ffd400" : "rgba(30,30,30,0.86)";
	bubble(0, 0);
	ctx.fill();
	ctx.strokeStyle = sel ? INK : "#5a5a5a";
	ctx.lineWidth = 2;
	ctx.lineJoin = "miter";
	ctx.stroke();
	// Cover the seam between bubble and tail.
	ctx.fillStyle = sel ? "#ffd400" : "rgba(30,30,30,0.86)";
	ctx.fillRect(o.sx - 3, y + 7.6, 6.5, 2.4);
	ctx.textAlign = "left";
	ctx.textBaseline = "middle";
	ctx.font = `700 12px ${COMIC}`;
	if (!sel) {
		ctx.fillStyle = "#3f3f3f";
		ctx.fillText(text, x + 8, y + 1);
	}
	ctx.fillStyle = sel ? INK : "#ffffff";
	ctx.fillText(text, x + 7, y);
	if (sub) {
		ctx.font = `400 10px ${COMIC}`;
		ctx.fillStyle = sel ? "#3f3f3f" : "#ffd400";
		ctx.fillText(sub, x + 7 + tw + 7, y);
	}
	ctx.globalAlpha = 1;
}

/* --------------------------------------------------------------------------------------------
 * Weather: haze (Kolkata winters), rain (monsoon)
 * ------------------------------------------------------------------------------------------ */

function hazeAmount() {
	const vis = weather?.metar?.visibility;
	let km = null;
	if (typeof vis === "number") km = vis * 1.609; // aviationweather.gov reports statute miles
	else if (typeof vis === "string") km = vis.includes("+") ? 10 : parseFloat(vis) * 1.609;
	const omVis = weather?.current?.visibility;
	if (km == null && typeof omVis === "number") km = omVis / 1000;
	if (km == null || km >= 8) return 0;
	return Math.min(0.62, (8 - km) / 12);
}

function drawHaze() {
	const a = hazeAmount();
	const el = $("#haze");
	if (a <= 0) {
		el.style.background = "none";
		return;
	}
	const nf = currentSky.night;
	const c = nf > 0.5 ? "120,128,150" : "236,232,220";
	const a2 = nf > 0.5 ? a * 0.3 : a;
	el.style.background = `linear-gradient(to bottom, rgba(${c},${a2}) 0%, rgba(${c},${a2 * 0.55}) 55%, rgba(${c},${a2 * 0.3}) 100%)`;
}

function isRaining() {
	const wx = weather?.metar?.wx ?? "";
	return /RA|DZ|TS|SH/.test(wx) || (weather?.current?.rain ?? 0) > 0.1;
}

function drawRain(nf) {
	if (!isRaining()) {
		rain = [];
		return;
	}
	while (rain.length < 260) rain.push({ x: Math.random() * W, y: Math.random() * H, v: 9 + Math.random() * 6 });
	ctx.strokeStyle = nf > 0.5 ? "rgba(190,200,220,0.35)" : "rgba(120,140,160,0.35)";
	ctx.lineWidth = 1;
	ctx.beginPath();
	for (const d of rain) {
		ctx.moveTo(d.x, d.y);
		ctx.lineTo(d.x - 2, d.y + d.v * 1.4);
		d.y += d.v;
		d.x -= 1.3;
		if (d.y > H) {
			d.y = -10;
			d.x = Math.random() * (W + 40);
		}
	}
	ctx.stroke();
}

async function loadWeather() {
	try {
		const res = await fetch("/api/weather");
		if (res.ok) weather = await res.json();
		const wx = QS.get("wx"); // ?wx=clear|fog|rain previews weather
		if (wx && weather?.metar) {
			if (wx === "clear") Object.assign(weather.metar, { wx: "", visibility: "6+" });
			if (wx === "fog") Object.assign(weather.metar, { wx: "FG", visibility: 0.3 });
			if (wx === "rain") Object.assign(weather.metar, { wx: "+TSRA", visibility: 2 });
		}
	} catch {}
	renderWeather();
	setTimeout(loadWeather, 5 * 60_000);
}

const WX = { HZ: "Haze", BR: "Mist", FG: "Fog", RA: "Rain", "-RA": "Light rain", "+RA": "Heavy rain", TS: "Thunderstorm", TSRA: "Thunderstorm, rain", DZ: "Drizzle", SHRA: "Showers", FU: "Smoke", DU: "Dust" };

function renderWeather() {
	const el = $("#wx");
	const m = weather?.metar;
	if (!m) {
		el.textContent = "Weather unavailable";
		return;
	}
	const visKm = hazeVisKm(m.visibility);
	const words = (m.wx || "")
		.split(" ")
		.filter(Boolean)
		.map((w) => WX[w] ?? w)
		.join(", ");
	const wind = m.windKt ? `${m.windDir === "VRB" ? "variable" : `${String(m.windDir).padStart(3, "0")}°`} ${m.windKt} kt${m.gustKt ? ` G${m.gustKt}` : ""}` : "calm";
	const rwy = weather.runway ? ` · RWY ${weather.runway} (est.)` : "";
	el.textContent = REAL
		? weatherSentence(m, words)
		: retroWeather(m, words, visKm);
	el.title = m.raw;
	$("#metar-full").textContent = m.raw;
}
/** Compact, for the retro top bar: "18°C · Mist 2.2 km · 350°/4 kt · RWY 01R". The full METAR is the tooltip. */
function retroWeather(m, words, visKm) {
	const wind = !m.windKt ? "calm" : `${m.windDir === "VRB" ? "VRB" : `${String(m.windDir).padStart(3, "0")}°`}/${m.windKt}${m.gustKt ? `G${m.gustKt}` : ""} kt`;
	const vis = visKm.startsWith("10") ? "" : ` ${visKm}`; // only worth saying when it is not clear
	const sky = words ? `${words.split(",")[0]}${vis}` : vis ? `VIS${vis}` : "";
	return [`${Math.round(m.tempC)}°C`, sky, wind, weather.runway ? `RWY ${weather.runway}` : ""].filter(Boolean).join(" · ");
}
/** "24°, mist, light wind from the north-west." */
function weatherSentence(m, words) {
	const POINTS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
	let wind = "calm";
	if (m.windKt) {
		const strength = m.windKt < 8 ? "light" : m.windKt < 16 ? "moderate" : m.windKt < 25 ? "strong" : "very strong";
		const from = m.windDir === "VRB" ? "variable" : `from the ${POINTS[Math.round(Number(m.windDir) / 45) % 8]}`;
		wind = `${strength} wind ${from}${m.gustKt ? `, gusting ${m.gustKt} kt` : ""}`;
	}
	return `${Math.round(m.tempC)}°, ${(words || "clear").toLowerCase()}, ${wind}.`;
}
function hazeVisKm(v) {
	if (typeof v === "string" && v.includes("+")) return "10+ km";
	const n = typeof v === "number" ? v : parseFloat(v);
	if (!Number.isFinite(n)) return "–";
	const km = n * 1.609;
	return km >= 10 ? "10+ km" : `${km.toFixed(1)} km`;
}

/* --------------------------------------------------------------------------------------------
 * Kolkata's yellow taxis on VIP Road and Jessore Road (simulated, for life on the streets)
 * ------------------------------------------------------------------------------------------ */

let taxis = null;
function makeTaxis() {
	const roads = A.roads.filter((r) => ["trunk", "primary", "secondary", "motorway"].includes(r.cls) && r.line.length >= 2);
	const lens = roads.map((r) => {
		let L = 0;
		const cum = [0];
		for (let i = 1; i < r.line.length; i++) cum.push((L += Math.hypot(r.line[i][0] - r.line[i - 1][0], r.line[i][1] - r.line[i - 1][1])));
		return { r, L, cum };
	});
	const out = [];
	let k = 1;
	for (const e of lens) {
		const n = Math.floor(e.L / 170);
		for (let i = 0; i < n; i++) {
			k++;
			out.push({ e, s0: rnd(k) * e.L, v: (7 + rnd(k + 1) * 6) * (rnd(k + 2) < 0.5 ? 1 : -1), lane: rnd(k + 2) < 0.5 ? -3 : 3, yellow: rnd(k + 3) < 0.55, hue: Math.floor(rnd(k + 4) * 4) });
		}
	}
	return out;
}
function along(e, s) {
	s = ((s % (2 * e.L)) + 2 * e.L) % (2 * e.L);
	const back = s > e.L;
	if (back) s = 2 * e.L - s;
	let i = 1;
	while (i < e.cum.length - 1 && e.cum[i] < s) i++;
	const a = e.r.line[i - 1];
	const b = e.r.line[i];
	const f = (s - e.cum[i - 1]) / (e.cum[i] - e.cum[i - 1] || 1);
	let dir = Math.atan2(b[0] - a[0], -(b[1] - a[1]));
	if (back) dir += Math.PI;
	return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, dir];
}
const CAR = ["#e8e6e1", "#a8b0b8", "#5c6670", "#b23a2e"];
function drawTaxis(T) {
	if (cam.z < 0.3) return;
	taxis ??= makeTaxis();
	const m = worldMatrix(cam);
	const v = viewBounds(cam, 50);
	const t = T / 1000;
	const night = currentSky.night > 0.5;
	for (const c of taxis) {
		const [x, y, dir] = along(c.e, c.s0 + c.v * t);
		if (x < v[0] || x > v[2] || y < v[1] || y > v[3]) continue;
		const [sx, sy] = toScreen(x, y);
		ctx.setTransform(m[0], m[1], m[2], m[3], sx * DPR, sy * DPR);
		ctx.rotate(dir + (c.v < 0 ? Math.PI : 0) * 0);
		ctx.translate(c.lane * (c.v > 0 ? 1 : -1), 0);
		ctx.fillStyle = c.yellow ? "#f5c518" : CAR[c.hue];
		ctx.fillRect(-1, -2.3, 2, 4.6);
		ctx.fillStyle = "rgba(30,35,45,0.75)";
		ctx.fillRect(-0.85, -1.2, 1.7, 1.1);
		if (night) {
			ctx.fillStyle = "rgba(255,240,190,0.55)";
			ctx.beginPath();
			ctx.moveTo(-0.8, -2.3);
			ctx.lineTo(-2.6, -9);
			ctx.lineTo(2.6, -9);
			ctx.lineTo(0.8, -2.3);
			ctx.fill();
		}
	}
	ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
}

/* --------------------------------------------------------------------------------------------
 * Movements ticker: arrivals by ETA, departures by state
 * ------------------------------------------------------------------------------------------ */

let tickerKey = "";
function renderTicker() {
	const items = [];
	for (const [, tr] of tracks) {
		const p = shownInfo(tr);
		if (!p || isVehicle(p) || p.parkedAt) continue;
		const d = Math.hypot(p.pos[0], p.pos[1]);
		if (p.phase === "arr" && !p.ground) {
			const eta = p.speed > 60 ? d / (p.speed * KT) / 60 : null;
			items.push({ k: eta ?? 99, p, what: eta != null ? (eta < 1.5 ? "LANDING NOW" : `LANDING ~${Math.round(eta)} MIN`) : "INBOUND" });
		} else if (p.ground && p.speed > 3) {
			items.push({ k: 0.5, p, what: p.route?.from?.icao === "VECC" ? "TAXIING OUT" : "TAXIING" });
		} else if (p.phase === "dep" && !p.ground && d < 30000) {
			items.push({ k: 2, p, what: "JUST DEPARTED" });
		}
	}
	items.sort((a, b) => a.k - b.k);
	const flap = (t) => [...t].map((ch) => `<span class="ch">${ch === " " ? "&nbsp;" : escapeHtml(ch)}</span>`).join("");
	const html = items.length
		? items
				.slice(0, 12)
				.map(({ p, what }) => `<span class="mv"><b>${escapeHtml(flightName(p))}</b>${flap(p.route ? `${code(p.route.from)}→${code(p.route.to)}` : p.type || "----")}<em>${what}</em></span>`)
				.join("")
		: `<span class="mv"><em>NO MOVEMENTS RIGHT NOW · CCU IS QUIET</em></span>`;
	const key = html.replace(/~\d+ MIN/g, "");
	if (key === tickerKey) return;
	tickerKey = key;
	const el = $("#flaps");
	el.innerHTML = html;
	el.style.setProperty("--dur", `${Math.max(30, items.length * 9)}s`);
}

/* --------------------------------------------------------------------------------------------
 * Metro (estimated from the published timetable — not live)
 * ------------------------------------------------------------------------------------------ */

function istParts(d = new Date()) {
	const s = d.toLocaleString("en-GB", { timeZone: "Asia/Kolkata", hour12: false, weekday: "short", hour: "2-digit", minute: "2-digit" });
	const [wd, hm] = s.split(" ");
	const [h, m] = hm.split(":").map(Number);
	return { wd: wd.replace(",", ""), mins: h * 60 + m, hm };
}

function nextMetro() {
	const { wd, mins } = istParts();
	// Departures from Jai Hind (Airport): weekdays 07:40–21:18, about every 18 min; weekends start later.
	const first = wd === "Sun" ? 9 * 60 + 40 : 7 * 60 + 40;
	const last = wd === "Sat" || wd === "Sun" ? 21 * 60 + 10 : 21 * 60 + 18;
	if (mins > last || mins < first - 60) return null;
	const n = Math.max(0, Math.ceil((mins - first) / 18));
	const t = first + n * 18;
	if (t > last) return null;
	return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

function drawStationLabel() {
	if (cam.z < 0.12) return;
	const st = A.stations.find((s) => s.name === "Jai Hind");
	if (!st) return;
	const [x, y] = toScreen(st.at[0], st.at[1]);
	if (x < -100 || y < -50 || x > W + 100 || y > H + 50) return;
	ctx.fillStyle = "#e1b10e";
	ctx.beginPath();
	ctx.arc(x, y, 5, 0, Math.PI * 2);
	ctx.fill();
	ctx.strokeStyle = "#fff";
	ctx.lineWidth = 2;
	ctx.stroke();
	const nm = nextMetro();
	ctx.font = "600 11px ui-sans-serif, system-ui";
	ctx.fillStyle = "#4a3e10";
	ctx.textAlign = "center";
	ctx.fillText("Jai Hind (Airport) Ⓜ · জয় হিন্দ", x, y - 10);
	if (nm && cam.z > 0.25) {
		ctx.font = "500 10px ui-sans-serif, system-ui";
		ctx.fillText(`next to Noapara ~${nm} (est.)`, x, y + 16);
	}
}

/* --------------------------------------------------------------------------------------------
 * Panel: flights list, card, collection, TV mode
 * ------------------------------------------------------------------------------------------ */

let openPage = null;
const TITLES = { flights: "Flight board", logbook: "Logbook", airport: "The airport", sources: "Sources", about: "About Tiny CCU", contribute: "Contribute" };
const isPhone = () => window.innerWidth <= 760;
function openDrawer(page) {
	if (isPhone() && selected) select(null); // one sheet at a time on a phone
	openPage = page;
	$("#drawer").hidden = false;
	$("#drawer-title").textContent = TITLES[page] ?? page;
	for (const x of document.querySelectorAll("#bar nav button[data-page]")) x.setAttribute("aria-pressed", String(x.dataset.page === page));
	for (const sct of document.querySelectorAll(".page")) sct.hidden = sct.id !== `page-${page}`;
	if (page === "logbook") renderCollection();
	if (page === "flights") renderList();
	if (page === "contribute") renderContribute();
}
function renderContribute() {
	const cfg = window.TINYCCU ?? {};
	const btn = (href, label) => `<a class="btn" href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`;
	const donate = (cfg.donate ?? []).filter((d) => d.url).map((d) => btn(d.url, d.label)).join("");
	const donors = (cfg.donors ?? []).map((d) => String(d).trim()).filter(Boolean);
	const upi = cfg.upi ? `<div class="upi"><span>UPI</span><code>${escapeHtml(cfg.upi)}</code><button class="btn ghost" id="copy-upi">Copy</button></div>` : "";
	$("#page-contribute").innerHTML = `
		<p class="lede">Tiny CCU is a non-commercial, open-source hobby project: no ads, no tracking, nothing for sale. Code, data fixes and a little money for the APIs all help.</p>
		<h3><span>For developers</span></h3>
		<ul class="attrib">
			<li>Cloudflare Worker + Durable Object, plain Canvas 2D, no framework. <code>npm install</code>, <code>npm run dev</code>.</li>
			<li>Wanted: proper taxi routing from the AIP's standard taxi routes, metro trains on the Yellow Line, more aircraft art, ground vehicles.</li>
			<li>Fix the map at the source: <a href="https://www.openstreetmap.org/#map=15/22.6539/88.4467" target="_blank" rel="noopener">edit CCU on OpenStreetMap</a>. Taxiway names are missing there.</li>
		</ul>
		${cfg.github ? `<div class="btns">${btn(cfg.github, "View the code on GitHub")}${btn(`${cfg.github.replace(/\/$/, "")}/issues`, "Report a problem")}</div>` : ""}
		<h3><span>Chip in for API costs</span></h3>
		<p class="lede">Positions are free, but live schedules (gates, belts, delays) and routes come from paid APIs. Donations go only to those bills, never to profit.</p>
		<p class="lede">Every donor is thanked by name here on the site. If you would rather not be named, just say so and you will be listed as Anonymous.</p>
		${donate || upi ? `<div class="btns">${donate}</div>${upi}` : `<p class="empty">Donation links are coming soon.</p>`}
		<h3><span>Thank you</span>${donors.length ? `<span>${donors.length}</span>` : ""}</h3>
		${donors.length ? `<ul class="donors">${donors.map((d) => `<li>${escapeHtml(d)}</li>`).join("")}</ul>` : `<p class="empty">Be the first name here.</p>`}`;
	$("#copy-upi")?.addEventListener("click", (e) => {
		navigator.clipboard?.writeText(cfg.upi);
		e.target.textContent = "Copied";
	});
}
function closeDrawer() {
	openPage = null;
	$("#drawer").hidden = true;
	for (const x of document.querySelectorAll("#bar nav button[data-page]")) x.setAttribute("aria-pressed", "false");
}
for (const b of document.querySelectorAll("#bar nav button[data-page]")) {
	b.addEventListener("click", () => (openPage === b.dataset.page ? closeDrawer() : openDrawer(b.dataset.page)));
}
$("#drawer-close").addEventListener("click", closeDrawer);

// Switch between the realistic and retro styles. The style is set as the page loads, so this
// reloads; the choice is remembered in this browser, and the URL shares it.
{
	const btn = $("#style-toggle");
	const next = REAL ? "retro" : "realistic";
	btn.querySelector(".lbl").textContent = REAL ? "Retro" : "Realistic";
	btn.title = REAL ? "Switch to the retro, blocky style" : "Switch to the realistic style";
	btn.setAttribute("aria-label", btn.title);
	btn.addEventListener("click", () => {
		try {
			localStorage.setItem("tinyccu.style", next);
		} catch {}
		const url = new URL(location.href);
		if (next === "retro") url.searchParams.set("style", "retro");
		else url.searchParams.delete("style");
		location.href = url.toString();
	});
}
// Realistic style: one panel. Pages open inside it, under the buttons, instead of a side drawer.
// On phones it stays a bottom sheet: inside the bar, the bar's blur would confine it to the bar.
function placeDrawer() {
	const want = REAL && window.innerWidth > 760 ? $("#bar") : document.body;
	const d = $("#drawer");
	if (d.parentElement !== want) want.append(d);
}
placeDrawer();
window.addEventListener("resize", placeDrawer);

let hintGone = false;
function hideHint() {
	if (hintGone) return;
	hintGone = true;
	$("#hint").classList.add("gone");
}
setTimeout(hideHint, 12_000);

function escapeHtml(s = "") {
	return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

let listFilter = "all"; // all | air | ground | gates

/** When this track last touched down, from its samples (ms), if we saw it. */
function landedAt(tr) {
	const s = tr.samples;
	for (let i = s.length - 1; i > 0; i--) if (s[i].gnd && !s[i - 1].gnd) return s[i].t;
	return null;
}
const agoText = (ms) => {
	const m = Math.max(0, Math.round(ms / 60_000));
	return m < 1 ? "just now" : m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

function renderList() {
	const groups = { arr: [], dep: [], ground: [], over: [], veh: [] };
	for (const [, tr] of tracks) {
		const p = shownInfo(tr);
		if (!p) continue; // not reached yet in the replay
		if (isVehicle(p)) groups.veh.push(p);
		else groups[p.phase === "ground" || p.ground ? "ground" : p.phase ?? "over"].push(p);
	}
	const total = groups.arr.length + groups.dep.length + groups.ground.length;
	$("#count").textContent = total ? String(total) : "";
	renderSummary(groups);
	if (openPage !== "flights") return;
	const dist = (p) => Math.hypot(p.pos[0], p.pos[1]);
	const row = (p) => {
		const { tail } = livery(p);
		const air = !p.ground && p.phase !== "ground";
		const st = isVehicle(p) ? "AIRSIDE" : !air ? (p.parkedAt ? "PARKED" : p.speed > 3 ? "TAXIING" : "ON STAND") : p.phase === "arr" ? `↘ ${(p.alt / 1000).toFixed(1)}K` : p.phase === "dep" ? `↗ ${(p.alt / 1000).toFixed(1)}K` : `${Math.round(p.alt / 100)}`.padStart(3, "0") === "NaN" ? "" : `FL${String(Math.round(p.alt / 100)).padStart(3, "0")}`;
		const where = p.route ? `${code(p.route.from)} → ${code(p.route.to)}` : p.type || "—";
		const sub = p.route ? (p.phase === "dep" || (p.route.from?.icao === "VECC" && !air) ? cityOf(p.route.to) : cityOf(p.route.from)) : p.airline?.name || "";
		return `<div class="row${p.hex === selected ? " sel" : ""}" data-hex="${p.hex}"><i class="tail" style="background:${tail}"></i><span class="fl">${escapeHtml(flightName(p))}</span><span class="rt">${escapeHtml(where)}<small>${escapeHtml(sub)}</small></span><span class="st${air ? " air" : ""}">${escapeHtml(st)}</span></div>`;
	};
	const sec = (title, arr) => (arr.length ? `<h3><span>${title}</span><span>${arr.length}</span></h3>${arr.sort((a, b) => dist(a) - dist(b)).map(row).join("")}` : "");
	// Gates: aircraft on a bay, live ("at gate") or remembered after the transponder went quiet.
	const gates = groups.ground.filter((p) => p.bay);
	const taxi = groups.ground.filter((p) => !p.bay);
	const gateRow = (p) => {
		const { tail } = livery(p);
		const tr = tracks.get(p.hex);
		const landed = tr && landedAt(tr);
		const T = shownT ?? replayTime();
		const when = p.parkedAt ? `last heard ${agoText(T - p.parkedAt)}` : landed ? `landed ${agoText(T - landed)}` : p.route?.from?.icao === "VECC" ? `for ${cityOf(p.route.to)}` : "";
		const badge = p.parkedAt ? `<span class="st mem" title="Transponder off: remembered where it parked">Remembered</span>` : `<span class="st">At gate</span>`;
		return `<div class="row${p.hex === selected ? " sel" : ""}" data-hex="${p.hex}"><i class="tail" style="background:${tail}"></i><span class="fl">${escapeHtml(flightName(p))}</span><span class="rt">Bay ${escapeHtml(p.bay)}${p.type ? ` · ${escapeHtml(p.type)}` : ""}<small>${escapeHtml(when)}</small></span>${badge}</div>`;
	};
	const gateSec = gates.length
		? `<h3><span>At the gates</span><span>${gates.length}</span></h3>${gates
				.sort((a, b) => String(a.bay).localeCompare(String(b.bay), "en", { numeric: true }))
				.map(gateRow)
				.join("")}`
		: `<p class="empty">No aircraft at the gates right now${groups.ground.length ? "" : " (ground traffic needs the relay)"}.</p>`;
	const airN = groups.arr.length + groups.dep.length + groups.over.length;
	const tabs = [
		["all", "All", total + groups.over.length + groups.veh.length],
		["air", "Air", airN],
		["ground", "Ground", groups.ground.length + groups.veh.length],
		["gates", "Gates", gates.length],
	];
	const page = $("#page-flights");
	// The tabs are built once and only their counts change, so a tap never lands on a replaced button.
	if (!page.querySelector(".seg")) {
		page.innerHTML = `<div class="seg" role="tablist">${tabs.map(([k, label]) => `<button role="tab" data-f="${k}">${label}<b></b></button>`).join("")}</div><div class="fl-body"></div>`;
		for (const b of page.querySelectorAll(".seg button"))
			b.addEventListener("click", () => {
				listFilter = b.dataset.f;
				renderList();
			});
	}
	for (const [k, , n] of tabs) {
		const b = page.querySelector(`.seg button[data-f="${k}"]`);
		b.setAttribute("aria-selected", String(listFilter === k));
		const t = String(n);
		if (b.lastChild.textContent !== t) b.lastChild.textContent = t;
	}
	const html =
		listFilter === "air"
			? sec("Arrivals", groups.arr) + sec("Departures", groups.dep) + sec("Overhead", groups.over.slice(0, 20))
			: listFilter === "ground"
				? sec("Taxiing and holding", taxi) + gateSec.replace("<h3>", "<h3 class='sub'>") + sec("Airside vehicles", groups.veh)
				: listFilter === "gates"
					? gateSec
					: sec("Arrivals", groups.arr) + sec("Departures", groups.dep) + sec("On the ground", groups.ground) + sec("Overhead", groups.over.slice(0, 12)) + sec("Airside vehicles", groups.veh);
	const el = page.querySelector(".fl-body");
	el.innerHTML = html || `<p class="empty">NO TRAFFIC IN RANGE · Kolkata is quiet. Check back in a minute.</p>`;
	el.innerHTML += `<p class="legend"><span><i style="--c:rgb(${MARK.gate})"></i>At gate</span><span><i class="dash" style="--c:rgb(${MARK.mem})"></i>Remembered</span><span><i style="--c:rgb(${MARK.taxi})"></i>Taxiing</span></p>`;
	el.innerHTML += `<p class="fine">Live via ${escapeHtml(liveSource || "…")}, shown ${delayLabel()} behind real life so movement is smooth. Routes are schedule-based unless a live board confirms them.</p>`;
	// Overflights (not landing or leaving CCU) just open their card; everything else flies there.
	for (const r of el.querySelectorAll(".row"))
		r.addEventListener("click", () => select(r.dataset.hex, !isOverflight(tracks.get(r.dataset.hex)?.info)));
}

/** One plain sentence about the airport right now, and the live count. */
function renderSummary(groups) {
	const parked = groups.ground.filter((p) => p.parkedAt || p.speed <= 3).length;
	const moving = groups.arr.length + groups.dep.length + groups.ground.length - parked;
	const rwy = weather?.runway;
	const parts = [];
	if (rwy) parts.push(`Runway ${rwy} in use`);
	parts.push(`${moving} aircraft moving, ${parked} parked`);
	const text = `${parts.join(" · ")}.`;
	const el = $("#summary");
	if (el.textContent !== text) el.textContent = text;
	// Phones: the same facts in one compact strip at the bottom.
	const ms = $("#mstat");
	if (ms) {
		const wx = Number.isFinite(weather?.metar?.tempC) ? `${Math.round(weather.metar.tempC)}°` : "";
		const m = `<i class="${Date.now() - lastPollOk < 30_000 ? "on" : ""}"></i><b>${moving + parked}</b> live<span>·</span><b>${moving}</b> moving<span>·</span><b>${parked}</b> parked${rwy ? `<span>·</span>RWY <b>${rwy}</b>` : ""}${wx ? `<span>·</span>${wx}` : ""}`;
		if (ms.innerHTML !== m) ms.innerHTML = m;
	}
	const pill = $("#live-pill");
	const ok = Date.now() - lastPollOk < 30_000;
	const pillHtml = `<i class="${ok ? "on" : ""}"></i>${ok ? "Live" : "Reconnecting"} · ${moving + parked}`;
	if (pill.innerHTML !== pillHtml) pill.innerHTML = pillHtml;
}

function select(hex, fly = false) {
	if (hex && isPhone() && openPage) closeDrawer(); // one sheet at a time on a phone
	selected = hex;
	follow = fly ? hex : follow === hex ? hex : null;
	$("#card").hidden = !hex;
	renderList();
}

let cardDetailsOpen = false;

/* Aircraft photos from Planespotters.net (via /api/photo), with the photographer's credit. */
const photos = new Map(); // reg or hex → photo, null (none), or "loading"
function photoHtml(p) {
	if (isVehicle(p)) return "";
	const id = p.reg ? `reg=${encodeURIComponent(p.reg)}` : `hex=${p.hex}`;
	const ph = photos.get(id);
	if (ph === undefined) {
		photos.set(id, "loading");
		fetch(`/api/photo?${id}`)
			.then((r) => (r.ok ? r.json() : {}))
			.catch(() => ({}))
			.then((j) => {
				photos.set(id, j.thumb ? j : null);
				$("#card").dataset.key = ""; // draw the card again, now with the photo
			});
	}
	if (ph === "loading") return `<div class="photo loading" aria-hidden="true"></div>`;
	if (!ph) return "";
	const ratio = ph.w && ph.h ? ` style="aspect-ratio:${ph.w}/${ph.h}"` : "";
	return `<figure class="photo"><a href="${escapeHtml(ph.link)}" target="_blank" rel="noopener"${ratio}><img src="${escapeHtml(ph.thumb)}" alt="${escapeHtml(p.reg || "This aircraft")}" loading="lazy" referrerpolicy="no-referrer" /></a><figcaption>Photo © ${escapeHtml(ph.by || "unknown")} · <a href="${escapeHtml(ph.link)}" target="_blank" rel="noopener">Planespotters.net</a></figcaption></figure>`;
}
function updateCard(T) {
	const tr = tracks.get(selected);
	if (!tr) {
		$("#card").hidden = true;
		selected = null;
		return;
	}
	const p = shownInfo(tr) ?? tr.info; // as at the moment on the map
	const st = tr.shown ?? stateAt(tr, T);
	const { tail } = livery(p);
	const r = p.route;
	const status = statusSentence(p, st);
	const card = $("#card");
	const last = tr.samples[tr.samples.length - 1];
	const age = last ? Math.max(0, Math.round((T - Math.min(T, last.t)) / 1000)) : null;
	const key = JSON.stringify([p.hex, p.flight, r, p.gate, p.reg, status, Math.round((st?.alt ?? 0) / 100), Math.round(st?.spd ?? 0), follow === p.hex]);
	if (card.dataset.key !== key) {
		card.dataset.key = key;
		const stub = [
			[st?.bay ? "Bay" : p.gate ? "Gate" : "Altitude", st?.bay ? st.bay : p.gate ? `${p.gate}${p.terminal ? ` · T${p.terminal}` : ""}` : st?.gnd ? "Ground" : ftText(st?.alt ?? p.alt)],
			["Speed", `${Math.round(st?.spd ?? p.speed)} kt`],
		];
		if (p.squawk) stub.push(["Squawk", p.squawk]);
		if (p.belt) stub.push(["Belt", p.belt]);
		if (p.delayMin) stub.push(["Delay", `${p.delayMin} min`]);
		const leg = (a, cls = "") =>
			a
				? `<div class="${cls}"><b>${escapeHtml(code(a))}</b><span>${escapeHtml(a.name || cityOf(a))}</span></div>`
				: `<div class="${cls}"><b>···</b><span>Unknown</span></div>`;
		const facts = [
			["Model", p.desc || p.type || "Unknown"],
			["Tail number", p.reg || "—"],
			["Type", [p.type, p.category && WAKE[p.category]].filter(Boolean).join(" · ") || "—"],
		];
		card.innerHTML = `
		<div class="main">
			<i class="strip" style="background:${tail}"></i>
			<button class="close" aria-label="Close">✕</button>
			<div class="top"><b>${escapeHtml(flightName(p))}</b>${escapeHtml(p.airline?.name || "")}${p.callsign && p.callsign !== flightName(p) ? ` · ${escapeHtml(p.callsign)}` : ""}</div>
			${r?.from || r?.to ? `<div class="legs">${leg(r?.from)}<div class="plane">→</div>${leg(r?.to, "to")}</div>` : `<p class="noroute">${isOverflight(p) ? "Passing over Kolkata" : "At or near CCU"} · route not published for ${escapeHtml(p.callsign || "this flight")}</p>`}
			<div class="status"><span>Status</span><p>${escapeHtml(status)}</p><small class="age"></small></div>
			${photoHtml(p)}
			${isOverflight(p) ? "" : `<button class="follow${follow === p.hex ? " on" : ""}" type="button" aria-pressed="${follow === p.hex}">${follow === p.hex ? "Following" : "Follow"}</button>`}
			<details class="more"${cardDetailsOpen ? " open" : ""}>
				<summary>Details</summary>
				<dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${escapeHtml(v)}</dd></div>`).join("")}</dl>
				<div class="src">${p.flight ? "Route and gate from a live schedule." : r ? "Route from published schedules; may differ today." : "No route on file for this callsign."}</div>
			</details>
		</div>
		<div class="stub">${stub.map(([k, v]) => `<div><span>${k}</span>${escapeHtml(v)}</div>`).join("")}</div>`;
		card.querySelector(".more").addEventListener("toggle", (e) => (cardDetailsOpen = e.target.open));
		card.querySelector(".follow")?.addEventListener("click", () => {
			follow = follow === p.hex ? null : p.hex;
			if (follow) {
				// Zoom in close enough to see it taxi, then track it.
				const L = dims(p)[0] || 40;
				const zT = Math.min(Z_MAX, Math.max(cam.z, 120 / L));
				if (zT > cam.z * 1.05) zoomSmooth(W / 2, H / 2, zT / cam.z);
			}
		});
		card.querySelector(".close").addEventListener("click", () => {
			selected = null;
			follow = null;
			card.hidden = true;
			renderList();
		});
	}
	const ageEl = card.querySelector(".age");
	const ageText = age == null ? "" : `${delayLabel()} behind real life`;
	if (ageEl && ageEl.textContent !== ageText) ageEl.textContent = ageText;
}
const WAKE = { A1: "light", A2: "small", A3: "medium", A4: "high-vortex", A5: "heavy", A7: "helicopter" };

/* Collection: airlines and types you have seen at CCU (stored in this browser). */
const COLL_KEY = "tinyccu.collection.v1";
const collection = JSON.parse(localStorage.getItem(COLL_KEY) || '{"airlines":{},"types":{}}');
function noteCollection(p) {
	if (isVehicle(p)) return;
	const near = p.ground || (p.alt < 4000 && Math.hypot(p.pos[0], p.pos[1]) < 20_000);
	if (!near) return;
	let changed = false;
	if (p.airline?.icao && !collection.airlines[p.airline.icao]) {
		collection.airlines[p.airline.icao] = { name: p.airline.name || p.airline.icao, at: Date.now() };
		changed = true;
	}
	if (p.type && !collection.types[p.type]) {
		collection.types[p.type] = { name: p.desc || p.type, at: Date.now() };
		changed = true;
	}
	if (changed) {
		localStorage.setItem(COLL_KEY, JSON.stringify(collection));
		if (openPage === "collection") renderCollection();
	}
}
const WISHLIST = ["IGO", "AIC", "AXB", "AKJ", "SEJ", "LLR", "UAE", "QTR", "SIA", "THA", "BBC", "UBG", "DRK", "BTN", "FDB", "AXM", "MAS", "ETD", "CPA", "BDA"];
function renderCollection() {
	const names = { IGO: "IndiGo", AIC: "Air India", AXB: "Air India Express", AKJ: "Akasa Air", SEJ: "SpiceJet", LLR: "Alliance Air", UAE: "Emirates", QTR: "Qatar Airways", SIA: "Singapore Airlines", THA: "Thai Airways", BBC: "Biman Bangladesh", UBG: "US-Bangla", DRK: "Druk Air", BTN: "Bhutan Airlines", FDB: "flydubai", AXM: "AirAsia", MAS: "Malaysia Airlines", ETD: "Etihad", CPA: "Cathay Pacific", BDA: "Blue Dart" };
	const extra = Object.keys(collection.airlines).filter((k) => !WISHLIST.includes(k));
	const stamps = [...WISHLIST, ...extra]
		.map((k) => {
			const got = collection.airlines[k];
			const { tail } = liveryOf(k);
			return `<div class="stamp${got ? " got" : ""}"><i style="background:${tail}"></i>${escapeHtml(names[k] || got?.name || k)}</div>`;
		})
		.join("");
	const types = Object.entries(collection.types)
		.sort((a, b) => a[1].at - b[1].at)
		.map(([k, v]) => `<span title="${escapeHtml(v.name)}">${escapeHtml(k)}</span>`)
		.join("");
	$("#page-logbook").innerHTML = `<p class="lede">Every airline and aircraft type you catch near CCU gets stamped here.</p>
		<h3><span>Airlines</span><span>${Object.keys(collection.airlines).length}/${WISHLIST.length + extra.length}</span></h3><div class="stamps">${stamps}</div>
		<h3><span>Aircraft types</span><span>${Object.keys(collection.types).length}</span></h3><div class="types">${types || '<p class="empty">None yet.</p>'}</div>
		<p class="fine">Kept in this browser only.</p>`;
}

let follow = null;

/* --------------------------------------------------------------------------------------------
 * Input: drag to pan, wheel/pinch to zoom, tap to select
 * ------------------------------------------------------------------------------------------ */

let lastInput = 0;
let userMoved = false;
for (const ev of ["pointerdown", "wheel"])
	live.addEventListener(
		ev,
		() => {
			userMoved = true;
			homing = null; // the user takes over
			stopAutopilot();
		},
		{ passive: true },
	);
$("#home").addEventListener("click", goHome);
$("#tilt").addEventListener("click", cycleTilt);
$("#watch").addEventListener("click", () => (auto ? stopAutopilot() : startAutopilot()));
$("#oa-stop").addEventListener("click", stopAutopilot);
$("#oa-full").addEventListener("click", () => toggleFullscreen());
function toggleFullscreen() {
	if (document.fullscreenElement) document.exitFullscreen?.();
	else document.documentElement.requestFullscreen?.().catch(() => {});
}
// ?watch starts in autopilot (for a TV or a second screen). Otherwise, after five quiet minutes
// with nothing open, the camera starts directing itself; any touch takes it back.
{
	const wantWatch = QS.has("watch");
	setInterval(() => {
		if (auto || descent || !A) return;
		if (wantWatch && !userMoved) return startAutopilot();
		if (!selected && !openPage && performance.now() - lastInput > 5 * 60_000 && document.visibilityState === "visible") startAutopilot();
	}, 2000);
}
live.addEventListener("contextmenu", (e) => e.preventDefault()); // right-drag tilts
window.addEventListener("resize", () => {
	requestAnimationFrame(() => A && !userMoved && !descent && fitAirport()); // after resize() updates W, H
});
/* --------------------------------------------------------------------------------------------
 * Autopilot: the camera directs itself, like a live broadcast. It cuts to the most interesting
 * thing happening (a landing beats a take-off beats a taxi beats an arrival far out), stays
 * with it until the moment is over, and between movements tours the parked aircraft. Any touch,
 * drag, scroll or key hands the camera back.
 * ------------------------------------------------------------------------------------------ */

let auto = null; // { hex, kind, since, tour: Set of hexes already toured }
let autoTick = 0;

/** What a track is doing right now, as a shot, with how much it is worth watching. */
function shotFor(tr) {
	const p = shownInfo(tr);
	if (!p || isVehicle(p)) return null;
	const st = tr.shown ?? stateAt(tr, shownT ?? replayTime());
	if (!st) return null;
	const dist = Math.hypot(st.x, st.y);
	if (st.gnd) {
		if (st.spd > 40) return { kind: p.phase === "dep" || p.route?.from?.icao === "VECC" ? "takeoff" : "rollout", score: 98, p, st };
		if (st.spd > 4) return { kind: "taxi", score: 55, p, st };
		return { kind: "parked", score: 10, p, st };
	}
	if (p.phase === "arr") {
		if (st.alt < 4500 && dist < 22_000) return { kind: "final", score: 100 - dist / 1000, p, st };
		if (dist < 60_000) return { kind: "inbound", score: 40 - dist / 3000, p, st };
	}
	if (p.phase === "dep" && dist < 30_000 && st.alt < 9000) return { kind: "climb", score: st.alt < 3000 ? 90 : 45, p, st };
	return null;
}

/** Is the current shot still worth holding? */
function shotLive(kind, shot, held) {
	if (!shot) return false;
	switch (kind) {
		case "final":
		case "rollout":
			// Down, slowed and a beat to settle.
			return shot.kind === "final" || shot.kind === "rollout" || (shot.kind === "taxi" && held < 12_000);
		case "takeoff":
		case "climb":
			return (shot.kind === "takeoff" || shot.kind === "climb") && shot.st.alt < 5000;
		case "taxi":
			return shot.kind === "taxi" && held < 25_000;
		case "inbound":
			return shot.kind === "inbound" && held < 20_000;
		case "parked":
			return held < 9000;
	}
	return false;
}

/** Frame a shot: closer and lower for runway moments, wider for aircraft far out. */
function frameShot(shot) {
	const len = dims(shot.p)[0] || 40;
	const [px, pitchDeg] = {
		final: [120, 34],
		rollout: [140, 34],
		takeoff: [140, 34],
		climb: [80, 40],
		taxi: [150, 42],
		inbound: [50, PITCH_DEFAULT],
		parked: [170, 42],
	}[shot.kind];
	follow = shot.p.hex;
	zoomGoal = { z: Math.min(Z_MAX, Math.max(Z_MIN, px / len)), sx: W / 2, sy: H / 2 };
	tiltTo(pitchDeg);
}

function directorStep(nowMs) {
	if (!auto || nowMs - autoTick < 500) return;
	autoTick = nowMs;
	const shots = [];
	for (const [, tr] of tracks) {
		const sh = shotFor(tr);
		if (sh) shots.push(sh);
	}
	const cur = auto.hex && tracks.get(auto.hex) ? shotFor(tracks.get(auto.hex)) : null;
	const held = nowMs - auto.since;
	const best = shots.filter((x) => x.kind !== "parked").sort((a, b) => b.score - a.score)[0];
	let next = null;
	if (!shotLive(auto.kind, cur, held)) next = best;
	// Something much better (a landing while touring the apron) cuts in after a minimum shot.
	else if (best && best.p.hex !== auto.hex && held > 8000 && best.score > (cur?.score ?? 0) + 30) next = best;
	if (!next && !shotLive(auto.kind, cur, held)) {
		// Quiet: tour the apron, one parked aircraft after another.
		const parked = shots.filter((x) => x.kind === "parked" && !auto.tour.has(x.p.hex));
		if (!parked.length) auto.tour.clear();
		next = parked[Math.floor(Math.random() * parked.length)] ?? shots.find((x) => x.kind === "parked") ?? null;
		if (next) auto.tour.add(next.p.hex);
	}
	if (next && (next.p.hex !== auto.hex || next.kind !== auto.kind)) {
		auto.hex = next.p.hex;
		auto.kind = next.kind;
		auto.since = nowMs;
		frameShot(next);
	} else if (!next && !cur) {
		// Nothing at all: the whole airport.
		auto.hex = null;
		auto.kind = null;
		if (follow) goHome();
	}
	renderOnAir(auto.hex ? (cur && cur.p.hex === auto.hex ? cur : next) : null);
}

const SHOT_TAG = { final: "ON FINAL", rollout: "LANDING", takeoff: "TAKE-OFF", climb: "DEPARTING", taxi: "TAXIING", inbound: "INBOUND", parked: "ON STAND" };
function renderOnAir(shot) {
	const el = $("#onair");
	if (!el) return;
	if (!shot) {
		$("#oa-tag").textContent = "WATCHING";
		$("#oa-title").textContent = "Kolkata airport";
		$("#oa-sub").textContent = "Waiting for the next movement";
		$("#oa-line").textContent = "";
		return;
	}
	const p = shot.p;
	$("#oa-tag").textContent = SHOT_TAG[shot.kind] ?? "LIVE";
	$("#oa-title").textContent = `${flightName(p)}${p.airline?.name ? ` · ${p.airline.name}` : ""}`;
	$("#oa-sub").textContent = p.route ? `${cityOf(p.route.from)} → ${cityOf(p.route.to)}` : p.type || "";
	$("#oa-line").textContent = statusSentence(p, shot.st);
}

function startAutopilot() {
	if (auto || descent) return;
	select(null);
	closeDrawer();
	hideHint();
	auto = { hex: null, kind: null, since: 0, tour: new Set() };
	autoTick = 0;
	document.body.classList.add("autopilot");
	$("#onair").hidden = false;
	$("#watch")?.setAttribute("aria-pressed", "true");
}
function stopAutopilot() {
	if (!auto) return;
	auto = null;
	follow = null;
	document.body.classList.remove("autopilot");
	$("#onair").hidden = true;
	$("#watch")?.setAttribute("aria-pressed", "false");
	tiltTo(PITCH_DEFAULT);
}

function markMoved() {
	baseDirty = true;
	lastInput = performance.now();
}
let Z_MIN = 0.06;
let FIT_Z = 0; // zoom that frames the whole airport
const Z_MAX = 12; // close enough to read an airline's livery
function zoomAt(sx, sy, factor) {
	const [wx, wy] = toWorld(sx, sy);
	cam.z = Math.min(Z_MAX, Math.max(Z_MIN, cam.z * factor));
	const [nx, ny] = toWorld(sx, sy);
	cam.x += wx - nx;
	cam.y += wy - ny;
	markMoved();
}

/* Smooth camera: wheel and keys set a zoom target that the camera eases toward; a released drag
 * keeps gliding and slows down, as on a phone map. */
let zoomGoal = null; // { z, sx, sy }
let glide = null; // { vx, vy } in screen px per ms
let homing = null; // animated return to the whole-airport view

/** Tilt the camera, keeping the ground point at the screen centre where it is. */
function tiltTo(deg) {
	pitchGoal = Math.min(PITCH_MAX, Math.max(PITCH_MIN, deg));
	if (reduceMotion) {
		setPitch(pitchGoal);
		pitchGoal = null;
		markMoved();
	}
	updateTiltUi();
}
const PITCH_STEPS = [
	[PITCH_DEFAULT, "Diorama"],
	[PITCH_MIN, "Low"],
	[PITCH_MAX, "Top-down"],
];
function cycleTilt() {
	const cur = pitchGoal ?? pitch;
	let i = PITCH_STEPS.findIndex(([d]) => Math.abs(d - cur) < 2);
	tiltTo(PITCH_STEPS[(i + 1) % PITCH_STEPS.length][0]);
}
function updateTiltUi() {
	const cur = pitchGoal ?? pitch;
	const step = PITCH_STEPS.find(([d]) => Math.abs(d - cur) < 2);
	const b = $("#tilt");
	if (b) b.title = `Camera angle: ${step ? step[1] : `${Math.round(cur)}°`} (T to change; Shift-drag or right-drag to tilt)`;
}
updateTiltUi();

/** Fly back to the view of the whole airport. */
function goHome() {
	const [x0, y0, z0] = [cam.x, cam.y, cam.z];
	fitAirport();
	const [x1, y1, z1] = [cam.x, cam.y, cam.z];
	[cam.x, cam.y, cam.z] = [x0, y0, z0];
	follow = null;
	glide = null;
	zoomGoal = null;
	homing = reduceMotion ? null : { t0: performance.now(), x0, y0, z0, x1, y1, z1 };
	if (!homing) [cam.x, cam.y, cam.z] = [x1, y1, z1];
	markMoved();
}
let dragVel = { vx: 0, vy: 0, t: 0 };
function zoomSmooth(sx, sy, factor) {
	const from = zoomGoal ? zoomGoal.z : cam.z;
	// While following an aircraft, zoom about it (the screen centre) and keep following.
	if (follow) [sx, sy] = [W / 2, H / 2];
	zoomGoal = { z: Math.min(Z_MAX, Math.max(Z_MIN, from * factor)), sx, sy };
	hideHint();
}
function panScreen(dx, dy) {
	const rx = -dx / cam.z;
	const ry = -dy / (cam.z * TILT);
	cam.x += rx * cosR + ry * sinR;
	cam.y += -rx * sinR + ry * cosR;
}
let lastStep = performance.now();
function stepCamera(now) {
	const dt = Math.min(50, now - lastStep);
	lastStep = now;
	if (!descent) clampCam();
	if (zoomGoal) {
		const k = 1 - Math.exp(-dt / 70); // ~70 ms time constant
		const next = cam.z * (zoomGoal.z / cam.z) ** k;
		zoomAt(zoomGoal.sx, zoomGoal.sy, next / cam.z);
		if (Math.abs(zoomGoal.z / cam.z - 1) < 0.002) {
			zoomAt(zoomGoal.sx, zoomGoal.sy, zoomGoal.z / cam.z);
			zoomGoal = null;
		}
	}
	if (pitchGoal != null) {
		const k = 1 - Math.exp(-dt / 110);
		const next = Math.abs(pitchGoal - pitch) < 0.2 ? pitchGoal : pitch + (pitchGoal - pitch) * k;
		setPitch(next);
		if (next === pitchGoal) pitchGoal = null;
		markMoved();
	}
	if (homing) {
		// Ease position and zoom together (zoom in log space, so it feels even).
		const k = Math.min(1, (now - homing.t0) / 650);
		const e = k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2;
		cam.x = lerp(homing.x0, homing.x1, e);
		cam.y = lerp(homing.y0, homing.y1, e);
		cam.z = homing.z0 * (homing.z1 / homing.z0) ** e;
		markMoved();
		if (k >= 1) homing = null;
	}
	if (glide) {
		panScreen(glide.vx * dt, glide.vy * dt);
		const f = Math.exp(-dt / 260); // friction
		glide.vx *= f;
		glide.vy *= f;
		markMoved();
		if (Math.hypot(glide.vx, glide.vy) < 0.02) glide = null;
	}
}

const pointers = new Map();
let dragStart = null;
let pinch = null;
live.addEventListener("pointerdown", (e) => {
	live.setPointerCapture(e.pointerId);
	pointers.set(e.pointerId, [e.clientX, e.clientY]);
	glide = null;
	zoomGoal = null;
	dragVel = { vx: 0, vy: 0, t: performance.now(), x: e.clientX, y: e.clientY };
	if (pointers.size === 1) dragStart = { x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y, moved: false, tilt: e.shiftKey || e.button === 2 ? pitch : null };
	if (pointers.size === 2) {
		const [a, b] = [...pointers.values()];
		pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), z: cam.z };
	}
});
live.addEventListener("pointermove", (e) => {
	if (!pointers.has(e.pointerId)) {
		const h = pick(e.clientX, e.clientY);
		hover = h;
		live.classList.toggle("clickable", !!h);
		return;
	}
	pointers.set(e.pointerId, [e.clientX, e.clientY]);
	if (pointers.size === 2 && pinch) {
		const [a, b] = [...pointers.values()];
		const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
		const target = Math.min(Z_MAX, Math.max(Z_MIN, (pinch.z * d) / pinch.d));
		zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, target / cam.z);
		return;
	}
	if (!dragStart) return;
	const dx = e.clientX - dragStart.x;
	const dy = e.clientY - dragStart.y;
	if (Math.hypot(dx, dy) > 4) dragStart.moved = true;
	if (!dragStart.moved) return;
	live.classList.add("dragging");
	if (dragStart.tilt != null) {
		// Drag up to look across the airfield, down to look straight down.
		pitchGoal = null;
		setPitch(dragStart.tilt + dy * 0.25);
		updateTiltUi();
		markMoved();
		return;
	}
	follow = null;
	hideHint();
	{
		// Track release velocity (smoothed) for the glide.
		const now = performance.now();
		const dtv = Math.max(1, now - dragVel.t);
		const a = Math.min(1, dtv / 60);
		dragVel.vx = dragVel.vx * (1 - a) + ((e.clientX - dragVel.x) / dtv) * a;
		dragVel.vy = dragVel.vy * (1 - a) + ((e.clientY - dragVel.y) / dtv) * a;
		dragVel.t = now;
		dragVel.x = e.clientX;
		dragVel.y = e.clientY;
	}
	// Screen delta → world delta (inverse of rotation and tilt).
	const rx = -dx / cam.z;
	const ry = -dy / (cam.z * TILT);
	cam.x = dragStart.cx + rx * cosR + ry * sinR;
	cam.y = dragStart.cy - rx * sinR + ry * cosR;
	markMoved();
});
const endPointer = (e) => {
	pointers.delete(e.pointerId);
	live.classList.remove("dragging");
	if (pointers.size < 2) pinch = null;
	if (pointers.size === 0) {
		if (dragStart && !dragStart.moved) {
			const h = pick(e.clientX, e.clientY);
			select(h, false);
			if (h) {
				follow = h;
				// Glide in until the aircraft is ~150 px long (never zoom out to do it).
				const L = dims(tracks.get(h)?.info ?? {})[0] || 40;
				const zT = Math.min(Z_MAX, Math.max(cam.z, 150 / L));
				if (zT > cam.z * 1.05) zoomGoal = { z: zT, sx: W / 2, sy: H / 2 };
			}
		} else if (dragStart && dragStart.tilt == null && performance.now() - dragVel.t < 80 && Math.hypot(dragVel.vx, dragVel.vy) > 0.15) {
			glide = { vx: dragVel.vx, vy: dragVel.vy };
		}
		dragStart = null;
	}
};
live.addEventListener("pointerup", endPointer);
live.addEventListener("dblclick", (e) => zoomSmooth(e.clientX, e.clientY, 2));
live.addEventListener("pointercancel", endPointer);
live.addEventListener(
	"wheel",
	(e) => {
		e.preventDefault();
		// Trackpad pinch (ctrlKey) follows the fingers directly; mouse wheels ease.
		if (e.ctrlKey) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
		else zoomSmooth(e.clientX, e.clientY, Math.exp(-Math.max(-300, Math.min(300, e.deltaY)) * 0.0022));
	},
	{ passive: false },
);
window.addEventListener("keydown", (e) => {
	if (/INPUT|TEXTAREA/.test(document.activeElement?.tagName ?? "")) return;
	if (e.key === "w" || e.key === "W") {
		auto ? stopAutopilot() : startAutopilot();
		return;
	}
	if (auto && !["f", "F", "Shift", "Meta", "Control", "Alt"].includes(e.key)) stopAutopilot();
	if ((e.key === "f" || e.key === "F") && auto) toggleFullscreen();
	if (e.key === "Escape") {
		select(null);
		follow = null;
		closeDrawer();
	}
	if (e.key === "+" || e.key === "=") zoomSmooth(W / 2, H / 2, 1.5);
	if (e.key === "-") zoomSmooth(W / 2, H / 2, 1 / 1.5);
	if (e.key === "0") goHome();
	if ((e.key === "t" || e.key === "T") && !e.metaKey && !e.ctrlKey && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName ?? "")) cycleTilt();
	if (e.key === "[") tiltTo((pitchGoal ?? pitch) - 6);
	if (e.key === "]") tiltTo((pitchGoal ?? pitch) + 6);
});

function pick(x, y) {
	let best = null;
	let bd = 22;
	for (const d of drawn) {
		const dd = Math.hypot(d.x - x, d.y - y);
		if (dd < bd) {
			bd = dd;
			best = d.hex;
		}
	}
	return best;
}

/* --------------------------------------------------------------------------------------------
 * Boot
 * ------------------------------------------------------------------------------------------ */

function tickClock() {
	$("#clock").textContent = `${istParts().hm} IST`;
	const nm = nextMetro();
	$("#metro").textContent = nm ? `Next train from Jai Hind ~${nm} (estimated from the timetable).` : "Trains run from about 07:40 to 21:18.";
}

/**
 * Frame the airside: terminal to the far runway across the screen's height, and along the runways
 * as much as fits. Desktop sees most of both runways with the terminal; a portrait phone sees the
 * terminal end, with both runways crossing the screen.
 */
function fitAirport() {
	island ?? makeIsland();
	const phone = W < 760;
	const portrait = H > W;
	let pts;
	if (phone && portrait) {
		// The terminal end, both runways crossing the screen.
		const tb = A.terminals.flatMap((t) => t.poly);
		const rw = A.runways.flatMap((r) => r.line);
		const x0 = Math.min(...tb.map((p) => p[0])) - 40;
		const x1 = Math.max(...rw.map((p) => p[0])) + 40;
		const yT = (Math.min(...tb.map((p) => p[1])) + Math.max(...tb.map((p) => p[1]))) / 2;
		pts = [[x0, yT - 750], [x1, yT - 750], [x1, yT + 750], [x0, yT + 750]];
	} else {
		// The island, trimmed a little so the shore sits just at the screen edge.
		pts = [];
		for (let t = 0; t < Math.PI * 2; t += Math.PI / 24) {
			const u = Math.cos(t) * island.a * 0.97;
			const v = Math.sin(t) * island.b * 0.97;
			pts.push([island.cx + u * island.ux - v * island.uy, island.cy + u * island.uy + v * island.ux]);
		}
	}
	const top = 50;
	const bottom = 36;
	const pad = phone ? 6 : 10;
	cam.x = 0;
	cam.y = 0;
	cam.z = 1;
	const ext = () => {
		let a0 = Infinity, b0 = Infinity, a1 = -Infinity, b1 = -Infinity;
		for (const [x, y] of pts) {
			const [sx, sy] = toScreen(x, y);
			a0 = Math.min(a0, sx); a1 = Math.max(a1, sx); b0 = Math.min(b0, sy); b1 = Math.max(b1, sy);
		}
		return [a0, b0, a1, b1];
	};
	let [sx0, sy0, sx1, sy1] = ext();
	cam.z = Math.min(Z_MAX, Math.max(0.05, Math.min((W - 2 * pad) / (sx1 - sx0), (H - top - bottom - 2 * pad) / (sy1 - sy0))));
	[sx0, sy0, sx1, sy1] = ext();
	const dx = W / 2 - (sx0 + sx1) / 2;
	const dy = top + (H - top - bottom) / 2 - (sy0 + sy1) / 2;
	const [wx, wy] = toWorld(W / 2 - dx, H / 2 - dy);
	cam.x = wx;
	cam.y = wy;
	// Zoom out only a little past this framing: the airport always fills the view.
	FIT_Z = cam.z;
	Z_MIN = cam.z * 0.92;
	baseDirty = true;
}

/* --------------------------------------------------------------------------------------------
 * The island: an oval of airport, long along the runways, with blocky clouds beyond its edge
 * ------------------------------------------------------------------------------------------ */

let island = null; // { cx, cy, ux, uy, a, b }
function makeIsland() {
	const tb = A.terminals.flatMap((t) => t.poly);
	const rw = A.runways.flatMap((r) => r.line);
	const xs = [...tb, ...rw].map((p) => p[0]);
	const ys = rw.map((p) => p[1]);
	const [ra, rb] = A.runways[0].line;
	const L = Math.hypot(rb[0] - ra[0], rb[1] - ra[1]);
	island = {
		cx: (Math.min(...xs) + Math.max(...xs)) / 2,
		cy: (Math.min(...ys) + Math.max(...ys)) / 2,
		ux: (rb[0] - ra[0]) / L,
		uy: (rb[1] - ra[1]) / L,
		a: (Math.max(...ys) - Math.min(...ys)) / 2 + 260, // along the runways
		b: (Math.max(...xs) - Math.min(...xs)) / 2 + 300, // across
	};
}
/** Elliptical distance from the island centre: 1 at the shore. */
function islandD(x, y) {
	const dx = x - island.cx;
	const dy = y - island.cy;
	const u = dx * island.ux + dy * island.uy;
	const v = -dx * island.uy + dy * island.ux;
	return Math.hypot(u / island.a, v / island.b);
}
function vnoise(x, y) {
	const ix = Math.floor(x);
	const iy = Math.floor(y);
	const fx = x - ix;
	const fy = y - iy;
	const h = (i, j) => rnd(i * 157.1 + j * 311.7);
	const sx = fx * fx * (3 - 2 * fx);
	const sy = fy * fy * (3 - 2 * fy);
	const a = h(ix, iy) + (h(ix + 1, iy) - h(ix, iy)) * sx;
	const b = h(ix, iy + 1) + (h(ix + 1, iy + 1) - h(ix, iy + 1)) * sx;
	return a + (b - a) * sy;
}

const fog = $("#fog");
const fctx = fog.getContext("2d");
const FOG_PX = REAL ? 6 : 8; // CSS px per cloud cell
let fogImg = null;
let fogKey = "";
const FOG_COLORS = {
	day: [[248, 251, 253], [221, 233, 242], [196, 214, 230]],
	morning: [[255, 246, 240], [245, 222, 214], [226, 196, 196]],
	dawn: [[255, 236, 228], [240, 206, 204], [214, 176, 190]],
	golden: [[255, 240, 222], [246, 214, 180], [224, 184, 160]],
	dusk: [[244, 206, 196], [214, 170, 176], [170, 140, 170]],
	night: [[70, 84, 120], [52, 64, 98], [38, 48, 80]],
};
function drawFog(nowMs) {
	if (!island) return;
	const w = Math.ceil(W / FOG_PX);
	const h = Math.ceil(H / FOG_PX);
	const drift = nowMs / 1000 * 6; // clouds drift ~6 m/s
	const key = `${cam.x.toFixed(1)},${cam.y.toFixed(1)},${cam.z.toFixed(4)},${Math.floor(drift / 4)},${currentSky.phase},${W},${H}`;
	if (key === fogKey) return;
	fogKey = key;
	if (fog.width !== w || fog.height !== h) {
		fog.width = w;
		fog.height = h;
		fogImg = null;
	}
	fogImg ??= fctx.createImageData(w, h);
	const d = fogImg.data;
	const [ox, oy] = toWorld(FOG_PX / 2, FOG_PX / 2);
	const [ax, ay] = toWorld(FOG_PX * 1.5, FOG_PX / 2);
	const [bx, by] = toWorld(FOG_PX / 2, FOG_PX * 1.5);
	const ix = ax - ox, iy = ay - oy, jx = bx - ox, jy = by - oy;
	const [c0, c1, c2] = FOG_COLORS[currentSky.phase] ?? FOG_COLORS.day;
	let k = 0;
	for (let j = 0; j < h; j++) {
		for (let i = 0; i < w; i++, k += 4) {
			const x = ox + i * ix + j * jx;
			const y = oy + i * iy + j * jy;
			const dist = islandD(x, y);
			if (dist < (REAL ? 0.95 : 0.8)) {
				d[k + 3] = 0;
				continue;
			}
			const n = vnoise((x + drift) / 260, y / 260) * 0.65 + vnoise((x + drift) / 90, y / 90) * 0.35;
			if (REAL) {
				// Soft cumulus: the city shows through a ring around the airfield, then cloud.
				const e = dist + (n - 0.5) * 0.45;
				let a = Math.min(1, Math.max(0, (e - 1.12) / 0.34));
				a = a * a * (3 - 2 * a) * 0.97;
				const t = Math.min(1, Math.max(0, (n - 0.3) / 0.45));
				for (let ch = 0; ch < 3; ch++) d[k + ch] = c2[ch] + (c0[ch] - c2[ch]) * t;
				d[k + 3] = a * 255;
				continue;
			}
			const e = dist + (n - 0.5) * 0.32;
			// Hard, stepped shoreline: retro, not a soft blur.
			let a = Math.min(1, Math.max(0, (e - 0.97) / 0.1));
			a = Math.ceil(a * 4) / 4;
			// Puffs: lit tops, shaded hollows, darker right at the shore edge.
			const c = n > 0.58 ? c0 : n > 0.42 ? c1 : c2;
			const edge = a < 1 ? c2 : c;
			d[k] = edge[0];
			d[k + 1] = edge[1];
			d[k + 2] = edge[2];
			d[k + 3] = a * 255;
		}
	}
	fctx.putImageData(fogImg, 0, 0);
}

/**
 * Keep the airport in view. Zoomed out, the centre stays near the middle; the further in you zoom,
 * the further toward the edge of the airfield you may go. Past the limit the map eases back like
 * a rubber band rather than stopping dead, and while dragging it resists instead of following.
 */
function clampCam() {
	// Following a plane goes wherever it goes; letting go springs back toward the airport.
	if (!island || follow) return;
	const dx = cam.x - island.cx;
	const dy = cam.y - island.cy;
	const u = dx * island.ux + dy * island.uy;
	const v = -dx * island.uy + dy * island.ux;
	const r = Math.hypot(u / island.a, v / island.b);
	const zoomIn = FIT_Z ? Math.max(0, 1 - FIT_Z / cam.z) : 1;
	const limit = 0.12 + 0.78 * zoomIn;
	if (r <= limit) return;
	const interacting = performance.now() - lastInput < 140;
	// Dragging: allow a little stretch, then hold. Let go: spring back to the limit.
	const goal = interacting ? Math.min(r, limit + 0.12) : limit;
	const k = interacting ? 1 : 0.18;
	const f = 1 - (1 - goal / r) * k;
	cam.x = island.cx + (u * f) * island.ux - (v * f) * island.uy;
	cam.y = island.cy + (u * f) * island.uy + (v * f) * island.ux;
}

/* --------------------------------------------------------------------------------------------
 * Arrival: the loader's altimeter unwinds while we load, then the camera sinks to the airfield
 * ------------------------------------------------------------------------------------------ */

let descent = null; // { t0, z0, z1, alt0, dur }
let hudAlt = 12000;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const hudTimer = setInterval(() => {
	hudAlt = Math.max(4500, hudAlt - 170);
	$("#hud-alt").textContent = hudAlt.toLocaleString("en-IN");
	$("#welcome").style.setProperty("--xp", `${Math.round(((12000 - hudAlt) / 7500) * 70)}%`);
}, 60);
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

function startDescent() {
	clearInterval(hudTimer);
	const z1 = cam.z;
	const z0 = reduceMotion ? z1 : z1 * 0.5;
	cam.z = z0;
	drawBase(); // drawn wide so it still covers the screen as it is scaled up
	descent = { t0: performance.now(), z0, z1, alt0: hudAlt, dur: reduceMotion ? 1 : 2600 };
	$("#hud-msg").textContent = "Cleared to land · CCU";
	$("#welcome").classList.add("clear");
}

function stepDescent(now) {
	const t = Math.min(1, (now - descent.t0) / descent.dur);
	const e = easeInOut(t);
	cam.z = descent.z0 + (descent.z1 - descent.z0) * e;
	const alt = Math.round((descent.alt0 * (1 - e)) / 10) * 10;
	$("#hud-alt").textContent = alt.toLocaleString("en-IN");
	$("#welcome").style.setProperty("--xp", `${Math.round(70 + 30 * e)}%`);
	if (t >= 1) {
		cam.z = descent.z1;
		descent = null;
		baseDirty = true;
		setTimeout(() => $("#welcome").classList.add("gone"), 900);
	}
}

/** The Sentinel-2 ground texture and where it sits in map metres. */
async function loadGround() {
	const meta = await (await fetch("/data/ground.json")).json();
	const img = new Image();
	img.decoding = "async";
	img.src = "/data/ground.webp";
	await img.decode();
	// Decode once into a bitmap the GPU keeps, so each redraw does not upload 7 megapixels again.
	const bmp = await createImageBitmap(img).catch(() => img);
	return { img: bmp, ...meta };
}

async function boot() {
	if (matchMedia("(pointer: coarse)").matches) $("#hint").textContent = "Drag to pan · pinch to zoom · tap a plane";
	resize();
	window.addEventListener("resize", resize);
	tickClock();
	setInterval(tickClock, 15_000);
	$("#phase").textContent = PHASE_LABEL[currentSky.phase];
	document.body.dataset.sky = currentSky.phase;
	const groundP = REAL ? loadGround().catch(() => null) : null;
	const res = await fetch("/data/airport.json");
	A = await res.json();
	ground = await groundP;
	prepare(A);
	fitAirport();
	requestAnimationFrame(frame);
	poll();
	loadWeather();
	// Let the clouds roll for a moment even on a fast connection.
	const waited = performance.now();
	setTimeout(startDescent, Math.max(0, 1400 - waited));
}

boot();
