import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'playwright';
import { captureTarget, launchIsolatedBrowser, startLocalStaticServer } from '../src/capture.js';
import { ambiguousSource, inspectSource, isIgnoredRequest, openConfinedFile, validateLoopbackUrl } from '../src/env.js';
import { runFreshTrial } from '../src/runner.js';

function rawHttpStatus(port: number, rawRequestPath: string, method = 'GET'): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`${method} ${rawRequestPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    sock.on('data', (chunk) => { data += chunk.toString('utf8'); });
    sock.on('end', () => {
      const m = /^HTTP\/1\.\d (\d{3})/.exec(data);
      resolve(m?.[1] ? Number(m[1]) : 0);
    });
    sock.on('error', reject);
  });
}

function embeddedSheets(css: string): Array<[string, string]> {
  const sheet = 'data:text/css;base64,' + Buffer.from(css).toString('base64');
  const nested = `@import "${sheet}";`;
  const link = `<link rel="stylesheet" href="${sheet}">`;
  return [
    ['quirks default MIME', `<link rel=stylesheet href="data:,${encodeURIComponent(nested)}">`],
    ['quirks text/plain', `<link rel=stylesheet href="data:text/plain;base64,${Buffer.from(nested).toString('base64')}">`],
    ['template SVG script', `<!doctype html><template><svg><script/></svg></template>${link}`],
    ['template SVG style', `<!doctype html><template><svg><style/></svg></template><link rel=stylesheet href=${sheet}>`],
    ['SVG title', `<!doctype html><svg><title>${link}</title></svg>`],
    ['unclosed SVG style', `<!doctype html><svg><style>${nested}`],
    ['nested SVG style', `<!doctype html><svg><style><style></style>${nested}</style></svg>`],
    ['SVG foreignObject style closing svg', `<!doctype html><svg><foreignObject><style>/*</svg>*/${nested}</style></foreignObject></svg>`],
    ['SVG p breakout style comment', `<!doctype html><svg><p><style>/*<!--*/</style>${link}`],
    ['MathML p breakout style comment', `<!doctype html><math><p><style>/*<!--*/</style>${link}`],
    ['SVG foreignObject style comment', `<!doctype html><svg><foreignObject><style>/*<!--*/</style>${link}</foreignObject></svg>`],
    ['SVG p breakout script comment', `<!doctype html><svg><p><script>/*<!--*/</script>${link}`],
    ['script double-escaped state', `<!doctype html><script><!--<script></script><title>--></script>${link}`],
    ['noscript link', `<!doctype html><noscript>${link}</noscript>`],
  ];
}

function shiftJisSheet(targetUrl: string, includeAtCharset = true): Buffer {
  return Buffer.concat([
    Buffer.from(`${includeAtCharset ? '@charset "shift_jis";' : ''}.a{content:"`, 'latin1'),
    Buffer.from([0x81, 0x5c]),
    Buffer.from(`";}body{background-image:url("${targetUrl}");}`, 'latin1'),
  ]);
}

describe('authority checks before browser URL normalization', () => {
  it('checks embedded imports in quirks mode and foreign content before rendering', () => {
    for (const [label, html] of embeddedSheets('@import "http://127.1:5173/secret.css";')) {
      expect(ambiguousSource(Buffer.from(html)), label).toBe(true);
    }
    const origin = 'http://localhost:5173', patch = origin + '/__overhang_patch.css';
    for (const [label, html] of embeddedSheets(`@import "${patch}";`)) {
      expect(ambiguousSource(Buffer.from(html)), label).toBe(false);
      expect(inspectSource(Buffer.from(html), false, origin, [patch]), label).toBe(patch);
    }
  });

  it('checks CSS imports and @charset even under a binary MIME or reserved scan and fails closed on malformed data', () => {
    const css = Buffer.from('@import "http://127.1:5173/secret.css";').toString('base64');
    const sjisPng = `data:image/png;base64,${shiftJisSheet('http://127.1:5173/secret.css').toString('base64')}`;
    const sjisReserved = `data:image/png;base64,${shiftJisSheet('http://localhost:5173/__overhang_patch.css').toString('base64')}`;
    for (const url of [`data:image/png;base64,${css}`, sjisPng, 'data:text/css;base64,!', 'data:text/plain']) {
      expect(ambiguousSource(Buffer.from(`<link rel=stylesheet href="${url}">`)), url).toBe(true);
    }
    expect(inspectSource(Buffer.from(`<link rel=stylesheet href="${sjisReserved}">`), false, 'http://localhost:5173', ['http://localhost:5173/__overhang_patch.css'])).toBe('unsafe');
    expect(ambiguousSource(Buffer.from('@charset "utf-8";body{margin:0}'), true)).toBe(false);
    expect(ambiguousSource(shiftJisSheet('http://127.1:5173/secret.css', false), true, 'text/css; charset=shift_jis')).toBe(true);
    expect(ambiguousSource(Buffer.from('<!doctype html><meta charset="shift_jis"><p>hi</p>'), false)).toBe(true);
    expect(ambiguousSource(Buffer.from('<!doctype html><meta http-equiv="content-type" content="text/html; charset=shift_jis"><p>hi</p>'), false)).toBe(true);
    expect(ambiguousSource(Buffer.from('<!doctype html><meta charset="utf-8"><p>hi</p>'), false)).toBe(false);
    expect(ambiguousSource(Buffer.from(`<?xml-stylesheet type="text/css" href="data:text/css;base64,${css}"?><root/>`), false, 'application/xml')).toBe(true);
  });

  it.each(['svg', 'math'])('inspects nested tags and closed styles in %s without skipping markup', tag => {
    const sheet = 'data:text/css;base64,' + Buffer.from('@import "http://127.1/secret.css";').toString('base64');
    expect(ambiguousSource(Buffer.from(`<${tag}><style>@import "${sheet}";</style></${tag}>`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<${tag} data-path=folder/><title><link rel=stylesheet href="${sheet}"></title></${tag}>`))).toBe(true);
  });

  it('bounds scanning of unfinished tags in HTML and CSS comments', () => {
    // A synchronous regexp hang prevents even Vitest timers from firing in the same process.
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { ambiguousSource, scanHtml } from './src/env.ts';
      const tag = '<link ' + 'x'.repeat(100000);
      console.log(ambiguousSource(Buffer.from('/* ' + tag + ' */'), true));
      console.log(ambiguousSource(Buffer.from(tag), false), scanHtml(tag).urls.length);
    `], { encoding: 'utf8', timeout: 3000 });
    expect(output.trim()).toBe('false\nfalse 0');
  });

  it.each([
    'http://127.1:5173',
    '//0177.0.0.1',
    'http://[0:0:0:0:0:0:0:1]',
    'http://%31%32%37.0.0.1',
    'http://@localhost',
    'http://user:pass@127.0.0.1',
    'http://127&#46;1',
    'http:&sol;&sol;127.1',
    'http&colon;//127.1',
    'http:/&#10;/127.1:5173',
    'http:/&NewLine;/127.1:5173',
    String.raw`http:/\a /127.1:5173`,
    'http:/127.1:5173',
    'http:127.1:5173',
    String.raw`http:\2f \2f 127.1`,
    String.raw`http:\\127.1`,
  ])('flags %s in HTML and CSS', authority => {
    expect(ambiguousSource(Buffer.from(`<link rel=stylesheet href="${authority}/style.css">`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`@import "${authority}/theme.css";`))).toBe(true);
  });

  it('allows ordinary local references through to the destination validator', () => {
    expect(ambiguousSource(Buffer.from(`<link href="//localhost:5100/styles.css">
      <link href="http://[::1]/styles.css"><img src="http://127.0.0.1/img.png"><p>&#100;</p>
      <style>.br::after{content:"\\a";}</style>`))).toBe(false);
  });

  it('decodes and validates embedded data: stylesheets, srcdoc, and CSS/HTML obfuscations recursively', () => {
    const evilCss = '@import "http://127.1:5173/evil.css";';
    const evilB64 = Buffer.from(evilCss).toString('base64');
    const nestedB64 = Buffer.from(`@import "data:text/css;base64,${evilB64}";`).toString('base64');
    const evilHtmlB64 = Buffer.from(`<link rel="stylesheet" href="http://127.1:5173/evil.css">`).toString('base64');
    const safeCssB64 = Buffer.from('body{margin:0}').toString('base64');

    expect(ambiguousSource(Buffer.from(`<link rel="stylesheet" href="data:text/css;base64,${evilB64}">`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<link rel=stylesheet data-note=a\u00a0href href="data:text/css;base64,${evilB64}">`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<p title=a'b><link rel="stylesheet" href="data:text/css;base64,${evilB64}"><p>it's</p>`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<link rel=stylesheet href=data:text/css;charset=utf-8;base64,${evilB64}>`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<link rel="stylesheet" href="data:text/css,@import%20%22http://127.1:5173/evil.css%22;">`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`@import "data:text/css;base64,${evilB64}";`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`@import url(data:text/css;base64,${evilB64});`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<link rel="stylesheet" href="&#100;ata:text/css;base64,${evilB64}">`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`@import "\\64 ata:text/css;base64,${evilB64}";`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<link rel="stylesheet" href="data:text/css;base64,${nestedB64}">`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<iframe src="data:text/html;base64,${evilHtmlB64}"></iframe>`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<iframe srcdoc="<link rel=stylesheet href='http://127&#38;#46;1:5173/evil.css'>"></iframe>`))).toBe(true);
    expect(ambiguousSource(Buffer.from(`<link rel="stylesheet" href="data:text/css;charset=utf-16be;base64,${safeCssB64}">`))).toBe(true);

    expect(ambiguousSource(Buffer.from(`<img src="data:image/png;base64,iVBORw0KGgo=">`))).toBe(false);
    expect(ambiguousSource(Buffer.from(`<link rel="stylesheet" href="data:text/css;base64,${safeCssB64}">`))).toBe(false);
    expect(ambiguousSource(Buffer.from(`<link rel="stylesheet" href="data:text/css,div{width:100%}">`))).toBe(false);
  });
});

describe('pinned document directory', () => {
  it.each(['directory', 'symlink'])('rejects a replacement %s even at the original absolute path', replacement => {
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-root-')));
    const root = path.join(parent, 'doc');
    fs.mkdirSync(root);
    const fd = fs.openSync(root, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      fs.renameSync(root, path.join(parent, 'original'));
      if (replacement === 'directory') fs.mkdirSync(root);
      else fs.symlinkSync(parent, root);
      fs.writeFileSync(path.join(root, 'index.html'), 'outside');
      expect(openConfinedFile(root, fd, '/')).toEqual({ ok: false, status: 403 });
    } finally {
      fs.closeSync(fd);
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('refuses to serve outside bytes after the root is swapped between HTTP requests', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-root-'));
    const root = path.join(parent, 'doc');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'index.html'), 'inside');
    fs.writeFileSync(path.join(parent, 'index.html'), 'outside');
    const server = await startLocalStaticServer(root);
    try {
      expect(await (await fetch(server.url)).text()).toBe('inside');
      fs.renameSync(root, path.join(parent, 'original'));
      fs.symlinkSync(parent, root);
      const response = await fetch(server.url);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe('');
    } finally {
      await server.close();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('local capture boundary and isolation (real Chromium, zero remote contact)', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchIsolatedBrowser();
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
  });

  const outbound: string[] = [];
  beforeEach(() => {
    outbound.length = 0;
    const connect = http.Agent.prototype.createConnection;
    vi.spyOn(http.Agent.prototype, 'createConnection').mockImplementation(function (this: http.Agent, ...args) {
      const options = args[0];
      const host = typeof options === 'object' && options && 'host' in options ? String(options.host) : '';
      if (!['127.0.0.1', '::1'].includes(host)) {
        outbound.push(host);
        throw new Error('Test transport refused non-loopback connection');
      }
      return Reflect.apply(connect, this, args);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    expect(outbound).toEqual([]);
  });

  it('rejects remote URLs, unsupported schemes, credentials, ambiguous hosts, and off-loopback DNS', async () => {
    const rejected = [
      'https://remote.invalid/',
      'http://remote.invalid/',
      'http://192.0.2.10/',
      'http://192.168.1.1/',
      'https://127.0.0.1:8080/',
      'file:///etc/passwd',
      'ftp://127.0.0.1/index.html',
      'javascript:alert(1)',
      'ws://127.0.0.1:8080/',
      'http://user:pass@127.0.0.1:8080/',
      'http://user@127.0.0.1:8080/',
      'http://@127.0.0.1:8080/',
      'http://127.0.0.1:80@remote.invalid/',
      'http://0x7f000001/',
      'http://2130706433/',
      'http://0177.0.0.1/',
      'http://127.1/',
      'http://127.0.0.2/',
      'http://0.0.0.0/',
      'http://[::]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://localhost./',
      'http://evil.localhost/',
      'http://127.0.0.1:0/',
      'http://127.0.0.1:99999/',
      'http://127.0.0.1/\r\nX-Injected: 1',
    ];
    for (const bad of rejected) {
      await expect(validateLoopbackUrl(bad), bad).rejects.toThrow();
      await expect(captureTarget(bad, { browser }), bad).rejects.toThrow();
    }

    await expect(
      validateLoopbackUrl('http://localhost:5173/', async () => [{ address: '192.0.2.10', family: 4 }]),
    ).rejects.toThrow(/Off-loopback/);
    await expect(
      validateLoopbackUrl('http://localhost:5173/', async () => [
        { address: '127.0.0.1', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ]),
    ).rejects.toThrow(/Off-loopback/);

    const okV4 = await validateLoopbackUrl('http://127.0.0.1:5173/settings');
    expect(okV4.addresses).toEqual([{ address: '127.0.0.1', family: 4 }]);
    const okV6 = await validateLoopbackUrl('http://[::1]:5173/settings');
    expect(okV6.addresses).toEqual([{ address: '::1', family: 6 }]);
    const okLocal = await validateLoopbackUrl('http://localhost:5173/settings', async () => [{ address: '127.0.0.1', family: 4 }]);
    expect(okLocal.addresses).toEqual([{ address: '127.0.0.1', family: 4 }]);
  });

  it('rejects path traversal, encoded traversal, symlink escapes, and non-GET on static server', async () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-trav-'));
    const root = path.join(outer, 'docroot');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(outer, 'secret.txt'), 'TOP_SECRET');
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><p>ok</p>');
    fs.symlinkSync(path.join(outer, 'secret.txt'), path.join(root, 'escape.txt'));

    const srv = await startLocalStaticServer(root);
    try {
      expect(await rawHttpStatus(srv.port, '/index.html')).toBe(200);
      expect(await rawHttpStatus(srv.port, '/../secret.txt')).toBe(403);
      expect(await rawHttpStatus(srv.port, '/%2e%2e/secret.txt')).toBe(403);
      expect(await rawHttpStatus(srv.port, '/%2E%2e%2fsecret.txt')).toBe(403);
      expect(await rawHttpStatus(srv.port, '/sub/../../secret.txt')).toBe(403);
      expect(await rawHttpStatus(srv.port, '/escape.txt')).toBe(403);
      expect(await rawHttpStatus(srv.port, '/index.html', 'POST')).toBe(405);
      expect(await rawHttpStatus(srv.port, '/missing.css')).toBe(404);
    } finally {
      await srv.close();
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });

  it('rejects off-loopback main-document redirects and blocks off-loopback subresource redirects without connecting', async () => {
    const hits: string[] = [];
    const srv = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/redir-remote') { res.writeHead(302, { location: 'https://remote.invalid/evil' }).end(); return; }
      if (req.url === '/redir-ambig') { res.writeHead(302, { location: ' http://0x7f000001/evil' }).end(); return; }
      if (req.url === '/redir-bslash') { res.writeHead(302, { location: '\\\\remote.invalid/evil' }).end(); return; }
      if (req.url === '/redir-cred') { res.writeHead(302, { location: 'http://user:pass@127.0.0.1/evil' }).end(); return; }
      if (req.url === '/redir-local') { res.writeHead(302, { location: '/page.html' }).end(); return; }
      if (req.url === '/redir-sub.css') { res.writeHead(302, { location: 'http://remote.invalid/off.css' }).end(); return; }
      if (req.url === '/page.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><link rel="stylesheet" href="/redir-sub.css"></head><body style="margin:0"><div style="width:200px">hi</div></body></html>');
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    try {
      await expect(captureTarget(`http://127.0.0.1:${port}/redir-remote`, { browser })).rejects.toThrow(/Rejected URL/);
      await expect(captureTarget(`http://127.0.0.1:${port}/redir-ambig`, { browser })).rejects.toThrow(/Rejected/);
      await expect(captureTarget(`http://127.0.0.1:${port}/redir-bslash`, { browser })).rejects.toThrow(/Rejected/);
      await expect(captureTarget(`http://127.0.0.1:${port}/redir-cred`, { browser })).rejects.toThrow(/Rejected/);

      const archive = await captureTarget(`http://127.0.0.1:${port}/redir-local`, { browser });
      expect(archive.entryPath).toBe('/page.html');
      expect(archive.blocked.some((b) => b.url.endsWith('/redir-sub.css'))).toBe(true);
    } finally {
      await new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
    }
  });

  it('blocks external stylesheets and fonts, disables page JS, and ignores favicon/HMR consistently across capture and replay', async () => {
    const serverHits: string[] = [];
    const srv = http.createServer((req, res) => {
      serverHits.push(req.url ?? '');
      if (req.url === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
          <html><head>
            <link rel="stylesheet" href="https://remote.invalid/blocked.css">
            <link rel="stylesheet" href="/@vite/client">
            <link rel="stylesheet" href="/__webpack_hmr">
            <link rel="stylesheet" href="/local.css">
            <link rel="stylesheet" href="/livereload-theme.css">
          </head><body>
            <img src="/favicon.ico?v=1" alt="">
            <div class="box">External font test</div>
            <script>document.documentElement.setAttribute('data-js-ran', '1'); document.querySelector('.box').style.width = '999px';</script>
          </body></html>`);
        return;
      }
      if (req.url === '/livereload-theme.css') {
        res.writeHead(200, { 'content-type': 'text/css' }).end('.box.box { width: 527px }');
        return;
      }
      if (req.url === '/local.css') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
        res.end(`@font-face { font-family: BlockedRemoteFont; src: url("http://remote.invalid/font.woff2") format("woff2"); }
          html, body { margin: 0; }
          .box { width: 390px; font-family: BlockedRemoteFont, sans-serif; }`);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    try {
      const archive = await captureTarget(`http://127.0.0.1:${port}/index.html`, { browser });
      // External stylesheet & font were blocked and recorded without fetching
      expect(archive.blocked.some((b) => b.url === 'https://remote.invalid/blocked.css')).toBe(true);
      expect(archive.blocked.some((b) => b.url === 'http://remote.invalid/font.woff2')).toBe(true);
      // Favicon and HMR endpoints were ignored and never even hit the local server
      expect(isIgnoredRequest(new URL('http://127.0.0.1/favicon.ico'))).toBe(true);
      expect(isIgnoredRequest(new URL('http://127.0.0.1/sockjs-node/info'))).toBe(true);
      expect(isIgnoredRequest(new URL('http://127.0.0.1/app.1234.hot-update.json'))).toBe(true);
      for (const path of ['/livereload-theme.css', '/browser-sync-layout.css', '/favicon.ico.css', '/@vite/client.css']) {
        expect(isIgnoredRequest(new URL(path, 'http://127.0.0.1'))).toBe(false);
      }
      expect(serverHits).toContain('/livereload-theme.css');
      expect(archive.ignored).toContain('/favicon.ico?v=1');
      expect(archive.ignored).toContain('/@vite/client');
      expect(archive.ignored).toContain('/__webpack_hmr');
      expect(serverHits).not.toContain('/favicon.ico?v=1');
      expect(serverHits).not.toContain('/@vite/client');
      expect(serverHits).not.toContain('/__webpack_hmr');

      // Replay with server closed confirms JS is disabled and favicon/HMR are still ignored (not unexpected)
      await new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
      const trial = await runFreshTrial(archive, { browser });
      expect(trial.status).toBe('unstable');
      expect(trial.reason).toMatch(/Incomplete capture/);
      expect(trial.scrollWidth).toBe(527); // script that would set 999px did NOT run!
      expect(trial.unexpectedRequests).toEqual([]);
      expect(trial.ignoredRequests).toContain('/favicon.ico?v=1');
      expect(trial.ignoredRequests).toContain('/@vite/client');
      expect(trial.ignoredRequests).toContain('/__webpack_hmr');
      expect(trial.blockedRequests.some((b) => b.url === 'https://remote.invalid/blocked.css')).toBe(true);
    } finally {
      await new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
    }
  });

  it('handles a disappearing file and outside-directory symlink swap between validation and open without serving outside bytes', async () => {
    const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-toctou-')));
    const root = path.join(outer, 'docroot');
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    const outsideSecret = path.join(outer, 'secret.css');
    const outsideSubSecret = path.join(outer, 'nested.css');
    fs.writeFileSync(outsideSecret, 'body{width:777px}/*OUTSIDE_SECRET*/');
    fs.writeFileSync(outsideSubSecret, 'body{width:888px}/*DIR_ESCAPE_SECRET*/');
    const css = path.join(root, 'missing.css');
    const subCss = path.join(sub, 'nested.css');
    const index = path.join(root, 'index.html');
    fs.writeFileSync(index, '<!doctype html><link rel=stylesheet href="missing.css"><div>test</div>');

    const realOpen = fs.openSync;
    try {
      // 1. Disappearing file right before openSync
      fs.writeFileSync(css, 'div{width:612px}');
      const vanishSpy = vi.spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
        if (p === css && fs.existsSync(css)) fs.unlinkSync(css);
        return realOpen(p, flags, mode);
      });
      try {
        const archive = await captureTarget(index, { browser });
        expect(archive.blocked).toContainEqual(expect.objectContaining({ url: archive.entryOrigin + '/missing.css', reason: 'HTTP 404' }));
        expect((await runFreshTrial(archive, { browser })).status).toBe('unstable');
      } finally { vanishSpy.mockRestore(); }

      // 2. Direct outside-directory symlink swap right before openSync
      fs.writeFileSync(css, 'div{width:612px}');
      const swapSpy = vi.spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
        if (p === css && !fs.lstatSync(css).isSymbolicLink()) {
          fs.unlinkSync(css);
          fs.symlinkSync(outsideSecret, css);
        }
        return realOpen(p, flags, mode);
      });
      try {
        const archive = await captureTarget(index, { browser });
        expect(archive.blocked).toContainEqual(expect.objectContaining({ url: archive.entryOrigin + '/missing.css', reason: 'HTTP 403' }));
        expect(archive.entries[archive.entryOrigin + '/missing.css']?.status).toBe(403);
        expect(archive.entries[archive.entryOrigin + '/missing.css']?.body.length).toBe(0);
        for (const entry of Object.values(archive.entries)) expect(entry.body.toString('utf8')).not.toContain('OUTSIDE_SECRET');
        const trial = await runFreshTrial(archive, { browser });
        expect(trial.status).toBe('unstable');
        expect(trial.scrollWidth).not.toBe(777);
      } finally { swapSpy.mockRestore(); }

      // 3. Intermediate directory replaced with symlink to outside directory right before openSync (and restored before post-check)
      fs.writeFileSync(index, '<!doctype html><link rel=stylesheet href="sub/nested.css"><div>test</div>');
      fs.writeFileSync(subCss, 'div{width:612px}');
      const backupSub = path.join(outer, 'sub-backup');
      let swappedSub = false;
      const realFstat = fs.fstatSync;
      const dirSwapSpy = vi.spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
        if (p === subCss && !swappedSub) {
          swappedSub = true;
          fs.renameSync(sub, backupSub);
          fs.symlinkSync(outer, sub);
        }
        return realOpen(p, flags, mode);
      });
      const restoreSpy = vi.spyOn(fs, 'fstatSync').mockImplementation((fd) => {
        const st = realFstat(fd);
        if (swappedSub && fs.lstatSync(sub).isSymbolicLink()) {
          fs.unlinkSync(sub);
          fs.renameSync(backupSub, sub);
        }
        return st;
      });
      try {
        const archive = await captureTarget(index, { browser });
        expect(archive.blocked).toContainEqual(expect.objectContaining({ url: archive.entryOrigin + '/sub/nested.css', reason: 'HTTP 403' }));
        expect(archive.entries[archive.entryOrigin + '/sub/nested.css']?.status).toBe(403);
        expect(archive.entries[archive.entryOrigin + '/sub/nested.css']?.body.length).toBe(0);
        for (const entry of Object.values(archive.entries)) expect(entry.body.toString('utf8')).not.toContain('DIR_ESCAPE_SECRET');
        const trial = await runFreshTrial(archive, { browser });
        expect(trial.status).toBe('unstable');
        expect(trial.scrollWidth).not.toBe(888);
      } finally { restoreSpy.mockRestore(); dirSwapSpy.mockRestore(); }
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });

  it.each(['http://127.1', '//2130706433', 'http://0x7f000001', 'http://127&#46;1', 'http:/&#10;/127.1', 'http://user:pass@127.0.0.1'])(
    'does not deliver a stylesheet request authored with %s to the normalized host', async authority => {
      const hits: string[] = [];
      const srv = http.createServer((req, res) => {
        hits.push(req.url!);
        const href = `${authority}:${(srv.address() as net.AddressInfo).port}/ambiguous.css`;
        if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><link rel=stylesheet href="${href}"><p>test`);
        res.writeHead(200, { 'content-type': 'text/css' }).end('p{width:612px}');
      });
      await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
      try {
        const archive = await captureTarget(`http://127.0.0.1:${(srv.address() as net.AddressInfo).port}/`, { browser });
        expect(hits).toEqual(['/']);
        if (!authority.includes('@')) expect(archive.blocked.some(b => b.url.endsWith('/ambiguous.css'))).toBe(true);
      } finally { await new Promise<void>(resolve => srv.close(() => resolve())); }
    },
  );

  it('validates CSS imports before Chromium can canonicalize their hosts', async () => {
    const hits: string[] = [];
    const srv = http.createServer((req, res) => {
      hits.push(req.url!);
      if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><link rel=stylesheet href="/style.css">');
      res.writeHead(200, { 'content-type': 'text/css' }).end(`@import "http:/\\a /127.1:${(srv.address() as net.AddressInfo).port}/nested.css";`);
    });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    try {
      const archive = await captureTarget(`http://127.0.0.1:${(srv.address() as net.AddressInfo).port}/`, { browser });
      expect(hits).toEqual(['/', '/style.css']);
      expect(archive.blocked.some(b => b.url.endsWith('/nested.css'))).toBe(true);
    } finally { await new Promise<void>(resolve => srv.close(() => resolve())); }
  });

  it('delivers zero requests to a synthetic loopback destination for ambiguous imports inside embedded data: stylesheets', async () => {
    const destHits: string[] = [];
    const dest = http.createServer((req, res) => {
      destHits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/css' }).end('body{width:612px}');
    });
    await new Promise<void>(resolve => dest.listen(0, '127.0.0.1', resolve));
    const destPort = (dest.address() as net.AddressInfo).port;
    const evilCss = `@import "http://127.1:${destPort}/secret.css";`;
    const evilB64 = Buffer.from(evilCss).toString('base64');
    const nestedB64 = Buffer.from(`@import "data:text/css;base64,${evilB64}";`).toString('base64');
    const sjisPngB64 = shiftJisSheet(`http://127.1:${destPort}/secret.css`).toString('base64');
    const xhtml = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title/><link rel="stylesheet" href="data:text/css;base64,${evilB64}"/></head><body>ok</body></html>`;
    const svgXml = `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><title/><link xmlns="http://www.w3.org/1999/xhtml" rel="stylesheet" href="data:text/css;base64,${evilB64}"/></foreignObject></svg>`;
    const cases: Array<[string, Record<string, { ct: string; body: string | Buffer }>]> = [
      ['base64 link stylesheet', { '/': { ct: 'text/html', body: `<!doctype html><link rel="stylesheet" href="data:text/css;base64,${evilB64}"><p>test</p>` } }],
      ['nonbreaking space in bare attribute', { '/': { ct: 'text/html; charset=utf-8', body: `<!doctype html><link rel=stylesheet data-note=a\u00a0href href="data:text/css;base64,${evilB64}"><p>test</p>` } }],
      ['percent-encoded link stylesheet', { '/': { ct: 'text/html', body: `<!doctype html><link rel="stylesheet" href="data:text/css,@import%20%22http://127.1:${destPort}/secret.css%22;"><p>test</p>` } }],
      ['external stylesheet importing data: stylesheet', {
        '/': { ct: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/style.css"><p>test</p>' },
        '/style.css': { ct: 'text/css', body: `@import "data:text/css;base64,${evilB64}";` },
      }],
      ['nested base64 data: stylesheet', { '/': { ct: 'text/html', body: `<!doctype html><link rel="stylesheet" href="data:text/css;base64,${nestedB64}"><p>test</p>` } }],
      ['quirks data:image/png shift_jis stylesheet', { '/': { ct: 'text/html', body: `<link rel=stylesheet href="data:image/png;base64,${sjisPngB64}"><body>hi` } }],
      ['HTTP content-type shift_jis stylesheet', {
        '/': { ct: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/style.css"><body>hi' },
        '/style.css': { ct: 'text/css; charset=shift_jis', body: shiftJisSheet(`http://127.1:${destPort}/secret.css`, false) },
      }],
      ['XHTML self-closing title before data: link', { '/': { ct: 'application/xhtml+xml', body: xhtml } }],
      ['SVG+XML foreignObject self-closing title', { '/': { ct: 'image/svg+xml', body: svgXml } }],
    ];
    for (const [label, body] of embeddedSheets(evilCss)) cases.push([label, { '/': { ct: 'text/html', body } }]);
    try {
      for (const [label, routes] of cases) {
        const srv = http.createServer((req, res) => {
          const hit = routes[req.url ?? '/'];
          if (!hit) return res.writeHead(404).end();
          res.writeHead(200, { 'content-type': hit.ct }).end(hit.body);
        });
        await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
        try {
          const archive = await captureTarget(`http://127.0.0.1:${(srv.address() as net.AddressInfo).port}/`, { browser });
          expect(destHits, label).toEqual([]);
          expect(archive.blocked.some(b => b.url === `http://127.0.0.1:${destPort}/secret.css`), label).toBe(true);
          expect((await runFreshTrial(archive, { browser })).status, label).toBe('unstable');
        } finally { await new Promise<void>(resolve => { srv.closeAllConnections?.(); srv.close(() => resolve()); }); }
      }
    } finally {
      await new Promise<void>(resolve => { dest.closeAllConnections?.(); dest.close(() => resolve()); });
    }
  }, 30_000);

  it('rejects HTTPS CONNECT without a TLS or direct connection to the destination', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-tunnel-'));
    let attempts = 0;
    const destination = net.createServer(socket => {
      attempts++;
      socket.destroy();
    });
    await new Promise<void>(resolve => destination.listen(0, '127.0.0.1', resolve));
    try {
      const href = `https://127.0.0.1:${(destination.address() as net.AddressInfo).port}/style.css`;
      const file = path.join(root, 'index.html');
      fs.writeFileSync(file, `<!doctype html><link rel=stylesheet href="${href}"><p>Content`);
      const archive = await captureTarget(file, { browser });
      expect(archive.blocked).toContainEqual(expect.objectContaining({ url: href, reason: expect.stringMatching(/TUNNEL_CONNECTION_FAILED/) }));
      expect((await runFreshTrial(archive, { browser })).status).toBe('unstable');
      expect(attempts).toBe(0);
    } finally {
      await new Promise<void>(resolve => destination.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('archives styles and fonts under development server directories and reports missing replay assets', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overhang-hmr-'));
    const files = {
      '/browser-sync/layout.css': 'body{margin:0} div{width:600px}',
      '/webpack-dev-server/grid.css': 'div{padding-right:12px;font-family:Fixture} @font-face{font-family:Fixture;src:url("/sockjs-node/font.woff2")}',
      '/sockjs-node/font.woff2': 'synthetic font bytes',
    };
    try {
      for (const [name, data] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), data);
      }
      const html = path.join(root, 'index.html');
      fs.writeFileSync(html, `<!doctype html><link rel=stylesheet href="/browser-sync/layout.css">
        <link rel=stylesheet href="/webpack-dev-server/grid.css"><div>Content</div>`);
      const archive = await captureTarget(html, { browser });
      const trial = await runFreshTrial(archive, { browser });
      expect(trial.scrollWidth).toBe(612);
      for (const [name, data] of Object.entries(files)) {
        const url = archive.entryOrigin + name;
        expect(archive.entries[url]?.body.toString()).toBe(data);
        expect(archive.ignored).not.toContain(name);
        expect(trial.ignoredRequests).not.toContain(name);
        const entries = { ...archive.entries };
        delete entries[url];
        const missing = await runFreshTrial({ ...archive, entries }, { browser });
        expect(missing.status).toBe('unstable');
        expect(missing.unexpectedRequests).toContain(url);
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 15_000);

  it('accepts validated localhost loopback URLs and captures end-to-end', async () => {
    const srv = await startLocalStaticServer('fixtures/demo-settings');
    try {
      const archive = await captureTarget(`http://localhost:${srv.port}/index.html`, { browser });
      expect(archive.entryPath).toBe('/index.html');
      expect(archive.entries[archive.entryOrigin + '/styles.css']).toBeDefined();
      const trial = await runFreshTrial(archive, { browser });
      expect(trial.status).toBe('ok');
      expect(trial.scrollWidth).toBe(612);
    } finally {
      await srv.close();
    }
  });
});
