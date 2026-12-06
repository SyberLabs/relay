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

## Questions for the owner (the only route to 2x)

- Are the file connectors in `integrations/relay.mjs` still used? These are Notion, Claude, Grok Bot and Codex, which the file itself says "predate" the API CLI. `connectors.mjs` and `codex.mjs` are 237 lines, plus their commands in `relay.mjs`, docs and tests.
- Does production need `RELAY_AGENTS=memory`? `lib/agent-runtime-memory.ts` is 276 lines, plus its tests.
- Are `/advanced/plan`, `/advanced/preferences` and `/advanced/review` still part of the product? Their pages, the plan and preferences APIs, `lib/scoring.ts` and `lib/utility.ts` come to 1,599 lines. `/api/drafts` is also used by the agent tools, so it stays.
- Several unit tests read `.tsx` and `.ts` source text and match it with regexes. They pin how the code is written, not what it does, and every such test makes refactoring harder. Should they be rewritten as behavior tests?
