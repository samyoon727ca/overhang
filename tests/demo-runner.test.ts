import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'playwright';
import { captureTarget, launchIsolatedBrowser, newIsolatedContext, startLocalStaticServer } from '../src/capture.js';
import { DEFAULT_VIEWPORT, loadArchive, saveArchive, sha256, type Archive } from '../src/env.js';
import { runFreshTrial } from '../src/runner.js';

const T = '.cards { grid-template-columns: minmax(0, 1fr); }\n';
const C = '.card { min-width: 0; }\n';
const B = '.banner { max-width: 100%; }\n';

describe('demo fixture and linked-patch runner (real Chromium)', () => {
  let browser: Browser;
  let archive: Archive;

  beforeAll(async () => {
    browser = await launchIsolatedBrowser();
    archive = await captureTarget('fixtures/demo-settings/index.html', { browser });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
  });

  it('produces deterministic archiveSha256 across independent local captures', async () => {
    const second = await captureTarget('fixtures/demo-settings/index.html', { browser });
    expect(second.archiveSha256).toBe(archive.archiveSha256);
    expect(second.entries).toEqual(archive.entries);
    expect(second.blocked).toEqual([]);
  });

  it('verifies the four fresh demo widths (612 -> 448 -> 612 -> 390) and conventional final <link> digest', async () => {
    const sequence = [
      { id: 'original', css: '', width: 612 },
      { id: 'T', css: T, width: 448 },
      { id: 'B', css: B, width: 612 },
      { id: 'T+B', css: T + B, width: 390 },
    ] as const;

    const widths: number[] = [];
    for (const s of sequence) {
      const res = await runFreshTrial(archive, { patchCss: s.css, browser });
      expect(res.status, `${s.id}: ${res.reason}`).toBe('ok');
      expect(res.clientWidth).toBe(390);
      expect(res.scrollWidth).toBe(s.width);
      expect(res.patchIsFinalSheet).toBe(true);
      expect(res.loadedPatchHref).toMatch(/\/__overhang_patch\.css$/);
      expect(res.loadedPatchSha256).toBe(sha256(s.css));
      expect(res.patchSha256).toBe(sha256(s.css));
      expect(res.archiveSha256).toBe(archive.archiveSha256);
      expect(res.unexpectedRequests).toEqual([]);
      expect(res.env.viewport).toEqual(DEFAULT_VIEWPORT);
      expect(res.env.javaScriptEnabled).toBe(false);
      expect(res.env.serviceWorkers).toBe('block');
      expect(res.env.reducedMotion).toBe('reduce');
      expect(res.env.animationsDisabled).toBe(true);
      expect(res.env.chromiumVersion.length).toBeGreaterThan(0);
      expect(res.env.chromiumRevision.length).toBeGreaterThan(0);
      widths.push(res.scrollWidth);
    }
    expect(widths).toEqual([612, 448, 612, 390]);
  }, 30_000);

  it('links the patch during initial HTML navigation before load for all four demo states', async () => {
    const sequence = [
      { id: 'original', css: '', width: 612 },
      { id: 'T', css: T, width: 448 },
      { id: 'B', css: B, width: 612 },
      { id: 'T+B', css: T + B, width: 390 },
    ] as const;

    const origNewContext = browser.newContext.bind(browser);
    for (const s of sequence) {
      let sawLoad = false;
      let patchArrivedBeforeLoad = false;
      let servedHtml = '';
      let loadSnapshot: { scrollWidth: number; lastHref: string | null; patchStart: number; patchEnd: number; loadStart: number; loadEnd: number } | undefined;

      const spy = vi.spyOn(browser, 'newContext').mockImplementationOnce(async (...args) => {
        const ctx = await origNewContext(...args);
        ctx.on('page', (page) => {
          page.on('response', (res) => {
            if (res.url() === archive.entryOrigin + archive.entryPath) {
              void res.text().then((txt) => { servedHtml = txt; }).catch(() => {});
            } else if (res.url().endsWith('/__overhang_patch.css') && res.request().resourceType() === 'stylesheet') {
              patchArrivedBeforeLoad = !sawLoad;
            }
          });
          page.on('load', () => {
            sawLoad = true;
            void page.evaluate(() => {
              const last = Array.from(document.styleSheets).at(-1);
              const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
              const pe = performance.getEntriesByType('resource').find((r) => r.name.endsWith('/__overhang_patch.css')) as PerformanceResourceTiming | undefined;
              return {
                scrollWidth: document.documentElement.scrollWidth,
                lastHref: last?.ownerNode instanceof HTMLLinkElement ? last.href : null,
                patchStart: pe?.startTime ?? Infinity,
                patchEnd: pe?.responseEnd ?? Infinity,
                loadStart: nav.loadEventStart,
                loadEnd: nav.loadEventEnd,
              };
            }).then((snap) => { loadSnapshot = snap; }).catch(() => {});
          });
        });
        return ctx;
      });

      try {
        const res = await runFreshTrial(archive, { patchCss: s.css, browser });
        expect(res.status, `${s.id}: ${res.reason}`).toBe('ok');
        expect(res.scrollWidth, s.id).toBe(s.width);
        expect(sawLoad, s.id).toBe(true);
        expect(patchArrivedBeforeLoad, `${s.id} patch must arrive before load`).toBe(true);
        expect(servedHtml, `${s.id} served HTML must include env and patch links`).toContain('/__overhang_env.css');
        expect(servedHtml, `${s.id} served HTML must include patch link`).toContain('/__overhang_patch.css');
        expect(loadSnapshot?.lastHref, s.id).toMatch(/\/__overhang_patch\.css$/);
        expect(loadSnapshot?.scrollWidth, s.id).toBe(s.width);
        expect(loadSnapshot!.patchStart, s.id).toBeLessThan(loadSnapshot!.loadStart);
        expect(loadSnapshot!.patchEnd, s.id).toBeLessThanOrEqual(loadSnapshot!.loadEnd);
      } finally {
        spy.mockRestore();
      }
    }
  }, 30_000);

  it('reproduces all eight charter states (including C, T+C, C+B, T+C+B)', async () => {
    const allEight: Array<[string, string, number]> = [
      ['None', '', 612],
      ['T', T, 448],
      ['C', C, 448],
      ['B', B, 612],
      ['T+C', T + C, 448],
      ['T+B', T + B, 390],
      ['C+B', C + B, 390],
      ['T+C+B', T + C + B, 390],
    ];
    for (const [label, css, expected] of allEight) {
      const res = await runFreshTrial(archive, { patchCss: css, browser });
      expect(res.status, label).toBe('ok');
      expect(res.scrollWidth, label).toBe(expected);
    }
  }, 30_000);

  it('loads exported patch independently via plain final <link rel="stylesheet"> and preserves last code char + Save hit target', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-indep-'));
    try {
      const patchCss = T + B;
      const html = fs.readFileSync('fixtures/demo-settings/index.html', 'utf8')
        .replace('</head>', '<link rel="stylesheet" href="patch-tb.css"></head>');
      fs.writeFileSync(path.join(tmp, 'index.html'), html);
      fs.copyFileSync('fixtures/demo-settings/styles.css', path.join(tmp, 'styles.css'));
      fs.writeFileSync(path.join(tmp, 'patch-tb.css'), patchCss);

      const srv = await startLocalStaticServer(tmp);
      const ctx = await newIsolatedContext(browser, DEFAULT_VIEWPORT);
      try {
        const page = await ctx.newPage();
        let patchDigest = '';
        page.on('response', (res) => {
          if (new URL(res.url()).pathname === '/patch-tb.css') {
            void res.body().then((b) => { patchDigest = sha256(b); });
          }
        });
        await page.goto(`${srv.url}/index.html`, { waitUntil: 'load' });
        const check = await page.evaluate(async () => {
          await document.fonts.ready;
          const de = document.documentElement;
          const sheets = document.styleSheets;
          const lastHref = (sheets[sheets.length - 1]?.ownerNode as HTMLLinkElement | undefined)?.getAttribute('href') ?? null;
          const scroller = document.querySelector('.code-scroll') as HTMLElement;
          const codeNode = document.querySelector('.code-line')!.firstChild!;
          const range = document.createRange();
          range.setStart(codeNode, codeNode.textContent!.length - 1);
          range.setEnd(codeNode, codeNode.textContent!.length);
          const beforeScroll = range.getBoundingClientRect().right;
          scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth;
          const afterScroll = range.getBoundingClientRect().right;
          const btn = document.querySelector('.save-button') as HTMLElement;
          const br = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
          return {
            scrollWidth: de.scrollWidth,
            clientWidth: de.clientWidth,
            lastHref,
            beforeScroll: Math.round(beforeScroll),
            afterScroll: Math.round(afterScroll),
            saveVisible: br.width > 0 && br.height > 0 && br.right <= de.clientWidth,
            saveHittable: hit === btn || btn.contains(hit),
          };
        });
        expect(check.scrollWidth).toBe(390);
        expect(check.clientWidth).toBe(390);
        expect(check.lastHref).toBe('patch-tb.css');
        expect(check.beforeScroll).toBe(612);
        expect(check.afterScroll).toBeLessThanOrEqual(390);
        expect(check.saveVisible).toBe(true);
        expect(check.saveHittable).toBe(true);
        expect(patchDigest).toBe(sha256(patchCss));
      } finally {
        await ctx.close();
        await srv.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('persists and verifies archive digests and replays offline after source server stops', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-arch-'));
    try {
      const srv = await startLocalStaticServer('fixtures/demo-settings');
      const captured = await captureTarget(`${srv.url}/index.html`, { browser });
      await srv.close();

      saveArchive(tmp, captured);
      const loaded = loadArchive(tmp);
      expect(loaded.archiveSha256).toBe(captured.archiveSha256);

      const replayed = await runFreshTrial(loaded, { patchCss: T + B, browser });
      expect(replayed.status).toBe('ok');
      expect(replayed.scrollWidth).toBe(390);

      // Corrupt a blob and verify loadArchive rejects it
      const firstSha = Object.values(loaded.entries)[0]!.sha256;
      fs.writeFileSync(path.join(tmp, `${firstSha}.bin`), 'tampered');
      expect(() => loadArchive(tmp)).toThrow(/Digest mismatch/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
