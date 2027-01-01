import { chromium, type Browser, type Page, type Response } from 'playwright';
import { withBrowser, withRoutedPage } from './capture.js';
import { DEFAULT_VIEWPORT, ENV_CSS, ENV_PATH, extractCssUrls, findReservedRef, isIgnoredRequest, PATCH_PATH, scanHtml, sha256, type Archive, type BoxSnap, type EnvRecord, type StabilityResult, type TrialResult, type Viewport } from './env.js';
type Geometry = Pick<TrialResult, 'scrollWidth' | 'clientWidth' | 'boxes'>;
export function buildEnvRecord(browser: Browser, viewport: Viewport, fonts: string[], animationsDisabled = true): EnvRecord {
  const chromiumRevision = /chromium-(\d+)/.exec(chromium.executablePath())?.[1] ?? browser.version();
  const base = { chromiumVersion: browser.version(), chromiumRevision, platform: process.platform, arch: process.arch, nodeVersion: process.version, viewport, reducedMotion: 'reduce' as const, javaScriptEnabled: false as const, serviceWorkers: 'block' as const, animationsDisabled, fonts };
  return { ...base, envHash: sha256(JSON.stringify(base)) };
}
const readSnap = (page: Page, patch: string, reserved: string[], checkNav: boolean, stripEnvCss?: string) => page.evaluate(async ({ patch, env, reserved, checkNav, stripEnvCss }) => {
  if (stripEnvCss) { const s = new CSSStyleSheet(); s.replaceSync(stripEnvCss); document.adoptedStyleSheets = [...document.adoptedStyleSheets, s]; for (const el of document.querySelectorAll('link')) if (el.href === env || el.href === patch) el.remove(); }
  await document.fonts.ready; document.body?.getBoundingClientRect();
  const boxes: BoxSnap[] = [], stack: Array<[Element, string]> = [[document.documentElement, 'html[0]']];
  let animationsDisabled = !document.getAnimations().length && !document.querySelector('svg animate,svg animateTransform,svg animateMotion,svg set'), envLinks = 0, patchLinks = 0, extraReserved = false;
  while (stack.length) {
    const [el, key] = stack.pop()!;
    for (const pseudo of [undefined, '::before', '::after'] as const) { const s = getComputedStyle(el, pseudo); if ((!pseudo || s.content !== 'none') && ((s.animationName !== 'none' && /[1-9]/.test(s.animationDuration + s.animationDelay)) || (s.transitionProperty !== 'none' && /[1-9]/.test(s.transitionDuration + s.transitionDelay)))) animationsDisabled = false; }
    const r = el.getBoundingClientRect(), children: Array<[Element, string]> = []; boxes.push({ key, x: r.x, y: r.y, width: r.width, height: r.height });
    for (let i = 0, idx = 0; i < el.childNodes.length; i++) { const n = el.childNodes[i]!; if (n instanceof HTMLLinkElement && (n.href === env || n.href === patch)) continue; if (n instanceof Element) children.push([n, `${key}/${n.localName}[${idx}]`]); idx++; }
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  for (const el of document.querySelectorAll('link')) { const u = el.href.split('#', 1)[0] ?? ''; if (u === env) envLinks++; else if (u === patch) patchLinks++; else if (reserved.includes(u)) extraReserved = true; }
  const sheets = Array.from(document.styleSheets), ss: CSSStyleSheet[] = [...sheets];
  while (ss.length) { const sh = ss.pop()!; try { for (const rule of sh.cssRules) if (rule instanceof CSSImportRule) { if (reserved.includes((rule.styleSheet?.href ?? new URL(rule.href, sh.href ?? location.href).href).split('#', 1)[0] ?? '')) extraReserved = true; if (rule.styleSheet) ss.push(rule.styleSheet); } } catch { /* cross-origin */ } }
  const root = document.scrollingElement, last = sheets.at(-1), nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined, pe = performance.getEntriesByType('resource').find(e => e.name === patch) as PerformanceResourceTiming | undefined;
  return { scrollWidth: root?.scrollWidth ?? -1, clientWidth: root?.clientWidth ?? -1, boxes, fontsReady: document.fonts.status === 'loaded', animationsDisabled, patchIsFinalSheet: last?.ownerNode instanceof HTMLLinkElement && last.href === patch, envLoaded: sheets.some(s => s.ownerNode instanceof HTMLLinkElement && s.href === env), reservedClean: !extraReserved && envLinks === 1 && patchLinks === 1, linkedBeforeLoad: !checkNav || Boolean(nav && pe && nav.loadEventStart > 0 && pe.startTime < nav.loadEventStart && pe.responseEnd <= nav.loadEventEnd) };
}, { patch, env: new URL(ENV_PATH, patch).href, reserved, checkNav, stripEnvCss });
async function measureSettled(page: Page, patch: string, reserved: string[], checkNav: boolean) {
  let snap = await readSnap(page, patch, reserved, checkNav);
  for (let samples = 0; samples < 4; samples++) {
    await new Promise(resolve => setTimeout(resolve, 25)); await page.screenshot({ clip: { x: 0, y: 0, width: 1, height: 1 } });
    const next = await readSnap(page, patch, reserved, checkNav);
    if (snap.fontsReady && next.fontsReady && !compareSnapshots(snap, next, 0)) return { snap: next, settled: true };
    snap = next;
  }
  return { snap, settled: false };
}
async function replacePatchLink(page: Page, prev: string, next: string) {
  await page.evaluate(({ prev, next }) => { const cur = Array.from(document.querySelectorAll('link')).filter(el => el.href === prev).at(-1), link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: next }); if (cur) cur.replaceWith(link); else (document.head ?? document.documentElement).append(link); }, { prev, next });
  for (let i = 0; i < 30; i++, await new Promise(resolve => setTimeout(resolve, 25))) if (await page.evaluate(url => Array.from(document.styleSheets).some(s => s.href === url), next)) return;
}
async function replay(browser: Browser, archive: Archive, css: string, viewport: Viewport, cycle: boolean) {
  const entryUrl = archive.entryOrigin + archive.entryPath, envUrl = archive.entryOrigin + ENV_PATH, patchUrl = archive.entryOrigin + PATCH_PATH, noopUrl = patchUrl + '?noop';
  const known = new Set(archive.blocked.map(b => b.url)), missing = archive.blocked[0], reserved = [patchUrl, noopUrl, envUrl];
  const checkEntry = (raw: string, entry: Archive['entries'][string], dest?: string) => {
    const ct = String(entry.headers?.['content-type'] ?? ''), loc = entry.headers?.location, text = entry.body.toString('utf8');
    let hit = typeof loc === 'string' ? findReservedRef([loc], raw, reserved) : undefined;
    if (!hit && (dest === 'style' || /css/i.test(ct) || raw.endsWith('.css'))) hit = findReservedRef(extractCssUrls(text), raw, reserved);
    else if (!hit && (raw === entryUrl || /html|xml|svg/i.test(ct))) {
      const h = scanHtml(text); let base = raw; if (h.baseHref) try { base = new URL(h.baseHref, raw).href; } catch { /* ignore */ }
      hit = findReservedRef([...h.urls, ...h.styles.flatMap(extractCssUrls)], base, reserved);
      for (const doc of h.srcdocs) { const sh = scanHtml(doc); hit ??= findReservedRef([...sh.urls, ...sh.styles.flatMap(extractCssUrls)], raw, reserved, 1); }
    }
    return hit;
  };
  let collision = reserved.find(url => url in archive.entries || known.has(url)), inNoop = false, navDone = false, currentPatch = patchUrl, loadedDuringNav = false, response: Response | undefined;
  for (const url of Object.keys(archive.entries)) { const entry = Object.getOwnPropertyDescriptor(archive.entries, url)?.value as Archive['entries'][string] | undefined; if (entry) collision ??= checkEntry(url, entry); }
  const unexpected = new Set<string>(), served = new Set<string>(), ignored: string[] = [], fonts = new Set<string>();
  return withRoutedPage(browser, viewport, async (raw, _signal, dest) => {
    const url = new URL(raw), same = url.origin === archive.entryOrigin;
    if (!collision && dest === 'style' && !served.has(raw) && (inNoop ? raw === noopUrl : raw === envUrl || raw === patchUrl)) { served.add(raw); return { status: 200, headers: { 'content-type': 'text/css' }, body: raw === envUrl ? ENV_CSS : css }; }
    if (raw !== entryUrl && same && isIgnoredRequest(url)) { ignored.push(url.pathname + url.search); return { status: 204 }; }
    if (raw in archive.entries) {
      const entry = archive.entries[raw]!; collision ??= checkEntry(raw, entry, dest);
      if (!collision && raw === entryUrl && dest === 'document') {
        const html = entry.body.toString('utf8'), { injectPos } = scanHtml(html), links = `<link rel="stylesheet" href="${envUrl}" /><link rel="stylesheet" href="${patchUrl}" />`;
        const headers = Object.fromEntries(Object.entries(entry.headers ?? {}).filter(([k]) => k.toLowerCase() !== 'content-length'));
        return { ...entry, headers, body: Buffer.from(html.slice(0, injectPos) + links + html.slice(injectPos), 'utf8') };
      }
      return entry;
    }
    if (!known.has(raw)) unexpected.add(raw);
  }, async page => {
    page.on('response', res => { if (!collision && res.url() === currentPatch) { response = res; if (!inNoop) loadedDuringNav = !navDone; } else if (res.ok() && res.request().resourceType() === 'font') fonts.add(res.url()); });
    page.on('requestfailed', req => { const u = new URL(req.url()); if (!known.has(req.url()) && !(u.origin === archive.entryOrigin && (isIgnoredRequest(u) || (!collision && reserved.includes(req.url()))))) unexpected.add(req.url()); });
    await page.goto(entryUrl + archive.fragment, { timeout: 8000 }); navDone = true;
    const build = async (noop = false): Promise<TrialResult> => {
      const href = noop ? noopUrl : patchUrl, { snap, settled } = await measureSettled(page, href, reserved, !noop);
      const patchSha256 = sha256(css), loadedPatchSha256 = await response?.body().then(sha256, () => null) ?? null;
      const reason = unexpected.size ? `Unexpected replay request(s): ${[...unexpected].join(', ')}` : collision ? `Reserved stylesheet URL collision: ${collision}` : missing ? `Incomplete capture: unavailable ${missing.resourceType} ${missing.url}`
        : response?.url() !== href || !snap.patchIsFinalSheet || !snap.reservedClean || (!noop && (!loadedDuringNav || !snap.linkedBeforeLoad)) || loadedPatchSha256 !== patchSha256 ? 'Patch link verification failed'
        : !snap.envLoaded ? 'Environment stylesheet unavailable' : !settled ? 'Layout did not settle' : !snap.animationsDisabled ? 'Animations or transitions active' : snap.scrollWidth < 0 ? 'Root scrolling element unavailable' : undefined;
      return { ...snap, status: reason ? 'unstable' : 'ok', reason, patchSha256, loadedPatchHref: response?.url() ?? null, loadedPatchSha256, archiveSha256: archive.archiveSha256, env: buildEnvRecord(browser, viewport, [...fonts].sort(), snap.animationsDisabled), unexpectedRequests: [...unexpected], blockedRequests: archive.blocked, ignoredRequests: [...ignored] };
    };
    let trial = await build(), noopCycle: TrialResult | undefined;
    if (cycle && trial.status === 'ok') { inNoop = true; currentPatch = noopUrl; response = undefined; await replacePatchLink(page, patchUrl, noopUrl); noopCycle = await build(true); }
    if (!css && trial.status === 'ok') { const drift = compareSnapshots(trial, await readSnap(page, currentPatch, reserved, false, ENV_CSS), 0.1); if (drift) { trial = { ...trial, status: 'unstable', reason: `Instrumentation altered layout: ${drift}` }; noopCycle = undefined; } }
    return { trial, noopCycle };
  });
}
export const runFreshTrial = (archive: Archive, opts: { patchCss?: string; viewport?: Viewport; browser?: Browser } = {}) => withBrowser(opts.browser, async browser => (await replay(browser, archive, opts.patchCss ?? '', opts.viewport ?? DEFAULT_VIEWPORT, false)).trial);
export function compareSnapshots(a: Geometry, b: Geometry, tolerance = 0.1): string | null {
  if (a.scrollWidth !== b.scrollWidth || a.clientWidth !== b.clientWidth) return 'Root width drift';
  if (a.boxes.length !== b.boxes.length) return 'Structural count drift';
  for (const [i, box] of a.boxes.entries()) { const other = b.boxes[i]!; if (box.key !== other.key) return 'Structural identity drift'; if (Math.max(...(['x', 'y', 'width', 'height'] as const).map(k => Math.abs(box[k] - other[k]))) > tolerance) return `Coordinate drift on ${box.key}`; }
  return null;
}
export const checkBaselineStability = (archive: Archive, opts: { viewport?: Viewport; browser?: Browser; tolerancePx?: number } = {}): Promise<StabilityResult> =>
  withBrowser(opts.browser, async browser => {
    const vp = opts.viewport ?? DEFAULT_VIEWPORT, { trial: baseline, noopCycle } = await replay(browser, archive, '', vp, true);
    if (baseline.reason || noopCycle?.reason) return { status: 'unstable', reason: baseline.reason ?? noopCycle?.reason, baseline, noopCycle };
    const secondBaseline = await runFreshTrial(archive, { browser, viewport: vp }), reason = secondBaseline.reason ?? (noopCycle && compareSnapshots(baseline, noopCycle, opts.tolerancePx)) ?? compareSnapshots(baseline, secondBaseline, opts.tolerancePx);
    return { status: reason ? 'unstable' : 'stable', reason: reason ?? undefined, baseline, noopCycle, secondBaseline };
  });
