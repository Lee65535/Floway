// Regenerates `upstreams/custom/runtime/src/known-capabilities.json` — the
// bundled models.dev snapshot used as the offline seed for custom-upstream
// capability metadata (context windows, reasoning efforts, modalities).
//
// Run with the repo's Node (26+, native TS type stripping):
//   node scripts/generate-known-capabilities.ts
//
// The server also refreshes this catalog at runtime when it sees a model id the
// snapshot doesn't know (see upstreams/custom/runtime/src/known-capabilities.ts),
// so refreshing the snapshot is only needed for a clean offline baseline.

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { knownCapabilitiesFromModelsDev } from '../upstreams/custom/runtime/src/models-dev-catalog.ts';

const SOURCE = process.env.MODELS_DEV_URL ?? 'https://models.dev/api.json';
const OUT = fileURLToPath(new URL('../upstreams/custom/runtime/src/known-capabilities.json', import.meta.url));

const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`models.dev fetch failed: ${response.status}`);
const catalog = knownCapabilitiesFromModelsDev(await response.json());

await writeFile(OUT, JSON.stringify(catalog));
console.log(`wrote ${OUT}: ${Object.keys(catalog).length} entries, ${(JSON.stringify(catalog).length / 1024).toFixed(0)} KiB`);
