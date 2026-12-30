import { chromium, type Browser, type Page } from 'playwright';
import { newIsolatedContext, withBrowser } from './capture.js';
import { DEFAULT_VIEWPORT, injectPatchLink, isIgnoredRequest, PATCH_PATH, REPLAY_ORIGIN, sha256, type Archive, type BlockedRequest, type BoxSnap, type EnvRecord, type StabilityResult, type TrialResult, type Viewport } from './env.js';

type PageSnap = { scrollWidth: number; clientWidth: number; boxes: BoxSnap[]; fonts: string[]; patchIsFinalSheet: boolean };
export function buildEnvRecord(browser: Browser, viewport: Viewport, fonts: string[]): EnvRecord {
  const rev = /chromium(?:_headless_shell)?-(\d+)/.exec(chromium.executablePath())?.[1] ?? browser.version();
  const base = { chromiumVersion: browser.version(), chromiumRevision: rev, platform: process.platform, arch: process.arch, nodeVersion: process.version, viewport, reducedMotion: 'reduce' as const, javaScriptEnabled: false as const, serviceWorkers: 'block' as const, animationsDisabled: true as const, fonts };
  return { ...base, envHash: sha256(JSON.stringify(base)) };
}
const readSnap = (page: Page): Promise<PageSnap> => page.evaluate(async (patchPath) => {
  await document.fonts.ready;
  const boxes: BoxSnap[] = []; const stack: Array<[Element, string]> = [[document.documentElement, 'html[0]']];
  while (stack.length) {
    const [el, key] = stack.pop()!;
    if (el.hasAttribute('data-overhang-env') || (el.tagName === 'LINK' && (el.getAttribute('href') ?? '').startsWith(patchPath))) continue;
    const r = el.getBoundingClientRect(); boxes.push({ key, x: r.x, y: r.y, width: r.width, height: r.height });
    for (let i = el.childNodes.length - 1; i >= 0; i--) { const c = el.childNodes[i]; if (c?.nodeType === 1) stack.push([c as Element, `${key}/${(c as Element).tagName.toLowerCase()}[${i}]`]); }
  }
  const last = document.styleSheets[document.styleSheets.length - 1]?.ownerNode as HTMLLinkElement | undefined;
  const patchIsFinalSheet = Boolean(last?.tagName === 'LINK' && last.rel.toLowerCase() === 'stylesheet' && last.sheet && new URL(last.href).pathname === patchPath);
  const fonts = [...new Set([...document.fonts].filter((f) => f.status === 'loaded').map((f) => `${f.family}:${f.weight}:${f.style}`))].sort();
  return { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, boxes, fonts, patchIsFinalSheet };
}, PATCH_PATH);
async function measureSettled(page: Page): Promise<PageSnap> {
  let prev = await readSnap(page);
  for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r, 20)); const next = await readSnap(page); if (prev.scrollWidth === next.scrollWidth && prev.clientWidth === next.clientWidth && JSON.stringify(prev.boxes) === JSON.stringify(next.boxes)) return next; prev = next; }
  return prev;
}
async function swapPatch(page: Page, href: string): Promise<void> {
  const resp = page.waitForResponse((r) => new URL(r.url()).pathname === PATCH_PATH);
  await page.evaluate((h) => { const l = document.querySelectorAll('link[rel="stylesheet"]'); l[l.length - 1]?.replaceWith(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: h })); }, href);
  await resp;
  await page.waitForFunction((h) => { const l = document.querySelectorAll('link[rel="stylesheet"]'); const last = l[l.length - 1] as HTMLLinkElement | undefined; return Boolean(last?.sheet && last.getAttribute('href') === h); }, href, { polling: 10 });
}
async function executeReplay(browser: Browser, archive: Archive, patchCss: string, viewport: Viewport, noop: boolean) {
  const patchSha256 = sha256(patchCss); let currentPatch = patchCss;
  const unexpected: string[] = []; const blocked: BlockedRequest[] = []; const ignored: string[] = [];
  const knownBlocked = new Set(archive.blocked.map((b) => b.url));
  let loadedPatchHref: string | null = null; let loadedPatchSha256: string | null = null; const reads: Promise<void>[] = [];
  const ctx = await newIsolatedContext(browser, viewport);
  try {
    await ctx.routeWebSocket('**/*', (ws) => { unexpected.push(ws.url()); void ws.close(); });
    await ctx.route('**/*', async (route) => {
      const raw = route.request().url(); const u = new URL(raw); const same = u.origin === REPLAY_ORIGIN || u.origin === archive.entryOrigin;
      if (same && u.pathname === PATCH_PATH) return route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', headers: { 'cache-control': 'no-store' }, body: currentPatch });
      if (same && isIgnoredRequest(u)) { ignored.push(u.pathname + u.search); return route.fulfill({ status: 204, body: '' }); }
      const key = same ? u.pathname + u.search : u.href; const entry = Object.hasOwn(archive.entries, key) ? archive.entries[key] : undefined;
      if (entry) return route.fulfill({ status: entry.status, contentType: entry.contentType, body: key === archive.entryPath ? injectPatchLink(entry.body.toString('utf8')) : entry.body, ...(entry.csp ? { headers: { 'content-security-policy': entry.csp } } : {}) });
      if (knownBlocked.has(raw)) blocked.push({ url: raw, resourceType: route.request().resourceType(), reason: 'Blocked external resource' }); else unexpected.push(raw);
      return route.abort('blockedbyclient');
    });
    const page = await ctx.newPage();
    page.on('response', (res) => { if (new URL(res.url()).pathname === PATCH_PATH) reads.push(res.body().then((b) => { loadedPatchHref = res.url(); loadedPatchSha256 = sha256(b); }).catch(() => undefined)); });
    await page.goto(REPLAY_ORIGIN + archive.entryPath, { waitUntil: 'load' });
    const build = async (): Promise<TrialResult> => {
      await Promise.all(reads.splice(0)); const snap = await measureSettled(page);
      const reason = unexpected.length ? `Unexpected replay request(s): ${unexpected.join(', ')}` : !snap.patchIsFinalSheet || loadedPatchSha256 !== patchSha256 ? 'Patch link verification failed' : undefined;
      return { status: reason ? 'unstable' : 'ok', ...(reason ? { reason } : {}), scrollWidth: snap.scrollWidth, clientWidth: snap.clientWidth, patchSha256, loadedPatchHref, loadedPatchSha256, patchIsFinalSheet: snap.patchIsFinalSheet, archiveSha256: archive.archiveSha256, env: buildEnvRecord(browser, viewport, snap.fonts), boxes: snap.boxes, unexpectedRequests: [...unexpected], blockedRequests: [...blocked], ignoredRequests: [...ignored] };
    };
    const trial = await build(); if (!noop) return { trial };
    currentPatch = '/* overhang-noop-cycle */'; await swapPatch(page, `${PATCH_PATH}?v=1`); await Promise.all(reads.splice(0)); await measureSettled(page);
    currentPatch = ''; await swapPatch(page, `${PATCH_PATH}?v=2`);
    return { trial, noopCycle: await build() };
  } finally { await ctx.close(); }
}
export const runFreshTrial = (archive: Archive, opts: { patchCss?: string; viewport?: Viewport; browser?: Browser } = {}): Promise<TrialResult> =>
  withBrowser(opts.browser, async (b) => (await executeReplay(b, archive, opts.patchCss ?? '', opts.viewport ?? DEFAULT_VIEWPORT, false)).trial);
export function compareSnapshots(a: TrialResult, b: TrialResult, tol = 0.1): string | null {
  if (a.scrollWidth !== b.scrollWidth || a.clientWidth !== b.clientWidth) return `Root width drift: ${a.scrollWidth}x${a.clientWidth} vs ${b.scrollWidth}x${b.clientWidth}`;
  if (a.boxes.length !== b.boxes.length) return `Structural count drift: ${a.boxes.length} vs ${b.boxes.length}`;
  for (let i = 0; i < a.boxes.length; i++) {
    const ba = a.boxes[i]!; const bb = b.boxes[i]!;
    if (ba.key !== bb.key) return `Structural identity drift: ${ba.key} vs ${bb.key}`;
    const d = Math.max(Math.abs(ba.x - bb.x), Math.abs(ba.y - bb.y), Math.abs(ba.width - bb.width), Math.abs(ba.height - bb.height));
    if (d > tol) return `Coordinate drift on ${ba.key}: ${d.toFixed(3)}px > ${tol}px`;
  }
  return null;
}
export const checkBaselineStability = (archive: Archive, opts: { viewport?: Viewport; browser?: Browser; tolerancePx?: number } = {}): Promise<StabilityResult> =>
  withBrowser(opts.browser, async (b) => {
    const vp = opts.viewport ?? DEFAULT_VIEWPORT; const tol = opts.tolerancePx ?? 0.1;
    const { trial: baseline, noopCycle } = await executeReplay(b, archive, '', vp, true);
    const { trial: secondBaseline } = await executeReplay(b, archive, '', vp, false);
    for (const t of [baseline, noopCycle, secondBaseline]) if (t && t.status !== 'ok') return { status: 'unstable', reason: t.reason ?? 'Trial unstable', baseline, noopCycle, secondBaseline };
    const drift = (noopCycle && compareSnapshots(baseline, noopCycle, tol)) || compareSnapshots(baseline, secondBaseline, tol);
    return drift ? { status: 'unstable', reason: drift, baseline, noopCycle, secondBaseline } : { status: 'stable', baseline, noopCycle, secondBaseline };
  });
