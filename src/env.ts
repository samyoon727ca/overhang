import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { OutgoingHttpHeaders } from 'node:http';
import * as csstree from 'css-tree';
export type Viewport = { width: number; height: number; dpr: number };
export type BlockedRequest = { url: string; resourceType: string; reason: string };
export type BoxSnap = { key: string; x: number; y: number; width: number; height: number };
export type Reply = { status: number; headers?: OutgoingHttpHeaders; body?: Buffer | string };
export type ArchiveEntry = Reply & { sha256: string; body: Buffer };
export type Archive = { entryPath: string; fragment: string; entryOrigin: string; entries: Record<string, ArchiveEntry>; archiveSha256: string; blocked: BlockedRequest[]; ignored: string[] };
export type EnvRecord = { chromiumVersion: string; chromiumRevision: string; platform: string; arch: string; nodeVersion: string; viewport: Viewport; reducedMotion: 'reduce'; javaScriptEnabled: false; serviceWorkers: 'block'; animationsDisabled: boolean; fonts: string[]; envHash: string };
export type TrialResult = { status: 'ok' | 'unstable'; reason?: string; scrollWidth: number; clientWidth: number; patchSha256: string; loadedPatchHref: string | null; loadedPatchSha256: string | null; patchIsFinalSheet: boolean; archiveSha256: string; env: EnvRecord; boxes: BoxSnap[]; unexpectedRequests: string[]; blockedRequests: BlockedRequest[]; ignoredRequests: string[] };
export type StabilityResult = { status: 'stable' | 'unstable'; reason?: string; baseline: TrialResult; noopCycle?: TrialResult; secondBaseline?: TrialResult };
export type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;
export const DEFAULT_VIEWPORT: Viewport = { width: 390, height: 844, dpr: 1 }, REPLAY_ORIGIN = 'http://overhang.localhost';
export const PATCH_PATH = '/__overhang_patch.css', ENV_PATH = '/__overhang_env.css', ENV_CSS = '*,*::before,*::after{transition-property:none!important;animation-name:none!important}';
const ignored = /^\/(?:favicon\.ico|@vite\/client|__vite_ping|@react-refresh|__webpack_hmr|_next\/webpack-hmr|__hmr|livereload(?:\.js)?|webpack-dev-server\/sockjs|sockjs-node\/(?:info|\d+\/[\w-]+\/(?:websocket|xhr|xhr_streaming|xhr_send))|browser-sync\/(?:browser-sync-client\.js|socket\.io\/?))$|\.[0-9a-f]+\.hot-update\.(?:json|js)$/;
export const isIgnoredRequest = (url: URL) => ignored.test(url.pathname), sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const redirectUrl = (next: string, from: URL): string => { if (/[\\\r\n\t]/.test(next)) throw new Error('Rejected redirect'); return next.startsWith('//') ? 'http:' + next : /^[a-z][a-z\d+.-]*:/i.test(next) ? next : new URL(next, from).href; };
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', sol: '/', bsol: '\\', period: '.', comma: ',', semi: ';', quest: '?', num: '#', commat: '@', equals: '=', percnt: '%', plus: '+', lowbar: '_', tab: '\t', newline: '\n' };
const decodeHtml = (s: string) => s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));?/gi, (m, d?: string, h?: string, n?: string) => d || h ? ((cp => cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\uFFFD')(parseInt(d ?? h!, d ? 10 : 16))) : m.endsWith(';') && n ? (NAMED[n.toLowerCase()] ?? m) : m);
const cleanUrl = (u: string) => u.replace(/[\r\n\t]/g, '').replace(/^[\u0000-\u0020]+/, '').trimEnd();
const HEAD_TAGS = /^(?:html|head|base|basefont|bgsound|link|meta|noframes|noscript|script|style|template|title)$/;
// Consume each attribute once, at the cursor. Only ASCII HTML whitespace terminates a bare value.
export function scanHtml(html: string) {
  const tags = /<!--(?:>|->|[\s\S]*?(?:--!?>|$))|<![^>]*>?|<(\/?)([a-z?][^ \t\r\n\f/>]*)/gi;
  const token = /[ \t\r\n\f]+|\/?>|\/|([^ \t\r\n\f/>][^ \t\r\n\f/=>]*)(?:[ \t\r\n\f]*=[ \t\r\n\f]*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^ \t\r\n\f>]*)))?/y;
  const urls: string[] = [], srcdocs: string[] = [], styles: string[] = [], containers: number[] = [];
  let headEnd: number | undefined, baseHref: string | undefined, lastSheet = 0, pos = 0, templates = 0, foreign = 0, styleStart = 0;
  for (let match, attr; (match = tags.exec(html)); ) {
    if (!templates && html.slice(pos, match.index).trim()) headEnd ??= pos;
    pos = tags.lastIndex;
    if (!match[2]) continue;
    const tag = match[2].toLowerCase(), attrs = new Map<string, string>();
    token.lastIndex = pos;
    while ((attr = token.exec(html)) && attr[0] !== '>' && attr[0] !== '/>')
      if (attr[1] && !attrs.has(attr[1].toLowerCase())) attrs.set(attr[1].toLowerCase(), decodeHtml(attr[2] ?? attr[3] ?? attr[4] ?? ''));
    if (!attr) break;
    tags.lastIndex = pos = token.lastIndex;
    if (tag === 'template') { templates = Math.max(0, templates + (match[1] ? -1 : 1)); continue; }
    if (!templates && (match[1] ? tag === 'head' : !HEAD_TAGS.test(tag))) headEnd ??= match.index;
    if (tag === 'svg' || tag === 'math') foreign = Math.max(0, foreign + (match[1] ? -1 : attr[0] === '/>' ? 0 : 1));
    if (!templates && /^(?:svg|math|table)$/.test(tag)) {
      if (!match[1] && attr[0] !== '/>') containers.push(pos);
      if (match[1] && (containers.pop() ?? Infinity) < lastSheet) lastSheet = pos;
    }
    if (foreign && tag === 'style' && match[1] && styleStart) styles.push(html.slice(styleStart, match.index));
    if (foreign && tag === 'style') styleStart = match[1] || attr[0] === '/>' ? 0 : pos;
    if (match[1]) continue;
    for (const [name, value] of attrs) {
      if (/^(?:href|src|data|action|poster|cite|formaction|xlink:href)$/.test(name)) urls.push(value);
      if (name === 'srcset') for (const item of value.matchAll(/(?:^|,)\s*(data:[^,\s]+,[^\s]*|\S+)/gi)) urls.push(item[1]!);
      if (name === 'srcdoc') srcdocs.push(value);
      if (name === 'style') styles.push(`x{${value}}`);
    }
    if (tag === 'meta' && attrs.get('http-equiv')?.toLowerCase() === 'refresh') urls.push((attrs.get('content') ?? '').replace(/^[^;,]*[;,]\s*(?:url\s*=\s*)?["']?/i, '').replace(/["']$/, ''));
    if (tag === 'base' && !templates) baseHref ??= attrs.get('href');
    if (!foreign && /^(?:script|style|title|textarea|xmp|iframe|noembed|noframes)$/.test(tag)) {
      const close = new RegExp(`</${tag}(?=[ \\t\\r\\n\\f/>])[^>]*>?`, 'i').exec(html.slice(pos));
      if (tag === 'style') styles.push(html.slice(pos, close ? pos + close.index : html.length));
      tags.lastIndex = pos = close ? pos + close.index + close[0].length : html.length;
    }
    if (!templates && (tag === 'style' || (tag === 'link' && /\bstylesheet\b/i.test(attrs.get('rel') ?? '')))) lastSheet = pos;
  }
  return { injectPos: Math.max(lastSheet, headEnd ?? (html.slice(pos).trim() ? pos : html.length)), baseHref, urls, srcdocs, styles };
}
// CSS strings can supply URLs through imports, functions or custom properties.
export function extractCssUrls(css: string): string[] {
  const urls: string[] = [], tokens = new Map([[csstree.tokenTypes.Url, csstree.url], [csstree.tokenTypes.String, csstree.string]]);
  csstree.tokenize(css, (type, s, e) => { if (tokens.has(type)) urls.push(tokens.get(type)!.decode(css.slice(s, e))); });
  return urls;
}
const BINARY_DATA = /^data:\s*(?:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|font\/(?:woff2?|ttf|otf)|application\/(?:font-woff2?|x-font-(?:ttf|otf)|vnd\.ms-fontobject))\s*[;,]/i;
const SAFE_CHARSET = /^(?:utf-?8|(?:us-)?ascii|latin1|iso-8859-1|windows-1252)$/i;
function decodeDataUrl(url: string): Buffer | undefined {
  const parts = /^data:([^,#]*),([^#]*)/i.exec(url);
  if (!parts || [...parts[1]!.matchAll(/;\s*charset\s*=\s*"?([^";]+)/gi)].some(m => !SAFE_CHARSET.test(m[1]!.trim()))) return;
  const bytes = Buffer.from(parts[2]!).toString('latin1').replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  if (!/;\s*base64\s*$/i.test(parts[1]!)) return Buffer.from(bytes, 'latin1');
  try { return Buffer.from(atob(bytes), 'latin1'); } catch { return; }
}
// The proxy sees canonical URLs. Refuse further loads if source could disguise a loopback authority.
const loopback = /^(?:\[::1\]|127\.0\.0\.1|localhost)(?::[1-9]\d{0,4})?$/i;
function hasAmbiguousAuthority(raw: string): boolean {
  const text = raw.replace(/[\r\n\t]|&(?:Tab|NewLine);|&#(?:0*(?:9|10|13)(?!\d)|x0*(?:9|a|d)(?![0-9a-f]));?|\\0*(?:9|a|d)(?![0-9a-f])\s?/gi, '');
  if (/\0|&(?:b?sol;|colon;|#(?:0*(?:47|58|92)(?!\d)|x0*(?:2f|3a|5c)(?![0-9a-f])))|\\0*(?:2f|5c)(?![0-9a-f])/i.test(text)) return true;
  for (const [, a, b, host] of text.matchAll(/(?:([/\\]{2,})|(?<![a-z\d+.-])https?:([/\\]*))([^/?#\s"'<>)]*)/gi))
    if ((a ?? b) !== '//' ? Boolean(host || (a ?? b ?? '').length >= 2) : Boolean(host && !loopback.test(host) && !/^(?:[\w-]+\.)*[a-z][a-z-]*(?::[1-9]\d{0,4})?$/i.test(host))) return true;
  return false;
}
export const ambiguousSource = (body: Buffer, css = !/^\s*</.test(body.toString())) => Boolean(inspectSource(body, css));
export function inspectSource(body: Buffer, css: boolean | 'data' | 'binary', base?: string, reserved?: string[], depth = 0): string | undefined {
  const text = body.toString(), charset = /@charset\s+["']([^"']+)["']/i.exec(text)?.[1];
  if (depth > 4 || [0xfffe, 0xfeff].includes((body[0]! << 8) | body[1]!) || (!reserved && css !== 'binary' && (hasAmbiguousAuthority(text) || (charset && !SAFE_CHARSET.test(charset.trim()))))) return 'unsafe';
  const source = !css || css === 'data' ? scanHtml(text) : undefined;
  if (source?.baseHref && URL.canParse(source.baseHref, base)) base = new URL(source.baseHref, base).href;
  // Quirks mode accepts stylesheets even with a missing or non-CSS data MIME.
  const urls = [...(source?.urls ?? []), ...(source?.styles.flatMap(extractCssUrls) ?? []), ...(css ? extractCssUrls(text) : [])];
  for (const url of urls.map(cleanUrl)) {
    if (/^data:/i.test(url)) {
      const data = decodeDataUrl(url);
      const hit = data ? inspectSource(data, BINARY_DATA.test(url) ? 'binary' : 'data', base, reserved, depth + 1) : 'unsafe';
      if (hit) return hit;
    } else if (!reserved && hasAmbiguousAuthority(url)) return 'unsafe';
    else if (reserved && URL.canParse(url, base) && reserved.includes(new URL(url, base).href.split('#')[0]!)) return url || base;
  }
  return source?.srcdocs.map(doc => inspectSource(Buffer.from(doc), false, base, reserved, depth + 1)).find(Boolean);
}
export async function validateLoopbackUrl(raw: string, lookup: LookupFn = (h) => dns.lookup(h, { all: true })) {
  const host = /^http:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (!host || !loopback.test(host) || /[\r\n\t\0\\]/.test(raw) || !URL.canParse(raw)) throw new Error(`Rejected URL: ${raw}`);
  const url = new URL(raw), addresses = url.hostname === 'localhost' ? await lookup('localhost') : [url.hostname === '[::1]' ? { address: '::1', family: 6 } : { address: '127.0.0.1', family: 4 }];
  if (!addresses.length || !addresses.every(a => a.address === '127.0.0.1' || a.address === '::1')) throw new Error(`Off-loopback localhost: ${raw}`);
  return { url, addresses };
}
export function openConfinedFile(root: string, rootFd: number, rawPath: string): { ok: true; fd: number; filePath: string } | { ok: false; status: number } {
  if (/[\0\\]|%(?:00|2e|2f|5c)/i.test(rawPath)) return { ok: false, status: 403 };
  let dec: string, fd = -1; try { dec = decodeURIComponent(rawPath); } catch { return { ok: false, status: 400 }; }
  if (/[\0\\]/.test(dec) || dec.split('/').some(s => s === '..' || s === '.')) return { ok: false, status: 403 };
  try {
    const pinned = fs.fstatSync(rootFd), sameRoot = (dir = fs.lstatSync(root)) => dir.dev === pinned.dev && dir.ino === pinned.ino;
    if (!sameRoot()) return { ok: false, status: 403 };
    const anchor = process.platform === 'linux' ? `/proc/self/fd/${rootFd}` : root;
    const prefix = root.endsWith(path.sep) ? root : root + path.sep, real = fs.realpathSync.native(path.join(anchor, dec.replace(/^\/+/, '') || 'index.html'));
    if (!real.startsWith(prefix)) return { ok: false, status: 403 };
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd), post = fs.realpathSync(real), pst = fs.lstatSync(path.join(anchor, path.relative(root, real)));
    if (!sameRoot() || !st.isFile() || (process.platform === 'linux' && !fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(prefix)) || !post.startsWith(prefix) || pst.dev !== st.dev || pst.ino !== st.ino) { fs.closeSync(fd); return { ok: false, status: 403 }; }
    return { ok: true, fd, filePath: real };
  } catch (err) { if (fd >= 0) fs.closeSync(fd); return { ok: false, status: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 403 }; }
}
type Manifest = Omit<Archive, 'entries'> & { entries: Record<string, Omit<ArchiveEntry, 'body'>> };
const digest = (a: Omit<Manifest, 'archiveSha256'>) => sha256(serialize({ ...a, archiveSha256: undefined }));
const serialize = (a: Partial<Manifest>, indent?: number): string => JSON.stringify(a, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).filter(k => k !== 'body').sort().map(k => [k, v[k]])) : v, indent);
export const sealArchive = (a: Omit<Archive, 'archiveSha256'>): Archive => ({ ...a, archiveSha256: digest(a) });
export function saveArchive(dir: string, a: Archive): void { fs.mkdirSync(dir, { recursive: true }); for (const { sha256: s, body } of Object.values(a.entries)) fs.writeFileSync(path.join(dir, `${s}.bin`), body); fs.writeFileSync(path.join(dir, 'manifest.json'), serialize(a, 2)); }
export function loadArchive(dir: string): Archive {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest & { archiveSha256: string };
  if (typeof raw.fragment !== 'string' || digest(raw) !== raw.archiveSha256) throw new Error('Archive digest mismatch');
  return { ...raw, entries: Object.fromEntries(Object.entries(raw.entries).map(([url, e]) => { if (!/^[0-9a-f]{64}$/.test(e.sha256)) throw new Error(`Invalid digest: ${url}`); const body = fs.readFileSync(path.join(dir, `${e.sha256}.bin`)); if (sha256(body) !== e.sha256) throw new Error(`Digest mismatch: ${url}`); return [url, { ...e, body }]; })) };
}
