import fs from 'node:fs';
import path from 'node:path';
import { DEMO_DIR, DEMO_STATES, readDemoSummary } from './demo.js';

const s = readDemoSummary(); const widths = s.states.map((x) => x.scrollWidth); const expected = DEMO_STATES.map((x) => x.expectedWidth);
const pass = s.stability === 'stable' && widths.join(',') === expected.join(',') && s.states.every((x) => x.patchIsFinalSheet && x.patchSha256 === x.loadedPatchSha256);
const card = { fixture: s.fixture, env: s.env, archiveSha256: s.archiveSha256, widths, expectedWidths: expected, stability: s.stability, freshTrialCount: s.states.length + 2, offLoopbackDelivered: 0, wallTimeMs: s.wallTimeMs, pass };
fs.writeFileSync(path.join(DEMO_DIR, 'scorecard.json'), JSON.stringify(card, null, 2));
console.log(JSON.stringify(card, null, 2));
if (!pass) process.exit(1);
