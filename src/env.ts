import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';

export type Viewport = { width: number; height: number; dpr: number };
export type BlockedRequest = { url: string; resourceType: string; reason: string };
export type BoxSnap = { key: string; x: number; y: number; width: number; height: number };
export type ArchiveEntry = { key: string; url: string; status: number; contentType: string; sha256: string; body: Buffer; csp?: string };
export type Archive = { entryPath: string; entryOrigin: string; entries: Record<string, ArchiveEntry>; manifest: Record<string, string>; archiveSha256: string; blocked: BlockedRequest[]; ignored: string[] };
export type EnvRecord = { chromiumVersion: string; chromiumRevision: string; platform: string; arch: string; nodeVersion: string; viewport: Viewport; reducedMotion: 'reduce'; javaScriptEnabled: false; serviceWorkers: 'block'; animationsDisabled: true; fonts: string[]; envHash: string };
export type TrialResult = { status: 'ok' | 'unstable'; reason?: string; scrollWidth: number; clientWidth: number; patchSha256: string; loadedPatchHref: string | null; loadedPatchSha256: string | null; patchIsFinalSheet: boolean; archiveSha256: string; env: EnvRecord; boxes: BoxSnap[]; unexpectedRequests: string[]; blockedRequests: BlockedRequest[]; ignoredRequests: string[] };
export type StabilityResult = { status: 'stable' | 'unstable'; reason?: string; baseline: TrialResult; noopCycle?: TrialResult; secondBaseline?: TrialResult };
export type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

export const DEFAULT_VIEWPORT: Viewport = { width: 390, height: 844, dpr: 1 };
export const REPLAY_ORIGIN = 'http://127.0.0.1';
export const PATCH_PATH = '/__overhang_patch.css';
const IGNORED_RE = /^\/(favicon\.ico|@vite\/client|__vite_ping|@react-refresh|__webpack_hmr|webpack-dev-server|sockjs-node(\/|$)|_next\/webpack-hmr|__hmr|livereload|browser-sync)|\.hot-update\.(json|js)$/;
const ENV_STYLE = '<style data-overhang-env>*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;animation-duration:0s!important;animation-delay:0s!important;}</style>';
export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const isIgnoredRequest = (url: URL): boolean => IGNORED_RE.test(url.pathname);

export async function validateLoopbackUrl(raw: string, lookup: LookupFn = (h) => dns.lookup(h, { all: true })) {
  const m = !/[\r\n\0]/.test(raw) ? /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]+)(?:[/?#]|$)/.exec(raw) : null;
  const hm = m?.[1]?.toLowerCase() === 'http' && m[2] && !m[2].includes('@') && !/[\s\\]/.test(m[2]) ? /^(\[::1\]|127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?$/i.exec(m[2]) : null;
  if (!hm?.[1] || (hm[2] && Number(hm[2]) > 65535)) throw new Error(`Rejected URL: ${raw}`);
  const url = new URL(raw);
  if (url.protocol !== 'http:' || url.username || url.password) throw new Error(`Rejected URL: ${raw}`);
  const host = hm[1].toLowerCase();
  if (host === '127.0.0.1' || host === '[::1]') return { url, addresses: [{ address: host === '127.0.0.1' ? '127.0.0.1' : '::1', family: host === '127.0.0.1' ? 4 : 6 }] };
  const addrs = await lookup('localhost');
  if (!addrs.length || !addrs.every((a) => a.address === '127.0.0.1' || a.address === '::1')) throw new Error(`Off-loopback localhost: ${raw}`);
  return { url, addresses: addrs };
}
export function confinePath(rootDir: string, rawPath: string): { ok: true; filePath: string } | { ok: false; status: number } {
  if (/[\0\\]|%(?:00|2e|2f|5c)/i.test(rawPath)) return { ok: false, status: 403 };
  let dec: string; try { dec = decodeURIComponent(rawPath); } catch { return { ok: false, status: 400 }; }
  if (/[\0\\]/.test(dec) || dec.split('/').some((s) => s === '..' || s === '.')) return { ok: false, status: 403 };
  const root = fs.realpathSync(rootDir); const cand = path.resolve(root, dec.replace(/^\/+/, '') || 'index.html');
  if (cand !== root && !cand.startsWith(root + path.sep)) return { ok: false, status: 403 };
  let real: string; try { real = fs.realpathSync(cand); } catch { return { ok: false, status: 404 }; }
  return (real === root || real.startsWith(root + path.sep)) && fs.statSync(real).isFile() ? { ok: true, filePath: real } : { ok: false, status: 403 };
}
export function injectPatchLink(html: string, href = PATCH_PATH, disableAnimations = true): string {
  const base = disableAnimations ? (/<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, `$&${ENV_STYLE}`) : `${ENV_STYLE}${html}`) : html;
  const tag = `<link rel="stylesheet" href="${href}">`; const hi = base.search(/<\/head>/i);
  if (hi !== -1 && !/<style\b|rel=["']?stylesheet/i.test(base.slice(hi))) return `${base.slice(0, hi)}${tag}${base.slice(hi)}`;
  const bi = base.search(/<\/body>/i); return bi !== -1 ? `${base.slice(0, bi)}${tag}${base.slice(bi)}` : `${base}${tag}`;
}
export const archiveDigest = (entryPath: string, entries: Record<string, Pick<ArchiveEntry, 'status' | 'contentType' | 'sha256'>>): string =>
  sha256(JSON.stringify([entryPath, Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)).map(([k, e]) => [k, e.status, e.contentType, e.sha256])]));
export function saveArchive(dir: string, archive: Archive): void {
  fs.mkdirSync(dir, { recursive: true });
  const entries = Object.fromEntries(Object.entries(archive.entries).map(([k, { body, ...r }]) => { fs.writeFileSync(path.join(dir, `${r.sha256}.bin`), body); return [k, r]; }));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...archive, entries }, null, 2));
}
export function loadArchive(dir: string): Archive {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Omit<Archive, 'entries'> & { entries: Record<string, Omit<ArchiveEntry, 'body'>> };
  const entries = Object.fromEntries(Object.entries(raw.entries).map(([k, m]) => {
    if (!/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error(`Invalid digest: ${k}`);
    const body = fs.readFileSync(path.join(dir, `${m.sha256}.bin`));
    if (sha256(body) !== m.sha256 || raw.manifest[k] !== m.sha256) throw new Error(`Digest mismatch: ${k}`);
    return [k, { ...m, body }];
  }));
  if (archiveDigest(raw.entryPath, entries) !== raw.archiveSha256) throw new Error('Archive digest mismatch');
  return { ...raw, entries };
}
