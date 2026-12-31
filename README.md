# Overhang

Diagnose horizontal CSS overflow on local pages and verify minimal repairs in headless Chromium.

See [CHARTER.md](./CHARTER.md) for the M1 scope, invariants, and delivery plan.

## Prerequisites

- **Node.js 22.x** (`engines.node: "22.x"`)
- **Playwright Chromium** (pinned exact Playwright version in `package.json`, CI reference image: `ubuntu-24.04`)

## Setup

```sh
npm ci
npx playwright install --with-deps chromium
```

## Commands

```sh
npm run typecheck
npm run lint
npm test
npm run demo
npm run verify:demo
npm run scorecard
```

Once full CLI replay is implemented (PR 6):

```sh
npm run overhang -- http://localhost:5173/settings --width 390
npm run overhang -- replay .overhang/demo/run.json
```

## Local-Only Boundary

Overhang captures only local files (via an ephemeral `127.0.0.1` server confined to the document directory) or validated loopback `http://` URLs (`127.0.0.1`, `[::1]`, or `localhost` resolving strictly to loopback). External resources, off-loopback redirects, credentials in URLs, page-authored JavaScript, service workers, WebSockets, and EventSource are rejected without fetching. All generated artifacts live under the gitignored `.overhang/` directory.

HTTP recordings retain their original origins, redirect responses, and captured replay headers. Offline replay serves archived bytes through a loopback proxy with no upstream connection. The runner requests uncompressed documents so it can append links to the original HTML bytes. Recordings made before this archive format need to be captured again.
