import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { ambiguousSource, openConfinedFile, redirectUrl, DEFAULT_VIEWPORT, isIgnoredRequest, REPLAY_ORIGIN, sealArchive, sha256, validateLoopbackUrl, type Archive, type ArchiveEntry, type BlockedRequest, type LookupFn, type Reply, type Viewport } from './env.js';
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.ico': 'image/x-icon' };
export const launchIsolatedBrowser = () => chromium.launch({ args: ['--dns-prefetch-disable', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1'] });
export const newIsolatedContext = (browser: Browser, vp: Viewport, proxy?: string) => browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, reducedMotion: 'reduce', javaScriptEnabled: false, serviceWorkers: 'block', ...(proxy && { proxy: { server: proxy, bypass: '<-loopback>' } }) });
export async function withBrowser<T>(browser: Browser | undefined, run: (b: Browser) => Promise<T>): Promise<T> {
  if (browser) return run(browser);
  const instance = await launchIsolatedBrowser(); try { return await run(instance); } finally { await instance.close(); }
}
async function listen(server: http.Server) {
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as import('node:net').AddressInfo;
  return { port, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }) };
}
export function startLocalStaticServer(rootDir: string) {
  const root = fs.realpathSync(rootDir), fd = fs.openSync(root, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
    const file = openConfinedFile(root, fd, (req.url ?? '/').split(/[?#]/, 1)[0] ?? '/');
    if (!file.ok) return void res.writeHead(file.status).end();
    try {
      const bytes = req.method === 'HEAD' ? undefined : fs.readFileSync(file.fd);
      res.writeHead(200, { 'content-type': MIME[path.extname(file.filePath).toLowerCase()] ?? 'application/octet-stream' }).end(bytes);
    } catch { res.writeHead(500).end(); } finally { fs.closeSync(file.fd); }
  });
  server.once('close', () => fs.closeSync(fd));
  return listen(server).catch(err => { fs.closeSync(fd); throw err; });
}
// Browser redirects stay inside this proxy, including hops Playwright routes cannot intercept.
export async function withRoutedPage<T>(browser: Browser, viewport: Viewport, respond: (url: string, signal: AbortSignal, destination?: string) => Promise<Reply | undefined>, run: (page: Page) => Promise<T>): Promise<T> {
  const cancel = new AbortController();
  const proxy = await listen(http.createServer((req, res) => {
    if (req.method !== 'GET' || !req.url || req.headers.accept?.includes('text/event-stream')) return void res.writeHead(405).end();
    void respond(req.url, cancel.signal, req.headers['sec-fetch-dest'] as string | undefined).then(reply => res.writeHead(reply?.status ?? 502, { ...reply?.headers, 'cache-control': 'no-store' }).end(reply?.body)).catch(() => res.destroy());
  }).on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy())));
  try {
    const ctx = await newIsolatedContext(browser, viewport, proxy.url);
    try { await ctx.routeWebSocket('**/*', socket => socket.close()); return await run(await ctx.newPage()); } finally { cancel.abort(); await ctx.close(); }
  } finally { await proxy.close(); }
}
async function fetchLocal(raw: string, signal: AbortSignal, lookup?: LookupFn) {
  const { url, addresses } = await validateLoopbackUrl(raw, lookup), deadline = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
  for (const [i, { address, family }] of addresses.entries()) {
    try {
      const res = await new Promise<http.IncomingMessage>((resolve, reject) => http.get({ hostname: address, family, port: url.port || 80, path: url.pathname + url.search, headers: { host: url.host, 'accept-encoding': 'identity' }, signal: deadline, agent: false }, resolve).on('error', reject));
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of res as AsyncIterable<Buffer>) { if ((size += chunk.length) > 20 * 1024 * 1024) throw new Error('Response too large'); chunks.push(chunk); }
      return { status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks) };
    } catch (err) {
      if (deadline.aborted) throw new Error(signal.aborted ? 'Capture cancelled' : 'Capture request timed out');
      if (i === addresses.length - 1) throw err;
    }
  }
  throw new Error('No validated loopback address');
}
const replayHeaders = ['content-type', 'content-encoding', 'content-security-policy', 'location', 'access-control-allow-origin', 'access-control-allow-credentials', 'cross-origin-resource-policy', 'x-content-type-options'];
export async function captureTarget(target: string, opts: { browser?: Browser; viewport?: Viewport; lookup?: LookupFn } = {}): Promise<Archive> {
  const file = !/^[a-z][a-z\d+.-]*:/i.test(target), start = file ? new URL('/' + encodeURIComponent(path.basename(target)), REPLAY_ORIGIN) : (await validateLoopbackUrl(target, opts.lookup)).url;
  const server = file ? await startLocalStaticServer(path.dirname(path.resolve(target))) : undefined;
  const entries: Record<string, ArchiveEntry> = {}, failures = new Map<string, string>(), blocked: BlockedRequest[] = [], ignored: string[] = [];
  let origin = start.origin, unsafe = false;
  try {
    const final = await withBrowser(opts.browser, browser => withRoutedPage(browser, opts.viewport ?? DEFAULT_VIEWPORT, async (raw, signal, destination) => {
      const url = new URL(raw);
      if (destination === 'document') origin = url.origin;
      else if (url.origin === origin && isIgnoredRequest(url)) { ignored.push(url.pathname + url.search); return { status: 204 }; }
      try {
        if (unsafe) throw new Error('Ambiguous authored resource authority');
        if (entries[raw]) return entries[raw];
        const reply = await fetchLocal(server && url.origin === REPLAY_ORIGIN ? server.url + url.pathname + url.search : raw, signal, opts.lookup);
        if (!/^(?:identity)?$/i.test(reply.headers['content-encoding'] ?? '')) throw new Error('Compressed resources are unsupported');
        const next = reply.headers.location?.trim();
        if ([301, 302, 303, 307, 308].includes(reply.status) && next) await validateLoopbackUrl(redirectUrl(next, url), opts.lookup);
        else if (['document', 'iframe', 'frame', 'object', 'embed', 'style'].includes(destination ?? '') || /html|css|xml|svg/i.test(reply.headers['content-type'] ?? '')) unsafe ||= ambiguousSource(reply.body, destination === 'style' || (destination !== 'document' && /css/i.test(reply.headers['content-type'] ?? '')), reply.headers['content-type']);
        const headers = Object.fromEntries(replayHeaders.flatMap(name => reply.headers[name] === undefined ? [] : [[name, reply.headers[name]]]));
        return entries[raw] = { ...reply, headers, sha256: sha256(reply.body) };
      } catch (err) { failures.set(raw, String(err)); }
    }, async page => {
      const unavailable = (url: string, resourceType: string, reason: string) => { if (!url.startsWith(origin + '/') || !ignored.includes(url.slice(origin.length))) blocked.push({ url, resourceType, reason: failures.get(url) ?? reason }); };
      page.on('requestfailed', req => unavailable(req.url(), req.resourceType(), req.failure()?.errorText ?? 'Request failed'));
      page.on('response', res => { if (res.status() >= 400) unavailable(res.url(), res.request().resourceType(), `HTTP ${res.status()}`); });
      const response = await page.goto(start.href, { timeout: 8000 }).catch(err => { throw new Error([...failures.values()].at(-1) ?? String(err)); });
      if (!response?.ok()) throw new Error(failures.get(response?.url() ?? start.href) ?? `Document capture failed: HTTP ${response?.status()}`);
      await page.waitForFunction(() => { document.body?.getBoundingClientRect(); return document.fonts.ready; }, undefined, { timeout: 2000 });
      return new URL(page.url());
    }));
    return sealArchive({ entryPath: final.pathname + final.search, fragment: final.hash, entryOrigin: final.origin, entries, blocked, ignored });
  } finally { await server?.close(); }
}
