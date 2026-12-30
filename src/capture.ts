import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { archiveDigest, confinePath, DEFAULT_VIEWPORT, isIgnoredRequest, REPLAY_ORIGIN, sha256, validateLoopbackUrl, type Archive, type ArchiveEntry, type BlockedRequest, type LookupFn, type Viewport } from './env.js';

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.ico': 'image/x-icon' };
const MAX_BYTES = 20 * 1024 * 1024;
export const launchIsolatedBrowser = (): Promise<Browser> => chromium.launch({ headless: true, args: ['--disable-background-networking', '--dns-prefetch-disable', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1'] });
export const newIsolatedContext = (browser: Browser, vp: Viewport): Promise<BrowserContext> => browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, reducedMotion: 'reduce', javaScriptEnabled: false, serviceWorkers: 'block' });
export async function withBrowser<T>(browser: Browser | undefined, fn: (b: Browser) => Promise<T>): Promise<T> { const own = browser ? null : await launchIsolatedBrowser(); try { return await fn(browser ?? own!); } finally { await own?.close(); } }

export async function startLocalStaticServer(rootDir: string): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const realRoot = fs.realpathSync(rootDir); if (!fs.statSync(realRoot).isDirectory()) throw new Error(`Not a directory: ${rootDir}`);
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
    const r = confinePath(realRoot, (req.url ?? '/').split(/[?#]/, 1)[0] ?? '/');
    if (!r.ok) return void res.writeHead(r.status).end();
    res.writeHead(200, { 'content-type': MIME[path.extname(r.filePath).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(r.filePath));
  });
  await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', () => res()); });
  const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('Failed to bind loopback server');
  return { url: `http://127.0.0.1:${addr.port}`, port: addr.port, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}
const httpGet = (url: URL, a: { address: string; family: number }) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
  const req = http.request({ protocol: 'http:', hostname: a.address, family: a.family, port: url.port || 80, path: url.pathname + url.search, headers: { host: url.host, connection: 'close' } }, (r) => {
    const chunks: Buffer[] = []; let size = 0;
    r.on('data', (c: Buffer) => { if ((size += c.length) > MAX_BYTES) req.destroy(new Error('Response too large')); else chunks.push(c); });
    r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(chunks) })); r.on('error', reject);
  });
  req.on('error', reject); req.end();
});
export async function fetchValidatedLoopback(rawUrl: string, opts: { maxRedirects?: number; lookup?: LookupFn } = {}) {
  const max = opts.maxRedirects ?? 5; let current = rawUrl;
  for (let hop = 0; hop <= max; hop++) {
    const { url, addresses } = await validateLoopbackUrl(current, opts.lookup);
    let res: { status: number; headers: http.IncomingHttpHeaders; body: Buffer } | undefined; let err: unknown;
    for (const a of addresses) { try { res = await httpGet(url, a); break; } catch (e) { err = e; } }
    if (!res) throw err instanceof Error ? err : new Error(`Connect failed: ${current}`);
    const loc = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.status) && typeof loc === 'string') {
      if (hop === max || loc.includes('\\')) throw new Error(`Rejected redirect: ${rawUrl}`);
      const tl = loc.trim(); current = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(tl) ? tl : tl.startsWith('//') ? `http:${tl}` : new URL(tl, url).href; continue;
    }
    const csp = typeof res.headers['content-security-policy'] === 'string' ? res.headers['content-security-policy'] : undefined;
    return { finalUrl: url, status: res.status, contentType: String(res.headers['content-type'] ?? 'application/octet-stream'), ...(csp ? { csp } : {}), body: res.body };
  }
  throw new Error(`Too many redirects: ${rawUrl}`);
}
export async function captureTarget(target: string, opts: { browser?: Browser; viewport?: Viewport; lookup?: LookupFn } = {}): Promise<Archive> {
  const isUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target); const abs = isUrl ? '' : path.resolve(target);
  if (!isUrl && !fs.statSync(abs).isFile()) throw new Error(`Not a file: ${target}`);
  const server = isUrl ? null : await startLocalStaticServer(path.dirname(abs));
  try {
    const main = await fetchValidatedLoopback(server ? `${server.url}/${encodeURIComponent(path.basename(abs))}` : target, { lookup: opts.lookup });
    if (main.status < 200 || main.status >= 400) throw new Error(`Capture failed: HTTP ${main.status}`);
    const origin = main.finalUrl.origin; const entryPath = main.finalUrl.pathname + main.finalUrl.search;
    const entries: Record<string, ArchiveEntry> = {}; const blocked: BlockedRequest[] = []; const ignored: string[] = [];
    const put = (key: string, url: string, r: { status: number; contentType: string; csp?: string; body: Buffer }) => { entries[key] = { key, url, status: r.status, contentType: r.contentType, sha256: sha256(r.body), body: r.body, ...(r.csp ? { csp: r.csp } : {}) }; };
    put(entryPath, server ? REPLAY_ORIGIN + entryPath : main.finalUrl.href, main);
    await withBrowser(opts.browser, async (browser) => {
      const ctx = await newIsolatedContext(browser, opts.viewport ?? DEFAULT_VIEWPORT);
      try {
        await ctx.routeWebSocket('**/*', (ws) => { blocked.push({ url: ws.url(), resourceType: 'websocket', reason: 'WebSocket blocked' }); void ws.close(); });
        await ctx.route('**/*', async (route) => {
          const raw = route.request().url(); const rt = route.request().resourceType();
          const deny = (reason: string) => { blocked.push({ url: raw, resourceType: rt, reason }); return route.abort('blockedbyclient'); };
          if (rt === 'websocket' || rt === 'eventsource') return deny(`${rt} blocked`);
          let u: URL; try { u = new URL(raw); } catch { return deny('Invalid URL'); }
          if (u.origin === origin && isIgnoredRequest(u)) { ignored.push(u.pathname + u.search); return route.fulfill({ status: 204, body: '' }); }
          if (raw === main.finalUrl.href) return route.fulfill({ status: main.status, contentType: main.contentType, body: main.body, ...(main.csp ? { headers: { 'content-security-policy': main.csp } } : {}) });
          try { const r = await fetchValidatedLoopback(raw, { lookup: opts.lookup }); const k = u.origin === origin ? u.pathname + u.search : u.href; put(k, server && u.origin === origin ? REPLAY_ORIGIN + k : raw, r); return route.fulfill({ status: r.status, contentType: r.contentType, body: r.body }); }
          catch (err) { return deny(err instanceof Error ? err.message : String(err)); }
        });
        const page = await ctx.newPage(); await page.goto(main.finalUrl.href, { waitUntil: 'load' }); await page.evaluate(() => document.fonts.ready);
      } finally { await ctx.close(); }
    });
    const manifest = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)).map(([k, e]) => [k, e.sha256]));
    return { entryPath, entryOrigin: server ? REPLAY_ORIGIN : origin, entries, manifest, archiveSha256: archiveDigest(entryPath, entries), blocked, ignored };
  } finally { await server?.close(); }
}
