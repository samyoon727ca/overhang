import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureTarget, launchIsolatedBrowser } from '../src/capture.js';
import { loadArchive, saveArchive, sealArchive, sha256 } from '../src/env.js';
import { checkBaselineStability, runFreshTrial } from '../src/runner.js';

async function serve(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

describe('faithful archived rendering in Chromium', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await launchIsolatedBrowser(); }, 30_000);
  afterAll(async () => { await browser?.close(); });

  it('preserves Windows-1252 bytes on both sides of the injected stylesheet links', async () => {
    const html = Buffer.from('<!doctype html><title>café</title><link rel=stylesheet href="/theme.css"><body><div class="café">Wide</div>', 'latin1');
    const address = await serve((req, res) => {
      if (req.url === '/theme.css') {
        return res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }).end('body{margin:0}.café{width:612px}');
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=windows-1252' }).end(html);
    });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, javaScriptEnabled: false });
    try {
      await page.goto(address.origin);
      const original = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(original).toBe(612);
      const archive = await captureTarget(address.origin, { browser });
      expect(archive.entries[address.origin + '/']?.body).toEqual(html);
      const stable = await checkBaselineStability(archive, { browser });
      expect(stable.status, stable.reason).toBe('stable');
      expect(stable.baseline.scrollWidth).toBe(original);
      expect(stable.noopCycle?.scrollWidth).toBe(original);
      expect(stable.secondBaseline?.scrollWidth).toBe(original);
    } finally {
      await page.close();
      await address.close();
    }
  });

  it('abstains when the extra environment link masks a minimum width only after patching', async () => {
    const patchCss = 'div { max-width: 100% }';
    const address = await serve((req, res) => {
      if (req.url === '/single.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(patchCss);
      const link = req.url === '/control' ? '<link rel="stylesheet" href="/single.css">' : '';
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><body><style>
        body { margin: 0 } div { width: 612px } div:nth-child(-n+3) { min-width: 612px }
      </style>${link}<div>Wide</div>`);
    });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, javaScriptEnabled: false });
    try {
      await page.goto(address.origin + '/control');
      expect(await page.evaluate(() => document.styleSheets[1]?.href)).toBe(address.origin + '/single.css');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(612);
      const archive = await captureTarget(address.origin, { browser });
      const baseline = await checkBaselineStability(archive, { browser });
      expect(baseline.status, baseline.reason).toBe('stable');
      expect(baseline.baseline.scrollWidth).toBe(612);
      const patched = await runFreshTrial(archive, { browser, patchCss });
      expect(patched.status).toBe('unstable');
      expect(patched.reason).toMatch(/Instrumentation altered layout: Root width drift/);
    } finally {
      await page.close();
      await address.close();
    }
  });

  it('preserves the HTTP origin, CSP and stylesheet redirect hops during offline replay', async () => {
    const files = fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-replay-'));
    const address = await serve((req, res) => {
      switch (req.url) {
        case '/':
          res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "style-src 'self'" });
          // An omitted head must preserve the standards-mode box model.
          return res.end(`<!doctype html><link rel=stylesheet href="http://${req.headers.host}/theme.css"><body><div id=box>test</div>`);
        case '/theme.css': return res.writeHead(302, { location: '/assets/next.css' }).end();
        case '/assets/next.css': return res.writeHead(307, { location: 'theme.css' }).end();
        case '/assets/theme.css': return res.writeHead(200, { 'content-type': 'text/css' }).end('@import "sizing.css";');
        case '/assets/sizing.css':
          return res.writeHead(200, { 'content-type': 'text/css' }).end('body{margin:0} #box{width:578px; padding:0 10px; border:1px solid}');
        default: return res.writeHead(404).end();
      }
    });
    try {
      const archive = await captureTarget(address.origin, { browser });
      await address.close();
      expect(archive.entryOrigin).toBe(address.origin);
      expect(archive.entries[address.origin + '/theme.css']?.headers?.location).toBe('/assets/next.css');
      expect(archive.entries[address.origin + '/assets/next.css']?.headers?.location).toBe('theme.css');
      expect(archive.entries[address.origin + '/assets/sizing.css']).toBeDefined();
      saveArchive(files, archive);
      const trial = await runFreshTrial(loadArchive(files), { browser });
      expect(trial.status, trial.reason).toBe('ok');
      expect(trial.scrollWidth).toBe(600); // standards mode adds padding and border to the declared width
      expect(trial.loadedPatchHref).toBe(address.origin + '/__overhang_patch.css');

      const filename = path.join(files, 'manifest.json');
      const recorded = fs.readFileSync(filename, 'utf8');
      for (const corrupt of [
        (data: typeof archive) => { delete data.entries[address.origin + '/']?.headers?.['content-security-policy']; },
        (data: typeof archive) => { data.entryOrigin = 'http://127.0.0.1'; },
        (data: typeof archive) => { data.blocked.push({ url: address.origin + '/surprise.css', resourceType: 'stylesheet', reason: 'blocked' }); },
        (data: typeof archive) => { data.entries[address.origin + '/theme.css']!.headers!.location = '/sizing.css'; },
      ]) {
        const data = JSON.parse(recorded) as typeof archive;
        corrupt(data);
        fs.writeFileSync(filename, JSON.stringify(data));
        expect(() => loadArchive(files)).toThrow(/Archive digest mismatch/);
      }
    } finally {
      await address.close();
      fs.rmSync(files, { recursive: true, force: true });
    }
  });

  it.each([
    ['/__overhang_patch.css', 'data:text/plain;base64,'],
    ['/__overhang_env.css', 'data:,'],
  ])('reports missing %s imported by a quirks-mode %s sheet', async (path, prefix) => {
    const address = await serve((req, res) => {
      if (req.url === path) return res.writeHead(200, { 'content-type': 'text/css' }).end('body{width:612px}');
      const css = `@import "http://${req.headers.host}${path}";`;
      const payload = prefix === 'data:,' ? encodeURIComponent(css) : Buffer.from(css).toString('base64');
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<link rel="stylesheet" href="${prefix}${payload}"><body>Content`);
    });
    try {
      const archive = await captureTarget(address.origin, { browser });
      const url = address.origin + path;
      expect(archive.blocked).toEqual([]);
      expect(archive.entries[url]?.status).toBe(200);
      delete archive.entries[url];
      const trial = await runFreshTrial(archive, { browser });
      expect(trial.status).toBe('unstable');
      expect(trial.unexpectedRequests).toContain(url);
      expect(trial.loadedPatchHref).toBeNull();
    } finally { await address.close(); }
  });

  it('flags missing reserved stylesheets hidden via HTML5 foreign breakout, unclosed SVG style, double-escaped script, text/plain, or Shift_JIS data:image/png', async () => {
    const b64 = (css: string) => `data:text/css;base64,${Buffer.from(css).toString('base64')}`;
    const cases: Array<[string, (origin: string) => Record<string, { ct: string; body: string }>]> = [
      ['SVG p breakout comment', origin => ({ '/': { ct: 'text/html', body: `<!doctype html><svg><p><style>/*<!--*/</style><link rel="stylesheet" href="${b64(`@import "${origin}/__overhang_patch.css";`)}">` } })],
      ['unclosed SVG style', origin => ({ '/': { ct: 'text/html', body: `<!doctype html><svg><style>@import "${b64(`@import "${origin}/__overhang_patch.css";`)}";` } })],
      ['nested SVG style', origin => ({ '/': { ct: 'text/html', body: `<!doctype html><svg><style><style></style>@import "${b64(`@import "${origin}/__overhang_patch.css";`)}";</style></svg>` } })],
      ['script double-escaped', origin => ({ '/': { ct: 'text/html', body: `<!doctype html><script><!--<script></script><title>--></script><link rel="stylesheet" href="${b64(`@import "${origin}/__overhang_patch.css";`)}">` } })],
      ['quirks external text/plain sheet', origin => ({
        '/': { ct: 'text/html', body: '<link rel="stylesheet" href="/sheet.txt"><body>Content' },
        '/sheet.txt': { ct: 'text/plain', body: `@import "${origin}/__overhang_patch.css";` },
      })],
    ];
    for (const [label, makeRoutes] of cases) {
      const address = await serve((req, res) => {
        if (req.url === '/__overhang_patch.css') return res.writeHead(200, { 'content-type': 'text/css' }).end('body{width:612px}');
        const hit = makeRoutes(`http://${req.headers.host}`)[req.url ?? '/'];
        if (!hit) return res.writeHead(404).end();
        res.writeHead(200, { 'content-type': hit.ct }).end(hit.body);
      });
      try {
        const archive = await captureTarget(address.origin, { browser });
        const url = address.origin + '/__overhang_patch.css';
        expect(archive.entries[url]?.status, label).toBe(200);
        delete archive.entries[url];
        const trial = await runFreshTrial(archive, { browser });
        expect(trial.status, label).toBe('unstable');
        expect(trial.unexpectedRequests, label).toContain(url);
        expect(trial.loadedPatchHref, label).toBeNull();
      } finally { await address.close(); }
    }

    // Even in a synthetic archive with blocked: [], a quirks-mode Shift_JIS data:image/png sheet importing a missing reserved stylesheet must not receive Overhang's synthetic patch.
    const origin = 'http://overhang.localhost';
    const patchUrl = origin + '/__overhang_patch.css';
    const sjis = Buffer.concat([
      Buffer.from('@charset "shift_jis";.a{content:"', 'latin1'),
      Buffer.from([0x81, 0x5c]),
      Buffer.from(`";}body{background-image:url("${patchUrl}");}`, 'latin1'),
    ]);
    const body = Buffer.from(`<link rel=stylesheet href="data:image/png;base64,${sjis.toString('base64')}"><body>Content`);
    const archive = sealArchive({
      entryPath: '/',
      fragment: '',
      entryOrigin: origin,
      entries: { [origin + '/']: { status: 200, headers: { 'content-type': 'text/html' }, body, sha256: sha256(body) } },
      blocked: [],
      ignored: [],
    });
    const trial = await runFreshTrial(archive, { browser });
    expect(trial.status).toBe('unstable');
    expect(trial.unexpectedRequests).toContain(patchUrl);
    expect(trial.loadedPatchHref).toBeNull();
  }, 20_000);

  it('handles SVG <link> elements and unclosed <svg> tags without throwing in readSnap', async () => {
    const cases: Array<[string, string, 'ok' | 'unstable']> = [
      ['SVG link element', '<!doctype html><body><svg><link></svg><div>ok</div></body>', 'ok'],
      ['unclosed SVG without stylesheet', '<!doctype html><body><svg><rect width="10" height="10">', 'ok'],
      ['unclosed SVG style at EOF', '<!doctype html><body><svg><style>body{margin:0}', 'unstable'],
      ['closed style inside unclosed SVG', '<!doctype html><body><svg><style>body{margin:0}</style><rect width="10" height="10">', 'unstable'],
    ];
    for (const [label, html, expectedStatus] of cases) {
      const address = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }).end(html); });
      try {
        const archive = await captureTarget(address.origin, { browser });
        const trial = await runFreshTrial(archive, { browser });
        expect(trial.status, `${label}: ${trial.reason}`).toBe(expectedStatus);
        if (expectedStatus === 'ok') {
          expect(trial.patchIsFinalSheet, label).toBe(true);
          const stability = await checkBaselineStability(archive, { browser });
          expect(stability.status, `${label}: ${stability.reason}`).toBe('stable');
        } else {
          expect(trial.reason, label).toMatch(/Patch link verification failed/);
        }
      } finally { await address.close(); }
    }
  }, 20_000);

  it.each([
    ['head style', `<!doctype html><title>literal &lt;/head&gt;</title><!-- </head> --><style>body{margin:0} body > div:last-child { width:612px }</style><body><div>Content</div></body></html>`, 'body > div:last-child { width:400px }', 400],
    ['body style', `<!doctype html><head><title>Body style</title></head><body><style>body{margin:0} body > div:last-child { width:612px }</style><div>Content</div></body></html>`, 'body > div:last-child { width:400px }', 400],
    ['body:last-child', `<!doctype html><head><title>Body last-child</title></head><body><style>body{margin:0} body:last-child { width:612px }</style><div>Content</div></body></html>`, 'body:last-child { width:390px }', 390],
    ['body:last-child and div:last-child', `<!doctype html><head><title>Both</title></head><body><style>body{margin:0} body:last-child > div:last-child { width:612px }</style><div>Content</div></body></html>`, 'body:last-child > div:last-child { width:390px }', 390],
  ])('preserves original structural selector matches and final author stylesheet order (%s)', async (_name, html, patchCss, patchedWidth) => {
    const address = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, javaScriptEnabled: false });
    try {
      await page.goto(address.origin);
      const original = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(original).toBe(612);
      const archive = await captureTarget(address.origin, { browser });
      const baseline = await checkBaselineStability(archive, { browser });
      expect(baseline.status, baseline.reason).toBe('stable');
      expect(baseline.baseline.scrollWidth).toBe(original);
      expect(baseline.baseline.patchIsFinalSheet).toBe(true);
      const patched = await runFreshTrial(archive, { browser, patchCss });
      expect(patched.status, patched.reason).toBe('ok');
      expect(patched.patchIsFinalSheet).toBe(true);
      expect(patched.scrollWidth).toBe(patchedWidth);
    } finally {
      await page.close();
      await address.close();
    }
  });

  it('detects instrumentation-induced layout drift on adjacent-sibling body style selectors and abstains', async () => {
    const html = `<!doctype html><head><title>Adjacent style</title></head><body><style>body{margin:0} style + div { width:612px }</style><div>Content</div></body></html>`;
    const address = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }).end(html); });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, javaScriptEnabled: false });
    try {
      await page.goto(address.origin);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(612);
      const archive = await captureTarget(address.origin, { browser });
      const fresh = await runFreshTrial(archive, { browser });
      expect(fresh.status).toBe('unstable');
      expect(fresh.reason).toMatch(/Instrumentation altered layout/);
      const stability = await checkBaselineStability(archive, { browser });
      expect(stability.status).toBe('unstable');
      expect(stability.reason).toMatch(/Instrumentation altered layout/);
      expect(stability.noopCycle).toBeUndefined();
    } finally {
      await page.close();
      await address.close();
    }
  });

  it('applies fresh patches during initial parse before fragment target scrolling', async () => {
    const address = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><head><style>body{margin:0} #spacer{height:1800px} #target{width:100px;height:40px}</style></head><body><div id="spacer"></div><div id="target">Target</div></body></html>`);
    });
    try {
      const archive = await captureTarget(address.origin + '/#target', { browser });
      const unpatched = await runFreshTrial(archive, { browser });
      expect(unpatched.status, unpatched.reason).toBe('ok');
      const targetBefore = unpatched.boxes.find(b => b.key.endsWith('/div[1]'))!;
      // Without the patch, #spacer is 1800px tall so initial navigation scrolls down to #target (y near 0 while spacer y < -1000).
      const spacerBefore = unpatched.boxes.find(b => b.key.endsWith('/div[0]'))!;
      expect(spacerBefore.y).toBeLessThan(-500);
      expect(targetBefore.y).toBeGreaterThanOrEqual(0);

      // With #spacer collapsed from the start during initial parse, #target sits at y=0 without needing scroll.
      const patched = await runFreshTrial(archive, { browser, patchCss: '#spacer { height: 0; }' });
      expect(patched.status, patched.reason).toBe('ok');
      const spacerAfter = patched.boxes.find(b => b.key.endsWith('/div[0]'))!;
      const targetAfter = patched.boxes.find(b => b.key.endsWith('/div[1]'))!;
      expect(spacerAfter.y).toBe(0);
      expect(targetAfter.y).toBe(0);
    } finally { await address.close(); }
  });

  it('seals the final navigation fragment separately and restores :target offline', async () => {
    const address = await serve((req, res) => {
      if (req.url === '/redirect') return res.writeHead(302, { location: '/settings#wide' }).end();
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>
        <style>body{margin:0} #wide:target{width:612px}</style><div id="wide">Content</div>`);
    });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-target-'));
    try {
      const plain = await captureTarget(address.origin + '/settings', { browser });
      const wide = await captureTarget(address.origin + '/settings#wide', { browser });
      const redirected = await captureTarget(address.origin + '/redirect#old', { browser });
      await address.close();
      expect(wide.entries).toEqual(plain.entries);
      expect(wide.archiveSha256).not.toBe(plain.archiveSha256);
      expect(redirected.fragment).toBe('#wide');
      expect(redirected.entryPath).toBe('/settings');
      saveArchive(tmp, redirected);
      const trial = await runFreshTrial(loadArchive(tmp), { browser });
      expect(trial.status, trial.reason).toBe('ok');
      expect(trial.scrollWidth).toBe(612);
      expect((await runFreshTrial(plain, { browser })).scrollWidth).toBe(390);
      const manifest = path.join(tmp, 'manifest.json');
      fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replace('"#wide"', '"#old"'));
      expect(() => loadArchive(tmp)).toThrow(/Archive digest mismatch/);
    } finally {
      await address.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(['/__overhang_env.css', '/__overhang_patch.css', '/__overhang_patch.css?noop'])(
    'abstains without overwriting the authored sheet at %s', async (href) => {
      const address = await serve((req, res) => {
        if (req.url === href) return res.writeHead(200, { 'content-type': 'text/css' }).end('body{margin:0;width:612px}');
        res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><link rel="stylesheet" href="${href}"><body>Content`);
      });
      try {
        const archive = await captureTarget(address.origin, { browser });
        const result = await checkBaselineStability(archive, { browser });
        expect(result.status).toBe('unstable');
        expect(result.reason).toContain('Reserved stylesheet URL collision');
        expect(result.baseline.scrollWidth).toBe(612);
        expect(result.baseline.loadedPatchHref).toBeNull();
        expect(result.noopCycle).toBeUndefined();
      } finally { await address.close(); }
    },
  );

  it.each(['/__overhang_env.css', '/__overhang_patch.css', '/__overhang_patch.css?noop'])(
    'returns unstable when an authored %s archive entry is missing (HTML link and CSS @import)', async (href) => {
      const address = await serve((req, res) => {
        if (req.url === href) return res.writeHead(200, { 'content-type': 'text/css' }).end('body{margin:0;width:612px}');
        if (req.url === '/via-css') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><link rel="stylesheet" href="/author.css"><body>Content');
        if (req.url === '/author.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(`@import "${href}";`);
        if (req.url === '/encoded') return res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><link rel="stylesheet" href="${href.replace('__', '&#95;_')}"><body>Content`);
        res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><link rel="stylesheet" href="${href}"><body>Content`);
      });
      try {
        for (const route of ['/', '/via-css', '/encoded']) {
          const archive = await captureTarget(address.origin + route, { browser });
          const entries = { ...archive.entries };
          delete entries[address.origin + href];
          const missingArchive = { ...archive, entries };

          const trial = await runFreshTrial(missingArchive, { browser });
          expect(trial.status, `${href} (${route})`).toBe('unstable');
          expect(trial.unexpectedRequests, `${href} (${route})`).toContain(address.origin + href);

          const stability = await checkBaselineStability(missingArchive, { browser });
          expect(stability.status, `${href} (${route})`).toBe('unstable');
          expect(stability.noopCycle, `${href} (${route})`).toBeUndefined();
        }
      } finally { await address.close(); }
    },
  );

  it.each([
    ['important stepped animation', '<style>@keyframes wide{from{width:390px}to{width:612px}} #box{animation:wide 10s steps(1,end) infinite!important}</style><div id=box>Content</div>'],
    ['inline important stepped animation', '<style>@keyframes wide{from{width:390px}to{width:612px}}</style><div id=box style="animation:wide 10s steps(1,end) infinite!important">Content</div>'],
    ['important transition', '<style>#box{transition:width 10s!important}</style><div id=box>Content</div>'],
    ['important pseudo transition', '<style>#box::before{content:"";display:block;transition:width 10s!important}</style><div id=box>Content</div>'],
  ])('abstains on important motion declarations that survive suppression (%s)', async (_label, snippet) => {
    const address = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>${snippet}`);
    });
    try {
      const result = await checkBaselineStability(await captureTarget(address.origin, { browser }), { browser });
      expect(result.status).toBe('unstable');
      expect(result.reason).toMatch(/Animations or transitions active/);
      expect(result.baseline.env.animationsDisabled).toBe(false);
    } finally { await address.close(); }
  });

  it('suppresses ordinary author animations and transitions cleanly', async () => {
    const address = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>
        <style>@keyframes wide{from{width:390px}to{width:612px}} #box{animation:wide 10s steps(1,end) infinite;transition:width 10s}</style>
        <div id=box>Content</div>`);
    });
    try {
      const result = await checkBaselineStability(await captureTarget(address.origin, { browser }), { browser });
      expect(result.status, result.reason).toBe('stable');
      expect(result.baseline.env.animationsDisabled).toBe(true);
    } finally { await address.close(); }
  });

  it('abstains promptly when CSP blocks the initial patch link', async () => {
    const address = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "style-src 'none'" });
      res.end('<!doctype html><p>Content</p>');
    });
    try {
      const archive = await captureTarget(address.origin, { browser });
      const baseline = await checkBaselineStability(archive, { browser });
      expect(baseline.status).toBe('unstable');
      expect(baseline.reason).toMatch(/Patch link verification failed/);
      expect(baseline.noopCycle).toBeUndefined();
      expect(baseline.secondBaseline).toBeUndefined();
    } finally { await address.close(); }
  });

  it('rejects moving geometry throughout the settle window', async () => {
    const address = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><svg width="380" height="50">
        <rect width="10" height="10"><animate attributeName="x" from="0" to="360" dur="1s" repeatCount="indefinite"/></rect>
        </svg>`);
    });
    try {
      const archive = await captureTarget(address.origin, { browser });
      const trial = await runFreshTrial(archive, { browser });
      expect(trial.status).toBe('unstable');
      expect(trial.reason).toMatch(/Layout did not settle/);
    } finally { await address.close(); }
  });

  it('times out stalled document and stylesheet requests and closes the source sockets', async () => {
    const closed = new Set<string>();
    let available = false;
    const address = await serve((req, res) => {
      if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><link rel=stylesheet href="/sizing.css"><div>Content</div>');
      if (req.url === '/sizing.css' && available) return res.writeHead(200, { 'content-type': 'text/css' }).end('div{width:575px}');
      if (req.url !== '/favicon.ico') {
        res.on('close', () => closed.add(req.url!));
        res.writeHead(200, { 'content-type': req.url === '/sizing.css' ? 'text/css' : 'text/html' });
        res.write('partial response');
      }
    });
    try {
      await expect(captureTarget(address.origin + '/stall', { browser })).rejects.toThrow(/timed out/);
      const archive = await captureTarget(address.origin, { browser });
      await expect.poll(() => [...closed].sort()).toEqual(['/sizing.css', '/stall']);
      expect(archive.blocked).toEqual(expect.arrayContaining([expect.objectContaining({ url: address.origin + '/sizing.css', reason: expect.stringMatching(/timed out/) })]));
      const trial = await runFreshTrial(archive, { browser });
      expect(trial.status).toBe('unstable');
      expect(trial.reason).toMatch(/Incomplete capture.*sizing.css/);
      expect(trial.scrollWidth).toBe(390);
      available = true;
      const complete = await captureTarget(address.origin, { browser });
      const completeTrial = await runFreshTrial(complete, { browser });
      expect(completeTrial.status, completeTrial.reason).toBe('ok');
      expect(completeTrial.scrollWidth).toBe(583);
    } finally { await address.close(); }
  }, 12_000);

  it('runs all demo scripts under tsx (including via symlink) and leaves no surviving Chromium profiles', async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-tsx-')));
    const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
    try {
      fs.symlinkSync(path.resolve('fixtures'), path.join(tmp, 'fixtures'));
      const demoLink = path.join(tmp, 'demo-link.ts');
      fs.symlinkSync(path.resolve('scripts/demo.ts'), demoLink);
      const run = (script: string) =>
        execFileSync(process.execPath, [tsxCli, script], { cwd: tmp, env: process.platform !== 'win32' ? { ...process.env, TMPDIR: tmp } : process.env, encoding: 'utf8', timeout: 25_000 });
      expect(run(demoLink)).toContain('original=612px -> T=448px -> B=612px -> T+B=390px');
      expect(run(path.resolve('scripts/verify-demo.ts'))).toContain('verify:demo OK (612 -> 448 -> 612 -> 390)');
      const card = JSON.parse(run(path.resolve('scripts/scorecard.ts'))) as { pass: boolean; widths: number[]; stability: string };
      expect(card.pass).toBe(true);
      expect(card.stability).toBe('stable');
      expect(card.widths).toEqual([612, 448, 612, 390]);
      if (process.platform !== 'win32') {
        // Include detached Chromium children by matching this run's unique user data directory.
        await expect.poll(() => execFileSync('ps', ['-eww', '-o', 'args='], { encoding: 'utf8' })
          .split('\n').filter(line => line.includes(tmp + '/playwright_chromiumdev_profile-'))).toEqual([]);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
