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

HTTP recordings retain their original origins, final navigation fragments, redirect responses, and replay headers. Capture requests uncompressed responses and checks HTML and CSS before Chromium can normalize ambiguous host spellings. This check is conservative. Suspicious authority syntax can block later resource loads even when it occurs in text or comments.

Offline replay serves archived bytes through a loopback proxy with no upstream connection. Chromium parses the original document before the runner appends environment and patch stylesheet links to `<head>` (or to the root element when `<body>` already contains stylesheets, preserving `<body>` children and final cascade order). A reserved URL collision, a patch that is not the final stylesheet, or unsuppressed motion makes the trial unstable. Recapture recordings made before this archive format.
