# Overhang

## A switchboard for sideways scroll

Point Overhang at a supported local page that scrolls sideways. It identifies the CSS constraints responsible, tests combinations of changes and exports the smallest verified repairs it finds. Each conclusion links to browser measurements that can be replayed.

This charter defines the project's scope and evidence requirements. Changing a hard invariant or non-goal requires a dedicated PR that explains the change.

## Who it helps

Frontend engineers, design-system maintainers and full-stack developers debugging a narrow layout inside an unfamiliar component tree.

## The first minute

From a clean clone with the documented Node version installed, run

```sh
npm ci
npx playwright install --with-deps chromium
npm run demo
```

The demo diagnoses the bundled settings page at 390 CSS px. It writes a local HTML switchboard and prints its path. It opens a browser only when explicitly requested with `--open` in an interactive desktop session.

The target report is

```text
Overhang   390 × 844   DPR 1   Chromium
Root width 612px   excess 222px
Also overflowing   .banner   448px

CAUSE 1   together   grid track minimum + card automatic minimum
CAUSE 2   alone      banner width
Reference   all three edits enabled   390px

REPLAY                               ROOT WIDTH
original                                612px
track minimum removed                   448px
banner constrained                      612px
track and banner constrained            390px

REPAIR A   VERIFIED   inclusion-minimal   patch-a.css
.cards  { grid-template-columns: minmax(0, 1fr); }
.banner { max-width: 100%; }

REPAIR B   VERIFIED   inclusion-minimal   patch-b.css
.card   { min-width: 0; }
.banner { max-width: 100%; }

Code line   last character reachable
Save        label visible and control hittable
Search      8/8 states measured   8/8 states freshly verified
```

The switchboard has one switch per edit. Every position displays its measured width, branch extents and evidence status. Switching the track edit exposes the banner as the remaining overflow. Switching the banner edit alone leaves the root width unchanged. Switching both makes the page fit.

Inspect a supported local page with

```sh
npm run overhang -- http://localhost:5173/settings --width 390
```

A local HTML file is also accepted.

## Why this project exists

Browser overflow badges and tools such as [overflow-finder-extension](https://github.com/IsItGreg/overflow-finder-extension) locate suspicious boxes. Assertion libraries such as [layout-guards](https://github.com/stavares843/layout-guards) detect layout failures. ReDeCheck, MFix and [ReDeFix](https://github.com/TasmiaZerin1128/ReDeFix) provide related research on detection and repair.

Overhang combines experimentally isolated constraints, alternative minimal repairs, content-preservation evidence and a switchboard that exposes the entire measured state space. Subset enumeration and screenshot comparison are established techniques. The project's contribution is the workflow and its auditable evidence.

## Definitions

- **Overflow** occurs when the root scrolling element's `scrollWidth` exceeds its `clientWidth` by more than 1 CSS px. A page fits otherwise.
- **Edit** means one canonical, rule-level sizing intervention from the supported vocabulary.
- **State** means a set of enabled edit IDs. The empty set is the original page.
- **Warm trial** measures a state on a previously loaded page. A **fresh trial** loads a new isolated browser context with the compiled patch linked from the start.
- **Frontier** records the rightmost exposed extent of each overflowing branch after accounting for existing scroll containers and clipping ancestors. It guides discovery and explains measurements.
- **Reference** means a named freshly measured fitting state. Prefer all edits enabled. Otherwise choose a fitting state with maximum cardinality, breaking ties by canonical edit order.
- **Cause** means a nonempty subset of reference edits whose restoration to original values produces overflow, while restoring every proper subset still fits. Causes describe root geometry relative to the printed reference.
- **Repair** means a state with verified cascade application, fresh fit and a passing reachability verdict.
- **Inclusion-minimal repair** means every proper subset conclusively fails the repair predicate. It need not have the smallest cardinality among all repairs.

All claims are relative to the supported intervention set, captured document, Chromium build, viewport and device scale factor.

## M1 architecture

Use strict TypeScript, Playwright, a pinned Chromium revision and small modules with explicit evidence records. The processing order is capture, discover, compile, measure, verify and report.

### 1. Capture and isolation

M1 supports deterministic, script-independent HTML with ordinary light DOM, horizontal left-to-right layout, local stylesheets and local fonts. The root must expose horizontal overflow normally.

- Accept local files served from an ephemeral loopback server or HTTP URLs on explicitly validated loopback hosts. Bind the file server to loopback and confine paths to the selected document directory.
- Validate every redirect and resource destination before connecting. Resolve accepted localhost requests to a loopback address. Reject credentials in URLs, unsupported schemes and ambiguous host forms.
- Reject external resources without fetching them. There is no remote asset exception. Record blocked requests and abstain if missing resources could affect the analysis.
- Disable page-authored JavaScript and service workers. Block WebSockets, EventSource and speculative external loads. Ignore development-server hot-reload traffic and favicon requests consistently during capture and replay.
- Capture the document and permitted resource bytes into a local archive. Replay from that archive with network access denied. An unexpected layout-affecting request makes the run `unstable`.
- Record Chromium revision, platform, viewport, DPR, font assets, environment settings and archive digest. Use desktop Chromium at the requested width, fixed height, DPR 1 and reduced motion. Disable transitions and animations consistently and wait for fonts and layout to settle.
- Measure two fresh baselines and a no-op stylesheet cycle. Require identical root widths, inventory identities and settled box coordinates within 0.1 CSS px. Persistent disagreement produces `unstable`.

Pages requiring application execution, authenticated sessions or unsupported dynamic behavior return `unknown` with the reason. M1 makes claims only about the captured static rendering.

### 2. Discover a bounded vocabulary

Walk exposed branches and their sizing ancestors. Record the relevant authored declarations and computed values. Existing horizontal scrollers are identified by computed `overflow-x: auto` or `scroll`, including containers with no baseline scroll range. Preserve their contents and exclude their intrinsic text width from text-repair discovery.

| Supported condition | Candidate intervention |
|---|---|
| Explicit flexible grid track with automatic minimum | Replace its minimum with zero using `minmax` |
| Automatic minimum on a grid or flex item | `min-width: 0` |
| Fixed or intrinsic block width exceeding its container | `max-width: 100%` when no stricter maximum is lost |
| Fixed minimum width | `min-width: min(<length>, 100%)` |
| Content-box sizing with horizontal padding or borders | `box-sizing: border-box` |
| Unbreakable ordinary text outside an existing scroller | `overflow-wrap: anywhere` |
| Explicit nowrap on ordinary text | `white-space: normal` |
| Nonshrinking flex item or nonwrapping flex row | `flex-shrink: 1` or `flex-wrap: wrap` |
| Negative physical inline margin | Set the affected `margin-left` or `margin-right` longhand to zero |

`docs/vocabulary.md` defines applicability, exclusions, canonical ordering and edit identity before implementation of the tracer and oracle.

M1 accepts explicit grid track lists and fixed integer `repeat(N, ...)` expansions composed of supported track tokens. It accepts literal CSS values and simple custom-property references that resolve unambiguously to one supported value on every group member. Leave complex expressions, nested substitutions, named grid lines, auto-repeat, subgrid and grid shorthands unsupported.

Trace again with discovered candidates enabled to expose masked branches. Stop on a stable or repeated candidate set, after eight passes, or as soon as more than eight candidates are known. Log the stopping condition. Unsupported sizing mechanisms, unresolved relevant declarations and incomplete discovery prevent a complete diagnosis.

Transforms and positioning as overflow causes, vertical writing, RTL and root clipping return `unknown` with measurements. An unsupported paint condition encountered during verification produces `inconclusive`.

### 3. Compile the patch that will be shipped

Canonical edit identity consists of the winning declaration for the edited property, the affected member set, the intervention kind and any track index. For initial values, use the structural element class or tag and the parent formatting-context rule. Unrelated modifiers and declarations do not split a group.

Use deterministic structural DOM paths from `documentElement`, including text-node child indices, as `NodeKey` values. Validate node type and content identity across loads. Browser-internal IDs are transient.

Reuse an authored selector when it matches exactly the intended members. Otherwise generate and label a selector for that set. Record the original value, replacement, members, selector origin and priority.

Compile each state from the original declarations in canonical order. Merge edits affecting different tracks of one grid declaration into a single value. Emit physical margin longhands. Reject conflicting or ambiguous compositions.

Use a final ordinary stylesheet link in the captured document for both warm and fresh measurements. Warm trials replace its contents through the controlled local loader. Fresh trials link the exact exported bytes before layout measurement. The empty state uses an empty patch.

Verify matching membership, cascade precedence and the resulting computed or resolved value for each enabled edit. Increase selector specificity or use a documented `!important` fallback when necessary. If the patch cannot win, or CSP prevents loading, record `inexpressible` and abstain from affected claims. Never bypass page CSP to certify a repair.

After compilation, toggle each edit on and off. Repeat the settled baseline checks after undo and between warm states. Transient observer activity is immaterial when the settled state is identical. Any persistent drift stops the run as `unstable`.

### 4. Measure and certify

For up to eight candidates, enumerate every state in canonical bitmask order. Measure at most 256 distinct warm states. Discovery and restoration probes are recorded separately within a total limit of 512 warm measurements.

For more than eight candidates, return `unknown`, list the candidates and frontier observations, and explain the limit. M1 does not attempt a bounded repair search.

Allow at most 64 distinct fresh state trials, cached by state and environment. The second baseline stability load is a separately reported fixed validation load. Any repeated verification outside the normal search is separately identified in CI accounting.

Prioritize the baseline, reference and evidence needed for causes, then fitting states in increasing cardinality and canonical order. Schedule the subsets needed by each repair claim. Give immediate supersets of a conclusively unreachable fit priority among pending repair candidates. Continue considering supersets of inconclusive fits. A failed fit-only candidate never eliminates another state from consideration.

A warm/fresh geometry disagreement invalidates the affected evidence and stops certification as `unstable`.

- A cause requires fresh trials for the reference and every restoration subset.
- A repair requires a fresh trial of the exact exported patch, verified cascade, fit and passing reachability.
- Inclusion-minimality requires fresh conclusive failure of every proper subset. Overflow or verified content loss counts as failure. Missing evidence and inconclusive reachability do not.
- A verified repair without sufficient subset evidence is labeled `minimality unproven`.
- Record measured fitting states with overflowing supersets to expose non-monotonic behavior.

Report discovery status, warm coverage, fresh coverage and claim completeness separately. Exhaustive warm measurement does not establish exhaustive certification. Missing trials remain visibly unmeasured or uncertified.

### 5. Verify reachability

The verification question is whether content readable or operable before the repair remains accessible afterward under the supported rendering conditions.

**Baseline inventory**

Record non-whitespace text by structural text-node key and grapheme offsets, including button and link labels. Record supported controls and their accessible hit regions separately. Include content accessible by scrolling at baseline. Preserve text identity across wrapping. Exclude whitespace collapsed by normal layout and document each exclusion.

**Geometry and real scrolling**

Compute fragment bounds and ancestor clips. Inspect `display`, `visibility`, opacity, overflow, ellipsis, line clamping, clipping and masking. Establish which existing scroll containers can expose each fragment. Greedily select actual scroll positions covering the inventory, with a maximum of 64 stops per page.

Disable smooth scrolling and scroll snapping during geometry probes, request instant movement and read back settled offsets. Verify that a reachability witness also exists under the page's native scroll constraints, or abstain. Recompute geometry and overlaps at each stop, including sticky and fixed overlays. Restore scroll positions afterward.

Content may move from root scrolling to a preexisting nested scroller. A patch may never introduce a new scroller.

**Paint and interaction**

At each selected stop, batch visible text ranges into one CSS Custom Highlight and capture two contrasting highlight renders. Evaluate the resulting ink difference by grapheme cluster or supported glyph run. Every inventoried visible text run participates. There is no paint-order prefilter.

Derive the minimum usable ink signal and acceptance bands from pinned Ubuntu calibration fixtures covering fractional movement, rewrapping, punctuation, ordinary ligatures and partial occlusion. Commit the measurements and thresholds together. Zero-signal, ambiguous, overlapping or unsupported glyph samples are inconclusive unless independent evidence establishes content loss. Never divide by a zero baseline or treat a missing sample as a pass.

Require control labels to pass the text checks and controls to expose a visible point with a successful hit test on the control or its descendant. A transparent-to-pointer overlay can still fail the paint check. Explicitly proven clipping, hiding or irreversible covering fails verification.

M1 supports ordinary text and simple text-labeled controls. Replaced media requiring resized image comparison, native controls with inaccessible internal paint, shadow trees, frames and complex paint effects return `inconclusive` when relevant. These cases receive no preservation claim.

A reachability verdict is `pass`, `fail` or `inconclusive`, with per-item witnesses and reasons. Ambiguity takes precedence over success.

### 6. Evidence and output

Write all artifacts beneath a gitignored `.overhang/` directory. The demo uses `.overhang/demo/`.

| Artifact | Contents |
|---|---|
| `run.json` | Versioned environment, archive reference, baseline inventory, candidates, trials, evidence and derived claims |
| `recording/` | Captured local resource bytes and digest manifest |
| `patch-*.css` | Canonically compiled verified patches with environment headers |
| `index.html` | Self-contained switchboard with measured states and evidence links |
| `screenshots/` | Baseline, selected verified repairs and representative replay witnesses |

Each trial records its ID, ordered state, mode, environment hash, archive SHA-256, patch SHA-256, root dimensions, branch extents, cascade result, reachability result or explicit unchecked status, and any error or instability reason. Each claim cites its supporting fresh trial IDs.

The report embeds at most eight representative state screenshots. All measured widths and frontier data remain interactive. Unmeasured states have no fabricated values or screenshots.

Claim derivation is a pure function of the evidence in `run.json`. Canonical serialization reproduces the same claims byte-for-byte without launching a browser. Exclude timestamps and durations from canonical claim data.

`npm run overhang -- replay .overhang/demo/run.json` checks archive and patch digests, reconstructs fresh trials behind the claims from recorded bytes, and compares the evidence under the recorded environment. Missing artifacts, incompatible environments or changed verdicts fail replay explicitly.

Escape page-derived text and serialize report data safely. The report contains no external requests or executable page content.

## Hard invariants

1. Every cause, repair and minimality claim cites sufficient fresh evidence.
2. Certified CSS is byte-identical to the exported patch. An independently linked copy must reproduce the exact root width and reachability verdict.
3. Parse and validate the complete patch against the typed vocabulary. No hiding, clipping, removal, containment, arbitrary CSS or new scrolling mechanism is permitted.
4. Verify preservation independently of the vocabulary filter. A permitted sizing change can still destroy access to content.
5. Every enabled intervention must win the cascade. Same-property changes must compose deterministically.
6. Undo restores the settled baseline or the run stops as unstable.
7. Inconclusive evidence cannot certify a repair or establish conclusive subset failure.
8. A fitting state that loses content cannot prune its supersets.
9. Search boundaries, skipped edits, trial budgets and incomplete evidence remain visible in every report.
10. Claims apply only to the recorded rendering environment and rule-level intervention set.
11. Runtime access is strictly local. No telemetry, uploads, external assets or remote-site testing. Recordings, reports and screenshots remain private local artifacts.
12. Public repository content, examples and CI artifacts use synthetic fixtures and generic tooling only. Never publish findings or captured content from a user's pages.

## Non-goals

- Scanning live sites or analyzing systems outside the permitted local environment.
- General CSS linting, visual redesign, accessibility certification or arbitrary layout repair.
- Generating patches with a language model.
- Editing application sources automatically.
- Hosted services, accounts, telemetry or public collections of analysis results.
- Security research findings, personal employment information, restricted information or unrelated offensive tooling.

## Milestone 1 Verification & Demo Contract

M1 is complete only when the following contract passes from a clean clone on Ubuntu CI with no secrets, external application services or manual intervention. Dependency and browser installation are the only network-dependent setup steps. All analysis and verification run locally with external network access denied.

### Reference environment and commands

Pin Node 22, the exact Playwright package and Chromium revision, dependency lockfile and Ubuntu 24.04 CI image. Record the rendering environment in the scorecard. Commit a deterministic local font when needed, including its redistribution license.

```sh
npm ci
npx playwright install --with-deps chromium
npm run typecheck
npm run lint
npm test
npm run demo
npm run overhang -- replay .overhang/demo/run.json
npm run verify:demo
npm run scorecard
```

`npm run demo` is the single runnable M1 demonstration. It must complete headlessly without opening a GUI, waiting for user input or leaving a server running. The verifier and scorecard exit nonzero on any contract violation.

### The reference fixture

The bundled settings page uses a zero-margin body, an explicit 390 × 844 CSS-pixel viewport, a single `1fr` grid column, a grid card with its automatic minimum, a preexisting horizontal code scroller, a 612px explicitly sized intrinsic content box, a separate 448px banner and a text-labeled Save button. The last code character is positioned at the end of the content box. Exact widths come from CSS sizing rather than system-font metrics.

The fixture yields exactly three interventions in canonical order.

| ID | Intervention |
|---|---|
| T | `.cards { grid-template-columns: minmax(0, 1fr); }` |
| C | `.card { min-width: 0; }` |
| B | `.banner { max-width: 100%; }` |

The complete expected state table is

| Enabled edits | Root width in CSS px | Fit |
|---|---:|---|
| None | 612 | No |
| T | 448 | No |
| C | 448 | No |
| B | 612 | No |
| T + C | 448 | No |
| T + B | 390 | Yes |
| C + B | 390 | Yes |
| T + C + B | 390 | Yes |

All eight states must agree across warm and fresh measurements. The required four-state presentation sequence is exactly **612 → 448 → 612 → 390**, using the original, T, B and T+B states in that order.

Against reference T+C+B, the oracle and tool must identify precisely the joint restoration of T and C and the independent restoration of B. The only inclusion-minimal repairs are T+B and C+B.

Both exported patches must preserve the last code character through the original nested scroller and leave the Save label visible and button hittable. The banner remains visible. No extra wrapping edit may be generated for the code line.

### Real-path acceptance tests

Run all browser-dependent checks in actual pinned Chromium. Never stub browser layout, network replay, CSS cascade, scrolling, paint or hit testing.

1. **Clean execution.** Run the documented commands in a fresh checkout. Assert expected files, deterministic claims, clean process exit and no tracked analysis artifacts.
2. **Independent patch loading.** For each certified patch, create a clean copy of the original fixture, append a conventional final stylesheet link to the exported file and navigate normally in a separate context. Require zero CSS-pixel width difference and identical reachability verdicts. Verify the loaded stylesheet digest.
3. **Switchboard interaction.** Open the generated report offline in Chromium, toggle every demo combination, and compare displayed widths, frontier values and evidence status with `run.json`. Exercise an incomplete report and confirm missing measurements remain visibly absent.
4. **Replay integrity.** Replay with the capture server stopped and external access denied. Corrupt a copied archive entry and a copied patch separately. Both attempts must fail before accepting the affected claims. Recompute canonical claims directly from JSON and compare byte-for-byte.
5. **Isolation.** Test rejected remote input, off-loopback redirects, blocked external styles and fonts, local path traversal rejection, ignored hot-reload traffic and favicon requests. Use synthetic local responses and intercepted destinations. No test contacts a remote site.
6. **Restoration.** Exercise stable reflow, persistent post-undo drift, changes in structural identity and unexpected replay requests. Assert explicit instability or abstention where applicable.

### Required edge cases

| Area | Required fixtures and expected behavior |
|---|---|
| Discovery | Block, flex, grid and text causes, masked branches, repeated discovery sets and the trace-pass limit |
| Grid composition | Two edited tracks in one property produce one merged declaration. Fixed repeat expands correctly. Auto-repeat and subgrid abstain. |
| Cascade | Specificity, inline declarations, important declarations, cascade layers, CSP blocking, simple custom properties and unsupported nested expressions |
| Grouping | Twelve cards sharing the relevant declaration form one edit despite unrelated modifiers. Only one card needs to overflow. |
| Search | Joint causes, alternative repairs, a fitting subset with an overflowing superset, and a fit-minimal state that clips text while a larger state restores access |
| Limits | Six-edit exhaustive certification, eight-edit warm enumeration with visible fresh limits, nine-edit abstention and intentionally exhausted verification budgets |
| Scrolling | Below-fold text, nested scrollers, an initially inactive scroller, sticky obstruction at one stop, smooth scrolling, scroll snapping and coverage exhaustion |
| Paint | Rewrapping, fractional glyph movement, collapsed whitespace, punctuation, obscured control labels, ellipsis, partial opaque covers and pointer-transparent overlays |
| Unsupported input | RTL, vertical writing, root clipping, relevant transforms, unsupported positioning, frames, shadow roots and ambiguous media paint |

### Independent oracle

`oracle/` imports nothing from `src/`. Enforce the boundary with lint. The shared vocabulary document defines edit equivalence. Each fixture supplies a reviewed declarative manifest of expected canonical interventions and member identities. The oracle independently applies those interventions to fixture source and measures ordinary page loads. It does not consume tracer output or compiler-generated CSS.

Exhaustively enumerate oracle fixtures with at most six independent edits, at most 64 states each. Use one optional eight-edit geometry fixture with parallel isolated contexts to test the boundary. The twelve-card grouping check uses its canonical rule-level edit count.

For fitting states, independently verify expected content preservation with fixture-specific visible markers, screenshot sampling, scroll witnesses and control hit locations. Run expensive paint checks only where needed for the verdict. Test larger generated Boolean tables separately through pure claim-derivation tests.

Two distinct suites exercise reachability directly. The first bypasses the production vocabulary validator with test-only clipping, hiding, opacity, ellipsis and covering changes. The second uses permitted sizing rules that trigger existing clipping, ellipsis or occlusion. Every designated content-loss fixture must produce a conclusive failure. The validator is tested separately.

### CI scorecard and merge gate

| Measure | Required result |
|---|---|
| False certifications | 0 |
| Abstentions on declared supported oracle fixtures within budget | 0 |
| Oracle causes and inclusion-minimal repairs through six edits | Exact agreement |
| Demo candidates, eight widths, causes and repairs | Exact agreement |
| Direct content-loss fixtures rejected by reachability | All |
| Vocabulary-legal content-loss fixtures rejected by reachability | All |
| Unsupported or ambiguous fixtures | Correct explicit abstention, no certification |
| Independently linked certified patches | Identical width and reachability verdict |
| Offline replay and pure claim regeneration | Exact agreement |
| Warm and fresh budgets | Never exceeded |
| Off-loopback application requests delivered | 0 |

Record fixture coverage, trial counts, wall time, browser revision and calibration results. The scorecard contains synthetic fixture identifiers and aggregate measurements only. Any threshold change requires its motivating fixture, calibration evidence and review in the same PR.

## Delivery plan

M1 consists of six small PRs. Each adds fewer than 400 non-test code lines, including executable configuration and demo code. Tests, documentation and generated lockfile metadata are tracked separately. CI checks the size budget. Scope is reduced before exceeding a slice's budget. No acceptance criterion may be silently weakened.

### PR 1 — Reproducible browser runner

Create the TypeScript project, MIT license, README, charter, artifact exclusions and automated Ubuntu workflow. Add the local capture boundary, ordinary linked-patch runner, baseline stability check and deterministic fixture. Use handwritten demo patches initially.

*One-time PR 1 exception (owner-approved):* PR 1 excludes its repository bootstrap files (`.github/workflows/ci.yml`, `package.json`, `tsconfig.json`, `eslint.config.mjs`, `LICENSE`, `.gitignore`) from the `< 400` added non-test code line check so `src/**` and `scripts/**` have clean headroom. CI applies the executable bootstrap-file exclusions only when the PR base commit lacks `package.json` (while keeping `LICENSE` and `.gitignore` excluded on all PRs), so PRs 2–6 automatically enforce the strict `< 400` cap including executable configuration.

**Exit criterion** — CI reproduces the four exact widths, verifies conventional stylesheet loading, refuses nonlocal destinations and exits headlessly.

### PR 2 — Vocabulary, oracle and compiler

Write the applicability and grouping specification first. Add the fixture-manifest oracle, bounded discovery, canonical edits, merged CSS output and cascade verification.

**Exit criterion** — The oracle independently identifies both demo repairs. Discovery produces precisely T, C and B. Composition, grouping, specificity and unsupported-value tests pass.

### PR 3 — Inventory and scrolling

Implement structural identity, baseline text and control inventory, ancestor geometry, style blockers, scroll coverage, settled-offset verification and post-toggle restoration.

**Exit criterion** — Nested scrolling, below-fold content, rewrapping, inactive baseline scrollers, clipping and stability fixtures have the expected evidence. Unverified paint remains explicitly unchecked.

### PR 4 — Paint and interaction witnesses

Calibrate batched highlight measurements on the pinned Ubuntu environment. Add text-cluster evidence, label checks, hit tests and conservative abstention.

**Exit criterion** — Both independent content-loss suites pass. All supported preservation fixtures pass, and ambiguous paint cannot produce a verified repair.

### PR 5 — Search and proof records

Enumerate states, schedule fresh trials, derive causes and reachability-aware repairs, serialize evidence and implement pure claim regeneration.

**Exit criterion** — Match the oracle through six edits. Pass non-monotonicity, superset promotion, all-subset minimality, missing-evidence and budget-limit tests.

### PR 6 — Switchboard and end-to-end contract

Finish the CLI, HTML switchboard, patch export, offline replay, independent linked-patch checks and published CI scorecard.

**Exit criterion** — Every command and acceptance row in the M1 Verification & Demo Contract passes from a clean checkout.

The creation gate authorizes the repository bootstrap, default MIT license and CI configuration. All six slices use automated verification and the repository's authorized merge workflow. No owner-run setup, credentials, external services or manual calibration decisions are required.

## Later milestones

### M2 — Broader application coverage

Evaluate locally installed open-source applications using private local recordings. Measure abstention reasons and prioritize the largest coverage gaps. Explore controlled application execution, bounded and duality-guided search above eight edits, more CSS expressions, resized media verification, viewport sweeps and a Playwright matcher. Preserve the local-only boundary.

### M3 — Source attribution and wider rendering support

Explore source-map attribution, component names, certified element-level splits, open shadow roots and additional browser engines. Each browser requires its own calibration and independent oracle results.

## Definition of done

A developer can clone the repository, run `npm run demo` after documented installation, understand the masked overflow by flipping two switches, inspect both minimal CSS repairs, and independently replay the supporting measurements offline. The CI scorecard establishes the same result without human intervention.
