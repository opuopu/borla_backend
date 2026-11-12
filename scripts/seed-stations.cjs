// CD-58: transfer stations supplied by the client (Google Maps pins, 2026-11-12).
//
//   node scripts/seed-stations.cjs            DRY RUN (default): reads only, prints the plan
//   node scripts/seed-stations.cjs --apply    writes (needs explicit approval: shared DB)
//
// Zone: the zone whose boundary contains the pin, else the zone named after the
// area; only the extra Achimota site falls back to the nearest zone (centroid). A station already within
// 200 m of a pin (or with the same name) is skipped, so re-running is safe.
// Geofence radius is left empty = setting disposal.geofenceRadiusMeters (100 m).
/* eslint-disable @typescript-eslint/no-require-imports -- plain Node CommonJS script */
require('dotenv').config();
const { MongoClient } = require('mongodb');

const APPLY = process.argv.includes('--apply');
// --only=Spintex limits the run to one area's station.
const ONLY = (process.argv.find(a => a.startsWith('--only=')) || '').slice('--only='.length).toLowerCase();

const STATIONS = [
  {
    area: 'Adenta',
    name: 'Zoomlion Transfer Station Pantang',
    address: 'Pantang, Adenta area, Accra (Google Maps: maps.app.goo.gl/mgopNzKhEqQVy2J97)',
    lat: 5.7087443,
    lng: -0.1955581,
  },
  {
    area: 'Spintex',
    name: 'Zoompak Transfer Station & Medical Waste Treatment Facility',
    address: 'Spintex area, Accra (Google Maps: maps.app.goo.gl/XdKh6pvj66gjeBc2A)',
    lat: 5.611664,
    lng: -0.1006862,
  },
  {
    area: 'Achimota',
    name: 'ZoomPak Transfer Station Achimota',
    address: 'Achimota area, Accra (Google Maps: maps.app.goo.gl/q1uXiBr1AiDii9CPA)',
    lat: 5.6225625,
    lng: -0.2283125,
    // Extra site outside the pilot zones: goes to the nearest zone. Run it only
    // after both pilot zones exist.
    nearestZoneFallback: true,
  },
];

const toRad = d => (d * Math.PI) / 180;
function distanceM(aLat, aLng, bLat, bLng) {
  const R = 6371000;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function rings(boundary) {
  if (!boundary || !Array.isArray(boundary.coordinates)) return [];
  if (boundary.type === 'Polygon') return [boundary.coordinates[0]];
  if (boundary.type === 'MultiPolygon') return boundary.coordinates.map(p => p[0]);
  return [];
}

function inRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function centroid(boundary) {
  const pts = rings(boundary).flat();
  if (!pts.length) return null;
  const lng = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const lat = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  return { lat, lng };
}

function pickZone(zones, s) {
  const containing = zones.find(z => rings(z.boundary).some(r => inRing(s.lng, s.lat, r)));
  if (containing) return { zone: containing, how: 'pin inside zone boundary' };
  const named = zones.find(z => String(z.name).toLowerCase().includes(s.area.toLowerCase()));
  if (named) return { zone: named, how: 'zone name matches area' };
  if (!s.nearestZoneFallback) return null;
  let best = null;
  for (const z of zones) {
    const c = centroid(z.boundary);
    if (!c) continue;
    const d = distanceM(s.lat, s.lng, c.lat, c.lng);
    if (!best || d < best.d) best = { zone: z, d };
  }
  return best ? { zone: best.zone, how: `nearest zone (${(best.d / 1000).toFixed(1)} km)` } : null;
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const client = new MongoClient(process.env.DATABASE_URL);
  await client.connect();
  try {
    const db = client.db();
    const zones = await db.collection('zones').find({ isDeleted: { $ne: true } }).toArray();
    const existing = await db.collection('stations').find({ isDeleted: { $ne: true } }).toArray();
    console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}: ${zones.length} zones, ${existing.length} active stations`);
    for (const z of zones) console.log(`  zone ${z._id} "${z.name}"`);
    for (const st of existing) console.log(`  station ${st._id} "${st.name}" zone ${st.zoneId}`);

    for (const s of STATIONS) {
      if (ONLY && s.area.toLowerCase() !== ONLY) continue;
      const dup = existing.find(st => {
        const c = st.location && Array.isArray(st.location.coordinates) ? st.location.coordinates : null;
        return st.name === s.name || (c && distanceM(s.lat, s.lng, c[1], c[0]) < 200);
      });
      if (dup) {
        console.log(`- ${s.name}: SKIP, already present as ${dup._id} "${dup.name}"`);
        continue;
      }
      const pick = pickZone(zones, s);
      if (!pick) {
        console.log(`- ${s.name}: SKIP, no matching zone yet (create the area's zone first)`);
        continue;
      }
      console.log(`- ${s.name}: zone "${pick.zone.name}" (${pick.how})`);
      if (!APPLY) continue;
      const now = new Date();
      const res = await db.collection('stations').insertOne({
        zoneId: pick.zone._id,
        name: s.name,
        address: s.address,
        location: { type: 'Point', coordinates: [s.lng, s.lat] },
        isDeleted: false,
        createdAt: now,
        updatedAt: now,
      });
      console.log(`  inserted ${res.insertedId}`);
    }
  } finally {
    await client.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
