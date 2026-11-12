// Pilot service zones (CD-58 / CD-71).
//
//   node scripts/seed-zones.cjs                    DRY RUN (default): reads only, prints the plan
//   node scripts/seed-zones.cjs --apply            writes (needs explicit approval: shared DB)
//   node scripts/seed-zones.cjs --only=Spintex     limit to one zone
//
// PROVISIONAL boundaries drawn by the owner team from public map data (no
// client boundary was supplied). The boundary decides which pickups a zone's
// riders serve, so Operations should check and redraw it in the dashboard
// (Fleet & zone management > zone > Edit > Select area). A zone with the same
// name is skipped, so re-running is safe. Coordinates are [longitude, latitude].
/* eslint-disable @typescript-eslint/no-require-imports -- plain Node CommonJS script */
require('dotenv').config();
const { MongoClient } = require('mongodb');

const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find(a => a.startsWith('--only=')) || '').slice('--only='.length).toLowerCase();

const ZONES = [
  {
    // Spintex Road corridor: Tetteh Quarshie interchange (west) to Community 18 /
    // Sakumono junction (east); north edge follows the Accra-Tema motorway,
    // south edge about 1.5-2 km below Spintex Road (includes the Zoompak station).
    name: 'Spintex',
    boundary: {
      type: 'Polygon',
      coordinates: [
        [
          [-0.172, 5.606],
          [-0.072, 5.606],
          [-0.072, 5.65],
          [-0.172, 5.62],
          [-0.172, 5.606],
        ],
      ],
    },
  },
  {
    // Adenta Municipal area around Adenta town (OSM 5.7042, -0.1691): Frafraha and
    // Ashaley Botwe (east) to Pantang (west, includes the Zoomlion Pantang
    // station); south edge above Madina. No overlap with Spintex.
    name: 'Adenta',
    boundary: {
      type: 'Polygon',
      coordinates: [
        [
          [-0.205, 5.685],
          [-0.13, 5.685],
          [-0.13, 5.74],
          [-0.205, 5.74],
          [-0.205, 5.685],
        ],
      ],
    },
  },
];

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const client = new MongoClient(process.env.DATABASE_URL);
  await client.connect();
  try {
    const db = client.db();
    const existing = await db.collection('zones').find({ isDeleted: { $ne: true } }).toArray();
    console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}: ${existing.length} active zones`);
    for (const z of ZONES) {
      if (ONLY && z.name.toLowerCase() !== ONLY) continue;
      const dup = existing.find(e => String(e.name).toLowerCase() === z.name.toLowerCase());
      if (dup) {
        console.log(`- ${z.name}: SKIP, already present as ${dup._id}`);
        continue;
      }
      console.log(`- ${z.name}: create (${z.boundary.coordinates[0].length - 1} corners)`);
      if (!APPLY) continue;
      const now = new Date();
      const res = await db.collection('zones').insertOne({
        name: z.name,
        boundary: z.boundary,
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
