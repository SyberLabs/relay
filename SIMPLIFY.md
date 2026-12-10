# Simplicity pass (December 2026)

The owner asked for every big abstraction to be questioned and for branches and lines of code to be cut by 2-4x. This pass did **not** get there. Production code shrank about 1% and decision points about 2%. The repo has very little dead code, and most of its size is product behavior that tests pin, often down to the source text. Cutting by 2x would mean removing features. That is an owner decision, not a refactor, so the candidates are listed under "Questions for the owner" below.

## Before and after

How it was measured: `git ls-files app lib db deploy extensions integrations scripts | grep -E '\.(ts|tsx|mjs|js|css)$' | xargs wc -l` for code lines, and `lizard app lib db deploy extensions integrations scripts --csv` for functions. A function's decision points are its CCN minus 1, summed over all functions.

| Metric                                   | Before (`5bb2d87`)    | After                     | Change                               |
| ---------------------------------------- | --------------------- | ------------------------- | ------------------------------------ |
| Production code lines (wc -l, incl. CSS) | 27,416                | 27,116                    | -300 (-1.1%)                         |
| Production files                         | 128                   | 128                       | +1 `lib/guards.ts`, -1 `db/index.ts` |
| Test lines (`tests/`)                    | 32,368                | 32,364                    | -4 (one dead-prop assertion)         |
| Decision points (lizard)                 | 3,406                 | 3,340                     | -66 (-1.9%)                          |
| Functions over CC 10                     | 94                    | 90                        | -4                                   |
| Highest CC                               | 66 (`runFixtureSend`) | 44 (`RuntimeModalDialog`) |                                      |

## Abstractions questioned

- **Drizzle runtime client (`db/index.ts`)**: deleted. Nothing imported it, and every route uses raw D1 through `lib/database.ts`. `drizzle-orm` stays because `db/schema.ts` drives `drizzle-kit` migrations.
- **ChatGPT sign-in helpers (`app/chatgpt-auth.ts`)**: deleted `requireChatGPTUser`, `chatGPTSignInPath` and `chatGPTSignOutPath`, which had no callers. The gateway (`deploy/handler.mjs`) owns those paths.
- **`AppShell` → `ProductShell`**: collapsed. `AppShell` had one caller and never got `onNavigate`, so that prop and its four `onClick` wirings were dead.
- **`RuntimeModals` / `RuntimeModalDialog`**: the same 26 props were declared twice. They now share one `RuntimeModalProps` type and are passed with a spread. The dialog is kept, and is still the top hotspot (see "Remaining work").
- **Operative handshake (`extensions/operative/handshake.js`)**: kept, and restructured. Four copies of "record terminal → check → build result" are now one `Terminal = {action, observed, done}` record and one `recordTerminal` call.
- **Gateway (`deploy/handler.mjs`, `deploy/security.mjs`)**: kept, because `AGENTS.md` requires every route to pass this gateway. The steps now have names: probes, auth redirects (a `Map`), asset lookup, the `guarded` pipeline, and budget lists. Check order and refusals are unchanged.
- **Release config validation**: kept, and table-driven now (`ENV_RULES`, `ID_RULES`, `agentsRefusal`, `deployTarget`).
- **Request validators**: the repeated regex and length checks now use shared guards in `lib/guards.ts`. Touched so far: drafting decision, progress, wait pin and view, and agent field keys.
- **Agent runtime family (`lib/agent-runtime-*.ts`, 8 modules, about 2.3k lines)**: kept. `memory` versus `openai` is a real switch (`RELAY_AGENTS`), and the release config accepts both.
- **Application protocol (`lib/application-*.ts`)**: kept. It implements the send-authorization contract in `AGENTS.md` and `docs/agent-applications.md`.
- **Alias routes `/plan`, `/preferences`, `/review`**: kept. They are bookmark redirects documented in `ARCHITECTURE.md`.
- **`scripts/agent-context.mjs` and `scripts/sync-public-copy.mjs`**: kept. They are part of the owner's development workflow, and CI runs `public-copy:check`.
- **The .mjs/.ts split**: this is not two generations of one thing. The .mjs files are tests, CI and release scripts, the Workers gateway and the CLI. The .ts files are the app and the domain code. No parallel implementation was found apart from the dead drizzle client.
- **CSS**: kept, minus 9 class rules that nothing renders.

## Complexity report (lizard CCN)

| Function                   | Before | After                                                           |
| -------------------------- | ------ | --------------------------------------------------------------- |
| runFixtureSend (operative) | 66     | 9 (largest helper `fillTerminal` 11)                            |
| releaseConfig              | 45     | 13 (the rest are `??` defaults in the config literal)           |
| handleRequest (gateway)    | 29     | 14                                                              |
| applicationReviewKind      | 25     | 10 (four state checks that could never be reached were dropped) |
| validateDraftingDecision   | 24     | 3 (`hasConsistentChoice` 11)                                    |
| usageGuard                 | 22     | 9                                                               |
| requirePin                 | 20     | 10                                                              |
| validateProgress           | 19     | 14                                                              |
| parseView                  | 19     | 11                                                              |
| applicationReviewCopy      | 11     | 1 (exhaustive `Record<ApplicationReviewKind, …>`)               |

Extracted: `refuseBeforeStart`, `prepareAndArm`, `waitForAccept`, `refuseBegin`, `readManifest`, `fillTerminal`, `requireValidEnv`, `agentsRefusal`, `deployTarget`, `probe`, `readiness`, `guarded`, `pauseRefusal`, `workBudgets`, `routeBudgets`, `verificationRefusal`, `recordedKind`, `needsAnswer`, `hasDecisionIdentity` and `hasConsistentChoice`.

## Guardrails added

- `tsconfig.json` now also sets `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noImplicitOverride` and `exactOptionalPropertyTypes`, on top of the existing `strict`. Code was fixed to pass; no thresholds were relaxed.
- `.oxlintrc.json` (run by `pnpm lint`, which CI runs):
  - For all code: `complexity` 8, `max-depth` 3, `max-lines-per-function` 50, `max-lines` 300, `max-params` 3, `no-nested-ternary`, `no-else-return` and `no-param-reassign`.
  - For TypeScript only: `no-non-null-assertion`, `switch-exhaustiveness-check`, `explicit-module-boundary-types`, `no-unnecessary-condition` and `strict-boolean-expressions`.
  - Under `tests/**`, only the two size rules are relaxed.
  - Files that still violate a rule are listed in a per-rule override (the ratchet). Remove a file from the list once it is fixed. Never add one.
- `.claude/skills/cyclomatic-complexity/` is vendored from upstream (Apache-2.0).

## What was verified

All runs used Node 24.22.3 and pnpm 10.28.0.

| Command                                                               | Before  | After                                    |
| --------------------------------------------------------------------- | ------- | ---------------------------------------- |
| `pnpm typecheck`                                                      | pass    | pass, with the stricter flags            |
| `pnpm lint`                                                           | pass    | pass, with the new rules and the ratchet |
| `pnpm test` (unit)                                                    | 748/749 | 748/749                                  |
| `pnpm public-copy:check`                                              | not run | pass                                     |
| `pnpm build`                                                          | not run | pass                                     |
| `node scripts/release/prepare.mjs` (gateway bundle, wrangler dry run) | not run | pass                                     |

The one unit failure is the same before and after: `production-diagnostics.test.mjs` "detached process-group teardown…" (`ESRCH` expected). It looks like a limit of this sandbox's process handling, and the code it tests was not touched.

Not run: the Playwright e2e suites (`pnpm test:e2e`), and the live suites `test:api`, `test:orchestration`, `test:cli` and `test:calibration`. These need browsers and a migrated local D1. The UI changes (`shell.tsx`, `runtime-shell.tsx`, `runtime-modals.tsx`, `workspace-runtime.tsx`, `connections.tsx`) were checked only by typecheck, build and the unit source tests.

Interface changes:

- `RuntimeShell.onNavigate` is now required. Its only caller already passed it.
- `ShellNav` and `AppShell` are no longer exported. Nothing outside the file imported them.
- `tests/privacy-notice.test.mjs` no longer asserts `onClick={onNavigate}` in `app/shell.tsx`, because that prop was dead. It still asserts the `/privacy` link.

## Remaining work

- **Hotspots** (CC):
  - UI components: `RuntimeModalDialog` 44, `WorkspaceJobPanel` 41, `Workspace` 39.
  - API routes: `POST /api/workspace` 40, `POST /api/drafts` 32.
  - Also: `saveFirstJob` 29, `saveDraftingDecision` 28, `BlockerReview` 25, `inspectMarkup` 24, `saveLimits` 23.
  - Next step for `RuntimeModalDialog`: give it a discriminated union keyed on `which`, with each modal taking only its own props.
- **Route boilerplate**: 9 routes repeat `reply`, the origin check and the two-step body-size check. A shared `readJsonBody` would remove it, but `tests/mutation-body-cap.test.mjs` compiles the route source text with injected dependencies. Change that harness first.
- **`noUncheckedIndexedAccess`**: not enabled yet. It reports 108 errors, about 60 in `lib/` and the rest in `tests/e2e`.
- **Type-aware lint rules for JS**: these are not run on .mjs/.js files, which are untyped. The next step is `// @ts-check` plus `checkJs` on `deploy/` and `extensions/`.
- **The lint ratchet**: 134 files, 393 file-rule pairs. See `.oxlintrc.json`.

## Round 2 (owner-approved cuts, 2026-12-07)

> **Taken back out of this PR (owner decision C13, 2026-12-10).** The feature cuts this section describes were reverted on this branch, so relay#239 now carries only the behaviour-preserving refactor. The file connectors, the Advanced pages with `/api/plan` and `/api/preferences`, `relay plan`, the in-memory agent mode, the review grouping helpers, their CSS and their tests are back, and the 307 redirects are gone. The cuts stay in this branch's history for a later PR: `ad26bc0` (file connectors), `ff2e32c` (Advanced pages and preferences), `b50a6ba` (in-memory agent mode), `aab81d9` (dead code exposed by the cuts), with their test and CI follow-ups `7523c11` and `034da8d`; `adc66b2` is the commit before them. Still removed: `jobQueueHint`, `runtimeLanes` and `inspectShowsReadyNotArmed`, which had no product caller on `main` either. The counts in this section and in round 3 were measured with the cuts in place and are not current, and round 3's note that the public copy names no Codex, Notion or Grok no longer holds: the README block and `docs/public-copy.json` name them again, as on `main`.

The owner answered "Everything listed" to the questions above. Same counting commands as round 1.

| Metric                                   | Round 1 end | Round 2 end | Change            |
| ---------------------------------------- | ----------- | ----------- | ----------------- |
| Production code lines (wc -l, incl. CSS) | 27,116      | 24,603      | -2,513 (-9.3%)    |
| Production files                         | 128         | 115         | -13               |
| Test lines (`tests/`)                    | 32,364      | 31,312      | -1,052            |
| Decision points (lizard)                 | 3,340       | 3,018       | -322              |
| Functions over CC 10                     | 90          | 81          | -9                |

Cumulative against the original baseline (`5bb2d87`): 27,416 → 24,603 production lines (-10.3%, 1.11x). This is still far from 2x: what remains is the product the owner kept.

Cuts (all three archive tags point at `adc66b2`, the commit before the cuts; the session's git proxy refused the tag push with HTTP 403, so run `git push origin archive/relay-file-connectors-2026-12-07 archive/relay-advanced-pages-2026-12-07 archive/relay-memory-runtime-2026-12-07` from a clone that has them, or recreate them with `git tag -a <name> adc66b2`):

- **File connectors** (`archive/relay-file-connectors-2026-12-07`): `notion-pull`, `claude-draft`, `grok-research`, `grok-draft`, `codex-prompt`, `codex-run`, `codex-draft`, `integrations/codex.mjs`, `integrations/GROK_BOT.md`, the **Prepare for Codex** button and the Codex/Notion/Grok public-copy entries. The ChatGPT handoff, Obsidian, board pulls and the `relay` API CLI (including `relay draft` through Claude) stay. Previously exported Codex result files still load.
- **Advanced pages** (`archive/relay-advanced-pages-2026-12-07`): `/advanced`, `/advanced/review`, `/advanced/preferences`, `/advanced/plan`, `/api/plan`, `/api/preferences`, `lib/scoring.ts`, `lib/utility.ts`, `relay plan`, the gateway's `plan-minute` budget and their CSS. `responseRate` moved to `lib/outcomes.ts`. The `preferences` and `choices` tables are untouched.
- **In-memory agent mode** (`archive/relay-memory-runtime-2026-12-07`): `RELAY_AGENTS=memory` is refused. The scripted runtime now lives in `tests/fixtures/scripted-agent-runtime.ts` and tests inject it through `deps.runtime`. Stored `memory` sessions still load; continuing one returns 409 and cancelling it is local.
- **Dead code exposed by the cuts**: `openingGroups`, `samenessPairs`, `factUsage` (batch review only), plus `jobQueueHint`, `runtimeLanes`, `inspectShowsReadyNotArmed` (no product caller).

Removed URLs (all redirect with 307 to `/` through `next.config.mjs`): `/advanced`, `/advanced/*`, `/plan`, `/preferences`, `/review`. Removed APIs (now 404): `/api/plan`, `/api/preferences`.

Source-text tests: those that read the deleted pages went with them. `tests/advanced-routes.test.mjs` now checks the redirect config, the planner throttle tests now exercise the general and arm throttles (same `routePath` normalisation), and the production check exhausts the read throttle. About 30 other test files still match source text with regexes (`runtime-plant.test.mjs` alone has 146 assertions); converting them needs a React render harness and is not done.

Verified on the final commit (Node 24.22.3, pnpm 10.28.0): `pnpm typecheck` pass, `pnpm lint` pass, unit tests 692/693 (the same sandbox-only `ESRCH` failure), `pnpm public-copy:check` pass, `pnpm context:check` pass, `pnpm build` pass, `node scripts/release/prepare.mjs` dry run pass, and the built worker answers `/advanced`, `/advanced/plan`, `/plan`, `/preferences`, `/review` with 307 → `/`. Playwright and the live suites run in CI.

Consequence to know: with the batch review page gone, logged drafts can no longer be reviewed in the browser, so role clusters cannot graduate to automatic staging. `relay status` still reports when a review is due. If that loop matters, it needs a smaller review surface; otherwise the next cut is the review trigger and trust code in `lib/profile.ts` and `/api/drafts`.

## Round 3 (structure only, 2026-12-08)

Same counting commands. No feature was removed this round.

| Metric                                   | Round 2 end | Round 3 end | Change |
| ---------------------------------------- | ----------- | ----------- | ------ |
| Production code lines (wc -l, incl. CSS) | 24,603      | 24,497      | -106   |
| Production files                         | 115         | 115         | 0      |
| Test lines (`tests/`)                    | 31,312      | 31,312      | 0      |
| Decision points (lizard)                 | 3,018       | 3,001       | -17    |
| Functions over CC 10                     | 81          | 80          | -1     |

Cumulative against the original baseline (`5bb2d87`): 27,416 → 24,497 production lines (-10.6%, 1.12x). 2x is not reachable by collapsing structure: what is left is the product the owner kept in round 2, and the largest remaining duplication is held in place by source-text tests.

- **One set of CI process helpers.** `scripts/ci/run-integration.mjs` and `scripts/ci/run-production.mjs` each had their own free-port probe, package-binary lookup, child-process runner, server start and readiness poll. They now share `freePort`, `packageBin`, `runNode`, `startServer` and `waitReady` in `scripts/ci/production-diagnostics.mjs` (-113 lines across the three files).
- **`ws` override raised to 8.23.0** (GHSA-37g9-w4hg-h9qr). The required `CI` check failed on `pnpm audit --audit-level high` once the advisory was published; this is a lockfile-only change to the existing override.
- **Public copy.** `node scripts/sync-public-copy.mjs --target project --check` reports the README block current, and neither it nor `docs/public-copy.json` names Codex, Notion or Grok. The downstream targets (SyberLabs `.github` profile README, `SyberLabs.github.io` `index.html`, `sdcarlson/sdcarlson` README) were read but not edited: none carries the `relay:public` markers the script needs and none names the removed connectors, so they need no change. `docs/PUBLIC-COPY.md` still describes downstream markers that no longer exist there.

Looked at and left alone:

- The JSON body cap in `/api/profile`, `/api/drafts`, `/api/workspace` and `/api/outcomes` (about 5 lines each). `tests/mutation-body-cap.test.mjs` compiles the outcomes route source with injected dependencies, and `tests/readiness.test.mjs` and `tests/import.test.mjs` slice SQL out of the drafts and workspace route source, so a shared reader saves about 15 lines at the cost of rewriting those tests.

Feature candidates (owner decision, not done), production lines:

- Review loop: `clusterTrust`, `trustMap` and `reviewTrigger` in `lib/profile.ts` (about 65 lines) plus their callers in `/api/drafts` and `lib/readiness.ts`. They only fed the batch review page removed in round 2.
- Board pulls (`pullBoard` in `integrations/connectors.mjs`, 51-line file, plus its `relay` CLI command). Kept in round 2 by owner choice.

Verified on the final commit (Node 24.22.3, pnpm 10.28.0): `pnpm typecheck` pass, `pnpm lint` pass, unit tests 692/693 (the same sandbox-only `ESRCH` failure), `pnpm install --frozen-lockfile` pass, `pnpm audit --audit-level high` no high findings, `pnpm build` pass, `pnpm test:api` pass, `pnpm test:production` pass, `pnpm public-copy:check` pass.
