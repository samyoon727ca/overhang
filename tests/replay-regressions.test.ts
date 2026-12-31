import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureTarget, launchIsolatedBrowser } from '../src/capture.js';
import { loadArchive, saveArchive } from '../src/env.js';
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

  it('runs demo, verify:demo, and scorecard headlessly under tsx without helper leaks', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-tsx-'));
    const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
    try {
      fs.symlinkSync(path.resolve('fixtures'), path.join(tmp, 'fixtures'));
      const run = (script: string) =>
        execFileSync(process.execPath, [tsxCli, path.resolve(script)], { cwd: tmp, encoding: 'utf8', timeout: 25_000 });
      expect(run('scripts/demo.ts')).toContain('original=612px -> T=448px -> B=612px -> T+B=390px');
      expect(run('scripts/verify-demo.ts')).toContain('verify:demo OK (612 -> 448 -> 612 -> 390)');
      const card = JSON.parse(run('scripts/scorecard.ts')) as { pass: boolean; widths: number[]; stability: string };
      expect(card.pass).toBe(true);
      expect(card.stability).toBe('stable');
      expect(card.widths).toEqual([612, 448, 612, 390]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
