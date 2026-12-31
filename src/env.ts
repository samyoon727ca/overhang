import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { OutgoingHttpHeaders } from 'node:http';

export type Viewport = { width: number; height: number; dpr: number };
export type BlockedRequest = { url: string; resourceType: string; reason: string };
export type BoxSnap = { key: string; x: number; y: number; width: number; height: number };
export type Reply = { status: number; headers?: OutgoingHttpHeaders; body?: Buffer | string };
export type ArchiveEntry = Reply & { sha256: string; body: Buffer };
export type Archive = { entryPath: string; entryOrigin: string; entries: Record<string, ArchiveEntry>; archiveSha256: string; blocked: BlockedRequest[]; ignored: string[] };
export type EnvRecord = { chromiumVersion: string; chromiumRevision: string; platform: string; arch: string; nodeVersion: string; viewport: Viewport; reducedMotion: 'reduce'; javaScriptEnabled: false; serviceWorkers: 'block'; animationsDisabled: true; fonts: string[]; envHash: string };
export type TrialResult = { status: 'ok' | 'unstable'; reason?: string; scrollWidth: number; clientWidth: number; patchSha256: string; loadedPatchHref: string | null; loadedPatchSha256: string | null; patchIsFinalSheet: boolean; archiveSha256: string; env: EnvRecord; boxes: BoxSnap[]; unexpectedRequests: string[]; blockedRequests: BlockedRequest[]; ignoredRequests: string[] };
export type StabilityResult = { status: 'stable' | 'unstable'; reason?: string; baseline: TrialResult; noopCycle?: TrialResult; secondBaseline?: TrialResult };
export type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

export const DEFAULT_VIEWPORT: Viewport = { width: 390, height: 844, dpr: 1 };
export const REPLAY_ORIGIN = 'http://overhang.localhost';
export const PATCH_PATH = '/__overhang_patch.css';
export const ENV_PATH = '/__overhang_env.css';
export const ENV_CSS = '*,*::before,*::after{transition-property:none!important;animation-name:none!important}';
const ignored = /^\/(?:favicon\.ico|@vite\/client|__vite_ping|@react-refresh|__webpack_hmr|_next\/webpack-hmr|__hmr|livereload(?:\.js)?)$|^\/(?:webpack-dev-server|sockjs-node|browser-sync)(?:\/|$)|\.[0-9a-f]+\.hot-update\.(?:json|js)$/;
export const isIgnoredRequest = (url: URL) => ignored.test(url.pathname);
export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const injectPatchLink = (html: Buffer): Buffer =>
  Buffer.concat([html, Buffer.from(`<link rel="stylesheet" href="${ENV_PATH}"><link rel="stylesheet" href="${PATCH_PATH}">`)]);
export function redirectUrl(next: string, from: URL): string {
  if (/[\\\r\n\t]/.test(next)) throw new Error('Rejected redirect');
  return next.startsWith('//') ? 'http:' + next : /^[a-z][a-z\d+.-]*:/i.test(next) ? next : new URL(next, from).href;
}
export async function validateLoopbackUrl(raw: string, lookup: LookupFn = (h) => dns.lookup(h, { all: true })) {
  const hm = !/[\r\n\t\0\\]/.test(raw) && /^http:\/\/(\[::1\]|127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?(?:[/?#]|$)/i.exec(raw);
  if (!hm || !hm[1] || (hm[2] && Number(hm[2]) > 65535)) throw new Error(`Rejected URL: ${raw}`);
  const url = new URL(raw);
  const addresses = url.hostname === 'localhost' ? await lookup('localhost')
    : [url.hostname === '[::1]' ? { address: '::1', family: 6 } : { address: '127.0.0.1', family: 4 }];
  if (!addresses.length || !addresses.every(a => a.address === '127.0.0.1' || a.address === '::1')) throw new Error(`Off-loopback localhost: ${raw}`);
  return { url, addresses };
}
export function confinePath(rootDir: string, rawPath: string): { ok: true; filePath: string } | { ok: false; status: number } {
  if (/[\0\\]|%(?:00|2e|2f|5c)/i.test(rawPath)) return { ok: false, status: 403 };
  let dec: string; try { dec = decodeURIComponent(rawPath); } catch { return { ok: false, status: 400 }; }
  if (/[\0\\]/.test(dec) || dec.split('/').some((s) => s === '..' || s === '.')) return { ok: false, status: 403 };
  const candidate = path.join(rootDir, dec.replace(/^\/+/, '') || 'index.html');
  try { const filePath = fs.realpathSync(candidate); return filePath.startsWith(path.join(rootDir, path.sep)) && fs.statSync(filePath).isFile() ? { ok: true, filePath } : { ok: false, status: 403 }; } catch { return { ok: false, status: 404 }; }
}
type Manifest = Omit<Archive, 'entries'> & { entries: Record<string, Omit<ArchiveEntry, 'body'>> };
const digest = (archive: Omit<Manifest, 'archiveSha256'>) => sha256(serialize({ ...archive, archiveSha256: undefined }));
const serialize = (archive: Partial<Manifest>, indent?: number): string => JSON.stringify(archive, (_, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).filter(k => k !== 'body').sort().map(k => [k, value[k]])) : value, indent);
export const sealArchive = (archive: Omit<Archive, 'archiveSha256'>): Archive => ({ ...archive, archiveSha256: digest(archive) });
export function saveArchive(dir: string, archive: Archive): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const { sha256, body } of Object.values(archive.entries)) fs.writeFileSync(path.join(dir, `${sha256}.bin`), body);
  fs.writeFileSync(path.join(dir, 'manifest.json'), serialize(archive, 2));
}
export function loadArchive(dir: string): Archive {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest & { archiveSha256: string };
  if (digest(raw) !== raw.archiveSha256) throw new Error('Archive digest mismatch');
  const entries = Object.fromEntries(Object.entries(raw.entries).map(([url, entry]) => {
    if (!/^[0-9a-f]{64}$/.test(entry.sha256)) throw new Error(`Invalid digest: ${url}`);
    const body = fs.readFileSync(path.join(dir, `${entry.sha256}.bin`));
    if (sha256(body) !== entry.sha256) throw new Error(`Digest mismatch: ${url}`);
    return [url, { ...entry, body }];
  }));
  return { ...raw, entries };
}
