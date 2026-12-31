import fs from 'node:fs';
import { captureTarget, withBrowser } from '../src/capture.js';
import { saveArchive, sha256, type EnvRecord, type TrialResult } from '../src/env.js';
import { checkBaselineStability, runFreshTrial } from '../src/runner.js';
export const DEMO_DIR = '.overhang/demo';
export const DEMO_STATES = [
  { id: 'original', patchFile: 'patch-original.css', expectedWidth: 612, css: '' },
  { id: 'T', patchFile: 'patch-t.css', expectedWidth: 448, css: '.cards { grid-template-columns: minmax(0, 1fr); }\n' },
  { id: 'B', patchFile: 'patch-b.css', expectedWidth: 612, css: '.banner { max-width: 100%; }\n' },
  { id: 'T+B', patchFile: 'patch-tb.css', expectedWidth: 390, css: '.cards { grid-template-columns: minmax(0, 1fr); }\n.banner { max-width: 100%; }\n' },
] as const;
type DemoSummary = { fixture: string; archiveSha256: string; env: EnvRecord; stability: string; wallTimeMs: number; states: Array<TrialResult & { id: string }> };
export const readDemoSummary = (): DemoSummary => JSON.parse(fs.readFileSync(`${DEMO_DIR}/demo-summary.json`, 'utf8')) as DemoSummary;
export const assertDemoTrial = (id: string, expectedWidth: number, css: string, t: Pick<TrialResult, 'status' | 'scrollWidth' | 'patchIsFinalSheet' | 'loadedPatchSha256'>): void => { if (t.status !== 'ok' || t.scrollWidth !== expectedWidth || !t.patchIsFinalSheet || t.loadedPatchSha256 !== sha256(css)) throw new Error(`Demo check failed for ${id}: status=${t.status} width=${t.scrollWidth}`); };
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename)) {
  const started = Date.now(); await withBrowser(undefined, async (browser) => {
    const archive = await captureTarget('fixtures/demo-settings/index.html', { browser }); saveArchive(`${DEMO_DIR}/recording`, archive);
    const stability = await checkBaselineStability(archive, { browser }); if (stability.status !== 'stable') throw new Error(`Demo baseline unstable: ${stability.reason}`);
    const states = [];
    for (const s of DEMO_STATES) {
      fs.writeFileSync(`${DEMO_DIR}/${s.patchFile}`, s.css);
      const t = await runFreshTrial(archive, { patchCss: s.css, browser }); assertDemoTrial(s.id, s.expectedWidth, s.css, t);
      states.push({ id: s.id, patchFile: s.patchFile, expectedWidth: s.expectedWidth, ...t });
    }
    const summary: DemoSummary = { fixture: 'demo-settings', archiveSha256: archive.archiveSha256, env: stability.baseline.env, stability: stability.status, wallTimeMs: Date.now() - started, states };
    fs.writeFileSync(`${DEMO_DIR}/demo-summary.json`, JSON.stringify(summary, null, 2));
    console.log(`Overhang demo (390x844 DPR 1 Chromium ${summary.env.chromiumVersion})\nWidths: ${states.map((s) => `${s.id}=${s.scrollWidth}px`).join(' -> ')}\nArtifacts: ${DEMO_DIR}`);
  });
}
