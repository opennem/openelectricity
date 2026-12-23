const OVERPASS_ENDPOINTS = [
	'https://overpass-api.de/api/interpreter',
	'https://overpass.private.coffee/api/interpreter'
];
const CACHE_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days
const STORAGE_PREFIX = 'osm-polygon:';
const MAX_RETRIES = 2;
const RETRY_DELAY = 1500; // ms

/**
 * The footprint built from an OSM way (Polygon) or relation (Polygon or
 * MultiPolygon).
 * @typedef {GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.MultiPolygon>} OsmPolygonFeature
 */

/** @type {Map<string, Promise<OsmPolygonFeature | null>>} */
const inflight = new Map();

/**
 * Read a cache entry from localStorage.
 * @param {string} key
 * @returns {{ feature: OsmPolygonFeature | null, timestamp: number } | null}
 */
function getCache(key) {
	if (typeof localStorage === 'undefined') return null;
	try {
		const raw = localStorage.getItem(STORAGE_PREFIX + key);
		if (!raw) return null;
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

/**
 * Write a cache entry to localStorage.
 * @param {string} key
 * @param {{ feature: OsmPolygonFeature | null, timestamp: number }} entry
 */
function setCache(key, entry) {
	if (typeof localStorage === 'undefined') return;
	try {
		localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(entry));
	} catch {
		// Storage full or unavailable — silently ignore
	}
}

/**
 * Check whether a result for the given OSM ID is in the localStorage cache.
 * @param {string | number} osmId
 * @returns {boolean}
 */
export function isOsmCached(osmId) {
	const entry = getCache(String(osmId));
	return !!entry && Date.now() - entry.timestamp < CACHE_TTL;
}

/**
 * Compute a bounding box `[[minLng, minLat], [maxLng, maxLat]]` from a flat
 * list of `[lng, lat]` positions — the shared core behind fitting a map
 * viewport to any geometry (polygon footprints, corridor LineStrings).
 * @param {number[][]} coords
 * @returns {[[number, number], [number, number]]}
 */
export function coordsBounds(coords) {
	let minLng = Infinity;
	let maxLng = -Infinity;
	let minLat = Infinity;
	let maxLat = -Infinity;
	for (const [lng, lat] of coords) {
		if (lng < minLng) minLng = lng;
		if (lng > maxLng) maxLng = lng;
		if (lat < minLat) minLat = lat;
		if (lat > maxLat) maxLat = lat;
	}

	return [
		[minLng, minLat],
		[maxLng, maxLat]
	];
}

/**
 * Compute a bounding box `[[minLng, minLat], [maxLng, maxLat]]` from a GeoJSON
 * Polygon/MultiPolygon feature — used to fit a map viewport to the shape.
 * @param {GeoJSON.Feature} feature
 * @returns {[[number, number], [number, number]]}
 */
export function featureBounds(feature) {
	const geom = feature.geometry;
	const coords =
		geom.type === 'MultiPolygon'
			? /** @type {number[][]} */ (/** @type {any} */ (geom).coordinates.flat(2))
			: /** @type {number[][]} */ (/** @type {any} */ (geom).coordinates.flat(1));

	return coordsBounds(coords);
}

/**
 * Fetch polygon geometry for an OSM way/relation ID from the Overpass API.
 * Results are cached in localStorage for 30 days. Never rejects: a footprint
 * that can't be fetched resolves to `null`, and only a real answer is cached.
 *
 * @param {string | number} osmId
 * @returns {Promise<OsmPolygonFeature | null>}
 */
export function fetchOsmPolygon(osmId) {
	const key = String(osmId);
	const cached = getCache(key);
	if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
		return Promise.resolve(cached.feature);
	}

	// Deduplicate concurrent requests for the same ID
	const existing = inflight.get(key);
	if (existing) return existing;

	const promise = _fetchOsmPolygon(key, osmId).catch(() => null);
	inflight.set(key, promise);
	promise.finally(() => inflight.delete(key));
	return promise;
}

/**
 * @param {string} key
 * @param {string | number} osmId
 * @returns {Promise<OsmPolygonFeature | null>}
 */
async function _fetchOsmPolygon(key, osmId) {
	const query = `[out:json];(way(${osmId});relation(${osmId}););out geom;`;
	const body = `data=${encodeURIComponent(query)}`;

	let elements = null;
	let gotResponse = false;

	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		// Rotate through endpoints on retries
		const endpoint = OVERPASS_ENDPOINTS[attempt % OVERPASS_ENDPOINTS.length];

		if (attempt > 0) {
			await new Promise((r) => setTimeout(r, RETRY_DELAY * attempt));
		}

		let res;
		try {
			res = await fetch(endpoint, {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body
			});
		} catch {
			continue;
		}

		// A footprint that doesn't exist comes back as 200 with no elements, so
		// any other answer means this instance can't serve us right now: busy
		// (429/5xx), refusing this client (a ban, 406), or broken (200 with an
		// HTML error page, or JSON with only an `error`). Try the next one, and
		// never cache it as "no footprint".
		if (!res.ok) continue;
		const found = await readElements(res);
		if (!found) continue;

		elements = found;
		gotResponse = true;
		break;
	}

	// All retries exhausted (network/rate-limit) — don't cache transient failures
	if (!gotResponse) return null;

	if (!elements?.length) {
		setCache(key, { feature: null, timestamp: Date.now() });
		return null;
	}

	const element = elements[0];
	let feature = null;

	if (element.type === 'way') {
		feature = wayToFeature(element);
	} else if (element.type === 'relation') {
		feature = relationToFeature(element);
	}

	setCache(key, { feature, timestamp: Date.now() });
	return feature;
}

/**
 * The `elements` of an Overpass JSON answer, or `null` when the body isn't one.
 * @param {Response} res
 * @returns {Promise<any[] | null>}
 */
async function readElements(res) {
	try {
		const data = await res.json();
		return Array.isArray(data?.elements) ? data.elements : null;
	} catch {
		return null;
	}
}

/**
 * @param {any} way
 * @returns {OsmPolygonFeature | null}
 */
function wayToFeature(way) {
	const geom = way.geometry;
	if (!geom?.length) return null;

	const ring = geom.map((/** @type {{ lon: number, lat: number }} */ n) => [n.lon, n.lat]);
	closeRing(ring);

	return {
		type: 'Feature',
		properties: { osm_type: 'way', osm_id: way.id },
		geometry: { type: 'Polygon', coordinates: [ring] }
	};
}

/**
 * @param {any} relation
 * @returns {OsmPolygonFeature | null}
 */
function relationToFeature(relation) {
	const members = relation.members;
	if (!members?.length) return null;

	/** @type {number[][][]} */
	const outerSegments = [];
	/** @type {number[][][]} */
	const innerSegments = [];

	for (const member of members) {
		if (member.type !== 'way' || !member.geometry?.length) continue;

		const coords = member.geometry.map((/** @type {{ lon: number, lat: number }} */ n) => [
			n.lon,
			n.lat
		]);

		if (member.role === 'inner') {
			innerSegments.push(coords);
		} else {
			outerSegments.push(coords);
		}
	}

	const outers = assembleRings(outerSegments);
	if (!outers.length) return null;

	const inners = assembleRings(innerSegments);

	if (outers.length === 1) {
		return {
			type: 'Feature',
			properties: { osm_type: 'relation', osm_id: relation.id },
			geometry: { type: 'Polygon', coordinates: [outers[0], ...inners] }
		};
	}

	const polygons = outers.map((outer, i) => (i === 0 ? [outer, ...inners] : [outer]));
	return {
		type: 'Feature',
		properties: { osm_type: 'relation', osm_id: relation.id },
		geometry: { type: 'MultiPolygon', coordinates: polygons }
	};
}

/**
 * Assemble way segments into closed rings by joining endpoints.
 * OSM relations often split boundaries across multiple ways that share
 * nodes at their endpoints. This joins them end-to-end and closes each ring.
 *
 * @param {number[][][]} segments - Array of coordinate arrays
 * @returns {number[][][]} - Array of closed rings
 */
function assembleRings(segments) {
	if (!segments.length) return [];

	/** @type {number[][][]} */
	const rings = [];
	const remaining = segments.map((s) => [...s]);

	while (remaining.length) {
		const current = remaining.shift();
		if (!current) break;

		let merged = true;
		while (merged) {
			merged = false;
			// Check if ring is already closed
			const first = current[0];
			const last = current[current.length - 1];
			if (first[0] === last[0] && first[1] === last[1]) break;

			for (let i = 0; i < remaining.length; i++) {
				const seg = remaining[i];
				const segFirst = seg[0];
				const segLast = seg[seg.length - 1];

				if (last[0] === segFirst[0] && last[1] === segFirst[1]) {
					// current end → seg start: append seg (skip shared node)
					current.push(...seg.slice(1));
					remaining.splice(i, 1);
					merged = true;
					break;
				}
				if (last[0] === segLast[0] && last[1] === segLast[1]) {
					// current end → seg end: append reversed seg (skip shared node)
					current.push(...seg.slice(0, -1).reverse());
					remaining.splice(i, 1);
					merged = true;
					break;
				}
				if (first[0] === segLast[0] && first[1] === segLast[1]) {
					// seg end → current start: prepend seg (skip shared node)
					current.unshift(...seg.slice(0, -1));
					remaining.splice(i, 1);
					merged = true;
					break;
				}
				if (first[0] === segFirst[0] && first[1] === segFirst[1]) {
					// seg start → current start: prepend reversed seg (skip shared node)
					current.unshift(...seg.slice(1).reverse());
					remaining.splice(i, 1);
					merged = true;
					break;
				}
			}
		}

		closeRing(current);
		rings.push(current);
	}

	return rings;
}

/** @param {number[][]} ring */
function closeRing(ring) {
	if (ring.length < 2) return;
	const first = ring[0];
	const last = ring[ring.length - 1];
	if (first[0] !== last[0] || first[1] !== last[1]) {
		ring.push([...first]);
	}
}
