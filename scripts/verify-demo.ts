import fs from 'node:fs';
import path from 'node:path';
import { withBrowser } from '../src/capture.js';
import { loadArchive } from '../src/env.js';
import { runFreshTrial } from '../src/runner.js';
import { assertDemoTrial, DEMO_DIR, DEMO_STATES, readDemoSummary } from './demo.js';

const archive = loadArchive(path.join(DEMO_DIR, 'recording')); const summary = readDemoSummary();
if (summary.archiveSha256 !== archive.archiveSha256 || summary.stability !== 'stable') throw new Error('Demo archive or stability mismatch');
withBrowser(undefined, async (browser) => {
  for (const s of DEMO_STATES) {
    const rec = summary.states.find((x) => x.id === s.id); const css = fs.readFileSync(path.join(DEMO_DIR, s.patchFile), 'utf8');
    if (!rec) throw new Error(`Missing demo state: ${s.id}`);
    assertDemoTrial(s.id, s.expectedWidth, css, { ...rec, status: 'ok' });
    assertDemoTrial(s.id, s.expectedWidth, css, await runFreshTrial(archive, { patchCss: css, browser }));
  }
  console.log('verify:demo OK (612 -> 448 -> 612 -> 390)');
}).catch((e) => { console.error(e); process.exit(1); });
