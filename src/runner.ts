import { chromium, type Browser, type Page, type Response } from 'playwright';
import { withBrowser, withRoutedPage } from './capture.js';
import { DEFAULT_VIEWPORT, ENV_CSS, ENV_PATH, isIgnoredRequest, PATCH_PATH, sha256, type Archive, type BoxSnap, type EnvRecord, type StabilityResult, type TrialResult, type Viewport } from './env.js';
type Geometry = Pick<TrialResult, 'scrollWidth' | 'clientWidth' | 'boxes'>;
export function buildEnvRecord(browser: Browser, viewport: Viewport, fonts: string[], animationsDisabled = true): EnvRecord {
  const chromiumRevision = /chromium-(\d+)/.exec(chromium.executablePath())?.[1] ?? browser.version();
  const base = { chromiumVersion: browser.version(), chromiumRevision, platform: process.platform, arch: process.arch, nodeVersion: process.version, viewport, reducedMotion: 'reduce' as const, javaScriptEnabled: false as const, serviceWorkers: 'block' as const, animationsDisabled, fonts };
  return { ...base, envHash: sha256(JSON.stringify(base)) };
}
const readSnap = (page: Page, patch: string) => page.evaluate(async ({ patch, env }) => {
  await document.fonts.ready;
  const boxes: BoxSnap[] = [], stack: Array<[Element, string]> = [[document.documentElement, 'html[0]']];
  let animationsDisabled = !document.getAnimations().length && !document.querySelector('svg animate,svg animateTransform,svg animateMotion,svg set');
  while (stack.length) {
    const [el, key] = stack.pop()!;
    if (el instanceof HTMLLinkElement && [env, patch].includes(el.href)) continue;
    for (const pseudo of [undefined, '::before', '::after'] as const) {
      const s = getComputedStyle(el, pseudo);
      if ((!pseudo || s.content !== 'none') && ((s.animationName !== 'none' && /[1-9]/.test(s.animationDuration + s.animationDelay)) || (s.transitionProperty !== 'none' && /[1-9]/.test(s.transitionDuration + s.transitionDelay)))) animationsDisabled = false;
    }
    const r = el.getBoundingClientRect(); boxes.push({ key, x: r.x, y: r.y, width: r.width, height: r.height });
    for (let i = el.childNodes.length - 1; i >= 0; i--) { const n = el.childNodes[i]; if (n instanceof Element) stack.push([n, `${key}/${n.localName}[${i}]`]); }
  }
  const sheets = Array.from(document.styleSheets), root = document.scrollingElement, last = sheets.at(-1);
  return { scrollWidth: root?.scrollWidth ?? -1, clientWidth: root?.clientWidth ?? -1, boxes, fontsReady: document.fonts.status === 'loaded',
    animationsDisabled, patchIsFinalSheet: last?.ownerNode instanceof HTMLLinkElement && last.href === patch,
    envLoaded: sheets.some(sheet => sheet.href === env) };
}, { patch, env: new URL(ENV_PATH, patch).href });
async function measureSettled(page: Page, patch: string) {
  let snap = await readSnap(page, patch);
  for (let samples = 0; samples < 4; samples++) {
    await new Promise(resolve => setTimeout(resolve, 25)); await page.screenshot({ clip: { x: 0, y: 0, width: 1, height: 1 } });
    const next = await readSnap(page, patch);
    if (snap.fontsReady && next.fontsReady && !compareSnapshots(snap, next, 0)) return { snap: next, settled: true };
    snap = next;
  }
  return { snap, settled: false };
}
async function linkStyles(page: Page, patch: string, noop: boolean) {
  await page.evaluate(({ patch, env, noop }) => {
    const host = Array.from(document.styleSheets).some(s => s.ownerNode && !document.head?.contains(s.ownerNode)) ? document.documentElement : (document.head ?? document.documentElement);
    if (noop) host.lastElementChild?.remove();
    for (const href of noop ? [patch] : [env, patch]) host.append(Object.assign(document.createElement('link'), { href: document.querySelector('base[href]') ? href : new URL(href).pathname + new URL(href).search, rel: 'stylesheet' }));
  }, { patch, env: new URL(ENV_PATH, patch).href, noop });
  for (let i = 0; i < 30; i++, await new Promise(resolve => setTimeout(resolve, 25)))
    if (await page.evaluate(urls => urls.every(url => Array.from(document.styleSheets).some(sheet => sheet.href === url)), [new URL(ENV_PATH, patch).href, patch])) return;
}
async function replay(browser: Browser, archive: Archive, css: string, viewport: Viewport, cycle: boolean) {
  const entryUrl = archive.entryOrigin + archive.entryPath, patchUrl = archive.entryOrigin + PATCH_PATH;
  const known = new Set(archive.blocked.map(b => b.url)), missing = archive.blocked[0];
  const reserved = [patchUrl, patchUrl + '?noop', archive.entryOrigin + ENV_PATH], collision = reserved.find(url => url in archive.entries || known.has(url));
  const unexpected = new Set<string>(), ignored: string[] = [], fonts = new Set<string>();
  return withRoutedPage(browser, viewport, async raw => {
    const url = new URL(raw), same = url.origin === archive.entryOrigin;
    if (!collision && reserved.includes(raw)) return { status: 200, headers: { 'content-type': 'text/css' }, body: url.pathname === PATCH_PATH ? css : ENV_CSS };
    if (raw !== entryUrl && same && isIgnoredRequest(url)) { ignored.push(url.pathname + url.search); return { status: 204 }; }
    if (raw in archive.entries) return archive.entries[raw];
    if (!known.has(raw)) unexpected.add(raw);
  }, async page => {
    let response: Response | undefined;
    page.on('response', res => { if (!collision && (res.url() === patchUrl || res.url() === patchUrl + '?noop')) response = res; else if (res.ok() && res.request().resourceType() === 'font') fonts.add(res.url()); });
    page.on('requestfailed', req => { const u = new URL(req.url()); if (!known.has(req.url()) && !(u.origin === archive.entryOrigin && (isIgnoredRequest(u) || (!collision && reserved.includes(req.url()))))) unexpected.add(req.url()); });
    await page.goto(entryUrl + archive.fragment, { timeout: 8000 });
    const build = async (noop = false): Promise<TrialResult> => {
      const href = patchUrl + (noop ? '?noop' : '');
      if (!collision) await linkStyles(page, href, noop);
      const { snap, settled } = await measureSettled(page, href);
      const patchSha256 = sha256(css), loadedPatchSha256 = await response?.body().then(sha256, () => null) ?? null;
      const reason = collision ? `Reserved stylesheet URL collision: ${collision}` : unexpected.size ? `Unexpected replay request(s): ${[...unexpected].join(', ')}`
        : missing ? `Incomplete capture: unavailable ${missing.resourceType} ${missing.url}`
        : response?.url() !== href || !snap.patchIsFinalSheet || loadedPatchSha256 !== patchSha256 ? 'Patch link verification failed'
        : !snap.envLoaded ? 'Environment stylesheet unavailable' : !settled ? 'Layout did not settle' : !snap.animationsDisabled ? 'Animations or transitions active' : snap.scrollWidth < 0 ? 'Root scrolling element unavailable' : undefined;
      return { ...snap, status: reason ? 'unstable' : 'ok', reason, patchSha256, loadedPatchHref: response?.url() ?? null, loadedPatchSha256, archiveSha256: archive.archiveSha256,
        env: buildEnvRecord(browser, viewport, [...fonts].sort(), snap.animationsDisabled), unexpectedRequests: [...unexpected], blockedRequests: archive.blocked, ignoredRequests: [...ignored] };
    };
    const trial = await build(); response = undefined;
    return { trial, noopCycle: cycle && trial.status === 'ok' ? await build(true) : undefined };
  });
}
export const runFreshTrial = (archive: Archive, opts: { patchCss?: string; viewport?: Viewport; browser?: Browser } = {}) => withBrowser(opts.browser, async browser => (await replay(browser, archive, opts.patchCss ?? '', opts.viewport ?? DEFAULT_VIEWPORT, false)).trial);
export function compareSnapshots(a: Geometry, b: Geometry, tolerance = 0.1): string | null {
  if (a.scrollWidth !== b.scrollWidth || a.clientWidth !== b.clientWidth) return 'Root width drift';
  if (a.boxes.length !== b.boxes.length) return 'Structural count drift';
  for (const [i, box] of a.boxes.entries()) {
    const other = b.boxes[i]!; if (box.key !== other.key) return 'Structural identity drift';
    if (Math.max(...(['x', 'y', 'width', 'height'] as const).map(k => Math.abs(box[k] - other[k]))) > tolerance) return `Coordinate drift on ${box.key}`;
  }
  return null;
}
export const checkBaselineStability = (archive: Archive, opts: { viewport?: Viewport; browser?: Browser; tolerancePx?: number } = {}): Promise<StabilityResult> =>
  withBrowser(opts.browser, async browser => {
    const vp = opts.viewport ?? DEFAULT_VIEWPORT;
    const { trial: baseline, noopCycle } = await replay(browser, archive, '', vp, true);
    if (baseline.reason || noopCycle?.reason) return { status: 'unstable', reason: baseline.reason ?? noopCycle?.reason, baseline, noopCycle };
    const secondBaseline = await runFreshTrial(archive, { browser, viewport: vp });
    const reason = secondBaseline.reason ?? (noopCycle && compareSnapshots(baseline, noopCycle, opts.tolerancePx)) ?? compareSnapshots(baseline, secondBaseline, opts.tolerancePx);
    return { status: reason ? 'unstable' : 'stable', reason: reason ?? undefined, baseline, noopCycle, secondBaseline };
  });
