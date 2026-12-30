import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureTarget, withBrowser } from '../src/capture.js';
import { saveArchive, sha256, type EnvRecord, type TrialResult } from '../src/env.js';
import { checkBaselineStability, runFreshTrial } from '../src/runner.js';

export const DEMO_DIR = path.resolve('.overhang/demo');
export const DEMO_STATES = [
  { id: 'original', patchFile: 'patch-original.css', expectedWidth: 612, css: '' },
  { id: 'T', patchFile: 'patch-t.css', expectedWidth: 448, css: '.cards { grid-template-columns: minmax(0, 1fr); }\n' },
  { id: 'B', patchFile: 'patch-b.css', expectedWidth: 612, css: '.banner { max-width: 100%; }\n' },
  { id: 'T+B', patchFile: 'patch-tb.css', expectedWidth: 390, css: '.cards { grid-template-columns: minmax(0, 1fr); }\n.banner { max-width: 100%; }\n' },
] as const;
export type DemoSummary = { fixture: string; archiveSha256: string; env: EnvRecord; stability: string; wallTimeMs: number; states: Array<{ id: string; patchFile: string; expectedWidth: number; scrollWidth: number; clientWidth: number; patchSha256: string; loadedPatchHref: string | null; loadedPatchSha256: string | null; patchIsFinalSheet: boolean }> };
export const readDemoSummary = (): DemoSummary => JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'demo-summary.json'), 'utf8')) as DemoSummary;
export const assertDemoTrial = (id: string, expectedWidth: number, css: string, t: Pick<TrialResult, 'status' | 'scrollWidth' | 'patchIsFinalSheet' | 'loadedPatchSha256'>): void => { if (t.status !== 'ok' || t.scrollWidth !== expectedWidth || !t.patchIsFinalSheet || t.loadedPatchSha256 !== sha256(css)) throw new Error(`Demo check failed for ${id}: status=${t.status} width=${t.scrollWidth}`); };

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const started = Date.now(); fs.mkdirSync(DEMO_DIR, { recursive: true });
  withBrowser(undefined, async (browser) => {
    const archive = await captureTarget('fixtures/demo-settings/index.html', { browser }); saveArchive(path.join(DEMO_DIR, 'recording'), archive);
    const stability = await checkBaselineStability(archive, { browser }); if (stability.status !== 'stable') throw new Error(`Demo baseline unstable: ${stability.reason}`);
    const states = [];
    for (const s of DEMO_STATES) {
      fs.writeFileSync(path.join(DEMO_DIR, s.patchFile), s.css);
      const t = await runFreshTrial(archive, { patchCss: s.css, browser }); assertDemoTrial(s.id, s.expectedWidth, s.css, t);
      states.push({ id: s.id, patchFile: s.patchFile, expectedWidth: s.expectedWidth, scrollWidth: t.scrollWidth, clientWidth: t.clientWidth, patchSha256: t.patchSha256, loadedPatchHref: t.loadedPatchHref, loadedPatchSha256: t.loadedPatchSha256, patchIsFinalSheet: t.patchIsFinalSheet });
    }
    const summary: DemoSummary = { fixture: 'demo-settings', archiveSha256: archive.archiveSha256, env: stability.baseline.env, stability: stability.status, wallTimeMs: Date.now() - started, states };
    fs.writeFileSync(path.join(DEMO_DIR, 'demo-summary.json'), JSON.stringify(summary, null, 2));
    console.log(`Overhang demo (390x844 DPR 1 Chromium ${summary.env.chromiumVersion})\nWidths: ${states.map((s) => `${s.id}=${s.scrollWidth}px`).join(' -> ')}\nArtifacts: ${DEMO_DIR}`);
  }).catch((e) => { console.error(e); process.exit(1); });
}
