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
const cleanUrl = (u: string) => u.replace(/[\r\n\t]/g, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
const HEAD_TAGS = /^(?:html|head|base|basefont|bgsound|link|meta|noframes|noscript|script|style|template|title)$/, RAW_TAGS = /^(?:script|style|title|textarea|xmp|iframe|noembed|noframes)$/, URL_ATTRS = /^(?:href|src|data|action|poster|cite|formaction|xlink:href)$/;
const HTML_TOK = /<!-->|<!--->|<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![^>]*>|<\?[^>]*>|<\/([a-z][a-z0-9:-]*)[^>]*>|<([a-z][a-z0-9:-]*)(?=[\s/>])((?:=\s*"[^"]*"|=\s*'[^']*'|[^>=]+|=(?!\s*["']))*)>/gi;
export function scanHtml(html: string) {
  const urls: string[] = [], srcdocs: string[] = [], styles: string[] = [], foreign: string[] = [], tables: Array<'t' | 'c'> = [];
  let inBody = false, headClose: number | null = null, lastBodySheet: number | null = null, plaintext: number | null = null, tpl = 0, pendF = false, pendT = false, baseHref: string | undefined, pos = 0;
  const mark = (end: number) => { if (foreign.length) pendF = true; else if (tables.at(-1) === 't') pendT = true; else lastBodySheet = end; }, re = new RegExp(HTML_TOK.source, 'gi');
  for (let m: RegExpExecArray | null; (m = re.exec(html)); ) {
    if (!inBody && !tpl && /[^\s]/.test(html.slice(pos, m.index))) { inBody = true; headClose ??= pos + html.slice(pos, m.index).search(/[^\s]/); }
    pos = re.lastIndex;
    if (!m[1] && !m[2]) { const pi = m[0].slice(0, 16).toLowerCase() === '<?xml-stylesheet' ? /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[0]) : null; if (pi?.[1] || pi?.[2]) urls.push(decodeHtml(pi[1] ?? pi[2]!)); continue; }
    if (m[1]) {
      const tag = m[1].toLowerCase();
      if (tag === 'template') tpl = Math.max(0, tpl - 1);
      else if (!tpl) {
        if (tag === 'head' && !inBody) { inBody = true; headClose ??= m.index; }
        if (foreign.at(-1) === tag) { foreign.pop(); if (!foreign.length && pendF) { lastBodySheet = pos; pendF = false; } }
        if (tag === 'table') { const idx = tables.lastIndexOf('t'); if (idx !== -1) tables.length = idx; if (tables.at(-1) !== 't' && pendT) { lastBodySheet = pos; pendT = false; } }
        else if (/^(?:td|th|caption)$/.test(tag) && tables.at(-1) === 'c') tables.pop();
      }
      continue;
    }
    const tag = m[2]!.toLowerCase(), inner = m[3] ?? '', selfClosing = /\/\s*$/.test(inner), attrs = new Map<string, string>();
    for (const [, an, dq, sq, uq] of inner.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const k = an!.toLowerCase(); if (attrs.has(k)) continue;
      const v = decodeHtml(dq ?? sq ?? uq ?? ''), t = v.trim(); attrs.set(k, v);
      if (t && URL_ATTRS.test(k)) urls.push(t); else if (t && k === 'srcset') for (const s of t.matchAll(/(?:^|,)\s*(data:[^,\s]+,[^\s]*|\S+)/gi)) urls.push(s[1]!); else if (t && k === 'srcdoc' && tag === 'iframe') srcdocs.push(v); else if (t && k === 'style') styles.push(`x{${v}}`);
    }
    if (tag === 'meta' && attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh') { const r = /(?:^|;)\s*url\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(attrs.get('content') ?? ''); if (r) urls.push((r[1] ?? r[2] ?? r[3] ?? '').trim()); }
    if (tag === 'base' && baseHref === undefined && !tpl && !foreign.length && attrs.has('href')) baseHref = attrs.get('href');
    if (tag === 'plaintext' && !tpl) { if (!inBody) { inBody = true; headClose ??= m.index; } plaintext = m.index; break; }
    if (tag === 'template') { tpl++; continue; }
    if (!tpl) {
      if (!inBody && (tag === 'body' || !HEAD_TAGS.test(tag))) { inBody = true; headClose ??= m.index; }
      if (/^(?:svg|math)$/.test(tag) && !selfClosing) foreign.push(tag); else if (!foreign.length && tag === 'table') tables.push('t'); else if (!foreign.length && /^(?:td|th|caption)$/.test(tag) && tables.at(-1) === 't') tables.push('c');
      if (tag === 'link' && /\bstylesheet\b/i.test(attrs.get('rel') ?? '') && inBody) mark(pos);
    }
    if (RAW_TAGS.test(tag) && !(foreign.length && selfClosing)) {
      const cm = new RegExp(`</${tag}(?=[\\s/>]|$)`, 'i').exec(html.slice(pos)), cs = cm ? pos + cm.index : -1, gt = cs === -1 ? -1 : html.indexOf('>', cs + tag.length + 2), ce = gt === -1 ? html.length : gt + 1;
      if (tag === 'style' && !tpl) { styles.push(cs === -1 ? html.slice(pos) : html.slice(pos, cs)); if (inBody && cs !== -1) mark(ce); }
      re.lastIndex = pos = ce;
    }
  }
  if (!inBody && !tpl && /[^\s]/.test(html.slice(pos))) headClose ??= pos + html.slice(pos).search(/[^\s]/);
  return { injectPos: lastBodySheet ?? headClose ?? plaintext ?? html.length, baseHref, urls, srcdocs, styles };
}
export function extractCssUrls(css: string): string[] {
  const T = csstree.tokenTypes, urls: string[] = []; let ctx: '' | 'import' | 'fn' = '', fnDepth = 0;
  csstree.tokenize(css, (type, s, e) => {
    const raw = css.slice(s, e);
    if (type === T.Url) { urls.push(csstree.url.decode(raw)); if (ctx === 'import') ctx = ''; }
    else if (type === T.AtKeyword && !fnDepth) ctx = csstree.ident.decode(raw.slice(1)).toLowerCase() === 'import' ? 'import' : '';
    else if (type === T.Function) { if (fnDepth) fnDepth++; else if (/^(?:url|src|(?:-webkit-)?image-set)$/i.test(csstree.ident.decode(raw.slice(0, -1)))) { ctx = 'fn'; fnDepth = 1; } else if (ctx === 'import') ctx = ''; }
    else if (type === T.LeftParenthesis && fnDepth) fnDepth++; else if (type === T.RightParenthesis && fnDepth && --fnDepth === 0) ctx = '';
    else if (type === T.String && ctx) { urls.push(csstree.string.decode(raw)); if (ctx === 'import') ctx = ''; }
    else if (type !== T.WhiteSpace && type !== T.Comment && ctx === 'import') ctx = '';
  });
  return urls;
}
const SAFE_DATA_MIME = /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|font\/(?:woff2?|ttf|otf)|application\/(?:font-woff2?|x-font-(?:ttf|otf)|vnd\.ms-fontobject))$/, SAFE_CHARSET = /^(?:utf-?8|(?:us-)?ascii|latin1|iso-8859-1|windows-1252)$/i;
function decodeDataUrl(rawUrl: string): { unsafe: boolean; body?: Buffer } {
  const noHash = cleanUrl(rawUrl).slice(5).split('#', 1)[0] ?? '', comma = noHash.indexOf(',');
  if (comma === -1) return { unsafe: true };
  const [rawMime = '', ...params] = noHash.slice(0, comma).split(';').map(p => p.trim()), mime = (rawMime || 'text/plain').toLowerCase();
  if (params.some(p => { const m = /^charset\s*=\s*"?([^"]*)"?$/i.exec(p); return Boolean(m?.[1] && !SAFE_CHARSET.test(m[1].trim())); })) return { unsafe: true };
  if (SAFE_DATA_MIME.test(mime)) return { unsafe: false };
  const pct = Buffer.from(Buffer.from(noHash.slice(comma + 1), 'utf8').toString('latin1').replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');
  if (!params.some(p => p.toLowerCase() === 'base64')) return { unsafe: false, body: pct };
  const b64 = pct.toString('latin1').replace(/[\t\n\f\r ]/g, ''); return b64.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64) ? { unsafe: true } : { unsafe: false, body: Buffer.from(b64, 'base64') };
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
export function ambiguousSource(body: Buffer, depth = 0): boolean {
  if (depth > 4 || (body.length >= 2 && ((body[0] === 0xfe && body[1] === 0xff) || (body[0] === 0xff && body[1] === 0xfe)))) return true;
  const raw = body.toString('utf8'), cs = /@charset\s+["']([^"']+)["']/i.exec(raw)?.[1];
  if (hasAmbiguousAuthority(raw) || (cs && !SAFE_CHARSET.test(cs.trim()))) return true;
  const h = scanHtml(raw);
  return h.srcdocs.some(d => ambiguousSource(Buffer.from(d, 'utf8'), depth + 1)) || [...h.urls, ...extractCssUrls(raw), ...h.styles.flatMap(extractCssUrls)].some(u => { const c = cleanUrl(u); if (!/^data:/i.test(c)) return hasAmbiguousAuthority(c); const d = decodeDataUrl(c); return d.unsafe || Boolean(d.body && ambiguousSource(d.body, depth + 1)); });
}
export function findReservedRef(urls: string[], base: string, reserved: string[], depth = 0): string | undefined {
  if (depth > 4) return undefined;
  for (const raw of urls) {
    const clean = cleanUrl(raw); if (!clean) continue;
    if (/^data:/i.test(clean)) { const dec = decodeDataUrl(clean); if (dec.body) { const t = dec.body.toString('utf8'), h = scanHtml(t), hit = findReservedRef([...h.urls, ...extractCssUrls(t), ...h.styles.flatMap(extractCssUrls)], base, reserved, depth + 1); if (hit) return hit; } }
    else try { const u = new URL(clean, base); u.hash = ''; if (reserved.includes(u.href)) return u.href; } catch { /* ignore */ }
  }
}
export async function validateLoopbackUrl(raw: string, lookup: LookupFn = (h) => dns.lookup(h, { all: true })) {
  const host = /^http:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (!host || !loopback.test(host) || /[\r\n\t\0\\]/.test(raw) || !URL.canParse(raw)) throw new Error(`Rejected URL: ${raw}`);
  const url = new URL(raw), addresses = url.hostname === 'localhost' ? await lookup('localhost') : [url.hostname === '[::1]' ? { address: '::1', family: 6 } : { address: '127.0.0.1', family: 4 }];
  if (!addresses.length || !addresses.every(a => a.address === '127.0.0.1' || a.address === '::1')) throw new Error(`Off-loopback localhost: ${raw}`);
  return { url, addresses };
}
export function openConfinedFile(rootDir: string, rawPath: string): { ok: true; fd: number; filePath: string } | { ok: false; status: number } {
  if (/[\0\\]|%(?:00|2e|2f|5c)/i.test(rawPath)) return { ok: false, status: 403 };
  let dec: string, fd = -1; try { dec = decodeURIComponent(rawPath); } catch { return { ok: false, status: 400 }; }
  if (/[\0\\]/.test(dec) || dec.split('/').some(s => s === '..' || s === '.')) return { ok: false, status: 403 };
  try {
    const root = fs.realpathSync(rootDir), prefix = root.endsWith(path.sep) ? root : root + path.sep, real = fs.realpathSync(path.join(root, dec.replace(/^\/+/, '') || 'index.html'));
    if (!real.startsWith(prefix)) return { ok: false, status: 403 };
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd), post = fs.realpathSync(real), pst = fs.lstatSync(post);
    if (!st.isFile() || (process.platform === 'linux' && !fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(prefix)) || !post.startsWith(prefix) || pst.dev !== st.dev || pst.ino !== st.ino) { fs.closeSync(fd); return { ok: false, status: 403 }; }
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
