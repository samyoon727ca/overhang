import { ESLint } from 'eslint';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { captureTarget, launchIsolatedBrowser } from '../src/capture.js';
import type { Archive, ArchiveEntry } from '../src/env.js';
import { checkBaselineStability, compareSnapshots, runFreshTrial } from '../src/runner.js';

describe('baseline stability and ESLint oracle import boundary', () => {
  let browser: Browser;
  let archive: Archive;

  beforeAll(async () => {
    browser = await launchIsolatedBrowser();
    archive = await captureTarget('fixtures/demo-settings/index.html', { browser });
  }, 30_000);

  afterAll(async () => {
    await browser.close();
  });

  it('passes baseline stability (2 fresh baselines + no-op stylesheet cycle) on demo fixture', async () => {
    const res = await checkBaselineStability(archive, { browser });
    expect(res.status, res.reason).toBe('stable');
    expect(res.baseline.scrollWidth).toBe(612);
    expect(res.baseline.clientWidth).toBe(390);
    expect(res.noopCycle?.scrollWidth).toBe(612);
    expect(res.secondBaseline?.scrollWidth).toBe(612);
  }, 30_000);

  it('returns unstable when an unexpected replay request occurs', async () => {
    const htmlEntry = archive.entries[archive.entryPath]!;
    const mutatedHtml = htmlEntry.body.toString('utf8').replace('</head>', '<link rel="stylesheet" href="/unexpected-extra.css"></head>');
    const mutated: Archive = {
      ...archive,
      entries: {
        ...archive.entries,
        [archive.entryPath]: { ...htmlEntry, body: Buffer.from(mutatedHtml, 'utf8') },
      },
    };
    const trial = await runFreshTrial(mutated, { browser });
    expect(trial.status).toBe('unstable');
    expect(trial.unexpectedRequests.some((u) => u.endsWith('/unexpected-extra.css'))).toBe(true);

    const stability = await checkBaselineStability(mutated, { browser });
    expect(stability.status).toBe('unstable');
    expect(stability.reason).toMatch(/Unexpected replay request/);
  });

  it('returns unstable on real Chromium coordinate drift (> 0.1 CSS px) between fresh baselines', async () => {
    const cssEntry = archive.entries['/styles.css']!;
    const origCss = cssEntry.body.toString('utf8');
    let reads = 0;
    const entries: Record<string, ArchiveEntry> = { ...archive.entries };
    Object.defineProperty(entries, '/styles.css', {
      enumerable: true,
      get: () => {
        reads++;
        const css = reads === 1 ? origCss : `${origCss}\n.banner { margin-left: 0.5px; }\n`;
        return { ...cssEntry, body: Buffer.from(css, 'utf8') };
      },
    });
    const drifting: Archive = { ...archive, entries };
    const stability = await checkBaselineStability(drifting, { browser });
    expect(stability.status).toBe('unstable');
    expect(stability.reason).toMatch(/Coordinate drift/);
  });

  it('returns unstable on real Chromium root width drift between fresh baselines', async () => {
    const cssEntry = archive.entries['/styles.css']!;
    const origCss = cssEntry.body.toString('utf8');
    let reads = 0;
    const entries: Record<string, ArchiveEntry> = { ...archive.entries };
    Object.defineProperty(entries, '/styles.css', {
      enumerable: true,
      get: () => {
        reads++;
        const css = reads === 1 ? origCss : `${origCss}\n.code-box { width: 620px; }\n`;
        return { ...cssEntry, body: Buffer.from(css, 'utf8') };
      },
    });
    const drifting: Archive = { ...archive, entries };
    const stability = await checkBaselineStability(drifting, { browser });
    expect(stability.status).toBe('unstable');
    expect(stability.reason).toMatch(/Root width drift/);
  });

  it('enforces exact 0.1 CSS px tolerance and structural identity checks in compareSnapshots', async () => {
    const base = await runFreshTrial(archive, { browser });
    const withinTol = {
      ...base,
      boxes: base.boxes.map((b, i) => (i === 0 ? { ...b, x: b.x + 0.09 } : b)),
    };
    const overTol = {
      ...base,
      boxes: base.boxes.map((b, i) => (i === 0 ? { ...b, x: b.x + 0.11 } : b)),
    };
    const keyDrift = {
      ...base,
      boxes: base.boxes.map((b, i) => (i === 0 ? { ...b, key: 'html[0]/changed' } : b)),
    };
    expect(compareSnapshots(base, withinTol, 0.1)).toBeNull();
    expect(compareSnapshots(base, overTol, 0.1)).toMatch(/Coordinate drift/);
    expect(compareSnapshots(base, keyDrift, 0.1)).toMatch(/Structural identity drift/);
  });

  it('forbids oracle/** from importing src/** via ESLint no-restricted-imports', async () => {
    const eslint = new ESLint();
    const bad1 = await eslint.lintText("import { sha256 } from '../src/env.js';\nexport const x = sha256('a');\n", { filePath: 'oracle/check.ts' });
    const bad2 = await eslint.lintText("import type { Archive } from '../../src/env.js';\nexport type A = Archive;\n", { filePath: 'oracle/nested/check.ts' });
    const bad3 = await eslint.lintText("export { sha256 } from '../src/env.js';\n", { filePath: 'oracle/reexport.ts' });
    const ok = await eslint.lintText("import fs from 'node:fs';\nexport const exists = fs.existsSync('.');\n", { filePath: 'oracle/clean.ts' });

    expect(bad1[0]?.messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
    expect(bad2[0]?.messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
    expect(bad3[0]?.messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
    expect(ok[0]?.messages).toEqual([]);
  });
});
