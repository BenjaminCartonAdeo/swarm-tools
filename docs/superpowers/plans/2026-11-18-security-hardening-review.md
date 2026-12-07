# Adversarial Review — swarmx Security Hardening (2026-11-18)

Reviewer: `quality-testing/code-reviewer` (read-only, hostile fresh context)
Scope: the uncommitted working-tree changes for the mission "fix 1 Critical + 7 Important
adversarial review findings in swarmx".
Mode: **no source or test file was modified by this review.** Only this document was written.

## Code Review Summary

Overall assessment: the hardening is real engineering, not theatre — locks were introduced
with a documented lock order, path containment is centralised, the diff is content-addressed,
and the epic-binding seam is in the right place. But **three of the seven findings are still
exploitable by a worker that reads this source**, and two of the fixes are fail-open in a way
that is easy to trigger accidentally (not just adversarially).

- Critical Issues: 3 (must fix)
- Warnings: 5 (should address)
- Suggestions: 5 (nice to have)

| # | Original finding | Verdict | Note |
|---|---|---|---|
| 1 | Critical — dynamic shell construction bypass | **PARTIAL** | heuristic hardened; 4 bypass classes remain, and only `swarm tool` is gated |
| 2 | Important 1 — epic binding | **PARTIAL** | unbound cell = fail-open |
| 3 | Important 2 — doc-only bypass | **NOT CLOSED** | still keyed on the worker's self-declared file list |
| 4 | Important 3 — related tests | **PARTIAL** | nested tsconfig discovery added; "no test found" is still a pass |
| 5 | Important 4 — review replay | **MOSTLY CLOSED** | hash + attempt binding good; diff window is `HEAD~1`, not the working tree |
| 6 | Important 5–6 — pending-completion / assignment races | **PARTIAL** | locks are process-local; ordering enforced only by convention |
| 7 | Important 7 — path containment | **PARTIAL** | containment is correct; the *boundary* is caller-supplied |

---

## Critical Issues 🚨

### C1. Doc-only approval still trusts the worker's own file list — arbitrary source changes ship with zero verification

- Location: `packages/swarmx/src/catalog.ts:2340-2356` (`isDocOnlyPath`), `:3488`
  (`docOnly = receipt.filesTouched.every(isDocOnlyPath)`), `:3525-3600` (approval path);
  `packages/opencode-swarm-plugin/src/swarm-review.ts:391-405` (diff source).
- Problem: `docOnly` is computed from `receipt.filesTouched`, which is attacker-controlled
  metadata submitted by the worker via `swarm_complete`. The only cross-check is
  `checkScopedReviewDiff`, which validates the review prompt — and that prompt's diff is
  produced by `git diff HEAD~1 -- <the same declared files>`. Both sides of the check derive
  from one input, so the check cannot detect files the worker did not declare.

  Repro (as a worker):
  1. Edit `packages/swarmx/src/catalog.ts` (real change, unlisted).
  2. Also append a line to `docs/whatever.md` (genuine, listed).
  3. `swarm_complete(files_touched: ["docs/whatever.md"], ...)`.
  4. `swarm_review` diffs only `docs/whatever.md` → `checkScopedReviewDiff` passes
     (paths match, diff non-empty, hash stable).
  5. `docOnly === true` → every verification branch is replaced by `unverifiable = true`
     (`catalog.ts:3537-3541`, `:3553-3557`, `:3572-3578`, `:3588-3594`) and the cell is
     approved with "documentation/assets only".

  The payload is "acknowledged" in the code comment ("Doc-only cells (assets/docs/*.md)"),
  but nothing in the code enforces that prefix. `isDocOnlyPath` is extension-only and accepts
  any `.md`, `.mdx`, `.txt`, `.rst`, `.csv`, `.pdf`, `.svg`, image, font or video path
  **anywhere in the repo**, including `src/`.
- Suggested Fix: derive the changed set from the repository, not the receipt, and classify
  it in one place:

  ```ts
  // authoritative scope: tracked + untracked changes vs. the mission base
  const changed = await gitChangedFiles(projectRoot, receipt.baseRef); // ["src/x.ts", "docs/y.md"]
  const declared = new Set(receipt.filesTouched);
  if (changed.some((f) => !declared.has(f))) throw conflict("undeclared changes in review scope");
  const docOnly = changed.every((f) => isDocOnlyPathUnder(projectRoot, f)); // prefix allowlist
  ```

  with `isDocOnlyPathUnder` requiring `f` to start with `docs/`, `assets/`, `README`, or
  `.github/`, and rejecting `.md`/`.txt` under `src/` unless explicitly listed in a
  repo-level config.
- Rationale: this is the highest-value bypass in the set — it removes typecheck *and* tests
  in one move, and the resulting approval is recorded as legitimate (`status: "unverifiable"`
  with a warning, not as a failure). Any worker can find it without reading a single regex.

### C2. Shell gate is still bypassable in argument position — the fail-closed check only inspects command words

- Location: `packages/swarmx/src/index.ts:85-107` (`hasDynamicCommandWord`), `:131-140`
  (candidate construction), `:335-343` (deny hook); tests: `packages/swarmx/tests/shell-guard.test.ts`.
- Problem: `hasDynamicCommandWord` is the only *structural* defence; everything else is a
  token-matching heuristic that requires a literal `swarm` token and a literal `tool` token
  (or brace expansion) to appear. It inspects only the **first word of each segment**, after
  splitting on `/&&|\|\||[;|\n(]/`. Two independent holes follow:

  (a) The dynamic-word check is bypassed whenever the constructed word is not first in a
  segment. Argument-position command substitution is not inspected and does not produce a
  `tool` token:

  ```sh
  swarm t$(printf oo)l validate            # -> swarm tool validate
  swarm $(printf 'to')ol validate          # -> swarm tool validate
  swarm $(printf %s to; printf ol) validate
  ```

  I traced each through the classifier:
  `decode -> unquoted -> expandedPrintfs (only the printf-%s form is inlined) -> expandShellAssignments`.
  The token sets are `{swarm, t$(printf, oo)l, validate}` / `{swarm, $(printf, 'to')ol, validate}`;
  `isswarmExecutable` sees `swarm` but the second token never normalises to `tool`, and
  `hasBraceExpansion` is false. No candidate variant removes `$(...)` *inside* a word (only
  `unquoted.replace(/\$\([^)]*\)/g, "")`, which cannot match an unbalanced tail such as
  `t$(printf oo)l` because the `)` closes and the variant still yields `tl`).
  => returns `false`, the shell runs, the CLI call goes through un-gated.

  (b) The split alphabet is incomplete: `&`, `)`, `{`, `}`, `then`, `do`, `while`, `!` are
  not segment boundaries. `hasDynamicCommandWord` therefore inspects the wrong word for
  constructs like `for i in 1; do "$c" tool x; done` (`do` is the first word). The token
  backstop normally saves this, which means the structural check contributes less than its
  comments claim.

  (c) Only `swarm tool` is gated. `swarm reset`, `swarm setup`, `swarm query`, `swarm export`
  are not matched by `tokens.includes("tool")`, so a worker can call `swarm reset` — the
  documented owner of `~/.config/swarm-tools/swarm.db` renaming — from a shell, during a
  mission, without tripping the deny hook.

- Suggested Fix: stop trying to *prove the command is not swarm* with a rule-based lexer.
  Invert the design: when a mission is active, treat `shell` as deny-by-default for any
  command that is not on an explicit allowlist, **or** move enforcement below the shell:

  ```ts
  // capability approach (preferred): the CLI refuses itself
  // bin/swarm.ts
  if (process.env.SWARMX_MISSION_ACTIVE === "1" && !process.env.SWARMX_PLUGIN_TOKEN) {
    process.stderr.write("direct swarm CLI calls are disabled during an active mission\n");
    process.exit(2);
  }
  ```

  A source-level check cannot be made complete; a process-level token can.
- Rationale: the guard's blast radius is "all shell", so an incomplete detector is worse than
  a coarse one: an agent that trips a false positive (see W4) will route around it with
  `python -c`/`node -e`, which the guard does not model at all.

### C3. The containment boundary for `swarm_verify` is supplied by the caller

- Location: `packages/opencode-swarm-plugin/src/swarm-verify.ts:456-518` (`project_path`
  schema + `resolveCanonicalProjectRoot(args.project_path ?? process.cwd())`), `:344-360`
  (`runVerificationGate` derives its own root the same way).
- Problem: the fix centralises containment correctly, then lets the subject choose the fence.
  `swarm_verify` is a tool a worker can call directly. Passing `project_path: "/"` makes
  `safeResolveWithinProject` accept `home/benjamin/Dev/other-repo/src/x.ts`, and
  `runTestVerification` will then execute `bun test` with `cwd: "/"` against files outside the
  mission's repository (the outside repo's own test files, and whatever `bun` config is
  found there). This is not a traversal of the containment check — it is the check being
  parameterised by untrusted input.
- Suggested Fix:

  ```ts
  // runtime.projectPath is the mission's canonical root and is not caller-supplied
  const projectRoot = resolveCanonicalProjectRoot(runtime.projectPath);
  // keep project_path as an assertion, never as the boundary
  if (args.project_path && resolveCanonicalProjectRoot(args.project_path) !== projectRoot) {
    return JSON.stringify({ success: false, error: "project_path must equal the mission root" });
  }
  ```
- Rationale: a containment boundary that arrives in the request body is decoration. The
  verification gate runs in the completion → review path, i.e. it is the last thing standing
  between a worker and an approved cell.

---

## Warnings ⚠️

### W1. Epic binding fails open when no binding record exists

- Location: `packages/swarmx/src/dispatch.ts:256-300` (`requireBoundEpic`), `:386-400`
  (`priorEpic` replay check), `:50-75` (`epicBindingKey`, `EpicBinding`).
- Problem: `const record = asRecord(raw); if (record === undefined) return;` and
  `if (record.sessionID !== sessionID || record.missionID !== missionGenerationID(mission)) return;`.
  Any cell whose `swarm_subtask_prompt` never wrote a binding — or whose binding is from an
  older generation — dispatches with *any* epic that passes `requireAssignment` and the
  per-cell `priorEpic` walk. That is exactly the original attack, minus the case where the
  binding exists. `EpicBinding` is declared as an interface but never validated
  (`typeof record.epicID !== "string"` -> `return`, i.e. corrupt = permitted).
  A silent, unlogged "ignore the binding" rule is how this finding comes back in six months.
- Suggested Fix: fail closed when a cell has attempts but no usable binding, and validate the
  record shape explicitly:

  ```ts
  if (record === undefined) {
    const attempts = await listAttempts(store, projectID, sessionID, mission);
    if (attempts.some((a) => a.cellID === marker.cellID)) {
      throw new DispatchGateError("epic_mismatch", marker.cellID, "no epic binding for a previously dispatched cell");
    }
    return; // genuinely first dispatch: swarm_subtask_prompt writes the binding
  }
  if (!isEpicBinding(record)) throw new DispatchGateError("epic_mismatch", marker.cellID, "corrupt epic binding");
  if (record.sessionID !== sessionID) throw new Error("stale epic binding is a mismatch, not a no-op");
  ```

### W2. Test verification still passes when it finds nothing to run

- Location: `packages/opencode-swarm-plugin/src/swarm-verify.ts:236-240` (`No files touched`
  -> `skipped/passed`), `:300-306` (`No related test files found` -> `skipped/passed`),
  `:193-200` (empty `dirs` -> `skipped/passed`).
- Problem: the nested-tsconfig work fixes the *silent skip for real packages* (good, and it
  is the substantive part of Important 3), but the gate still has three "nothing to check ->
  success" exits. `filesTouched: []` is explicitly valid upstream
  (`packages/opencode-swarm-plugin/src/swarm-orchestrate.ts:177`), so
  `swarm_complete(files_touched: [])` yields: root `tsc` only (skipped if the root has no
  tsconfig), tests skipped, gate passed. For a mission whose whole point is "verification
  must actually run", an empty list should be an explicit `unverifiable`, not `passed`.
- Suggested Fix: keep `skipped` semantics but make the *gate* treat "no test file matched a
  source file that was declared" as a blocker:

  ```ts
  if (touchedSources.length > 0 && existingTests.length === 0) {
    step.passed = false;
    step.error = "declared source files have no related tests; add tests or submit as unverifiable";
  }
  ```

### W3. Typecheck is fail-open when the binary or config is missing

- Location: `swarm-verify.ts:193-200` and `:208-212` (catch -> `skipped = true; passed = true`).
- Problem: unchanged from before, but now that nested discovery runs `tsc` in several
  directories, the chance of hitting the catch (a package without a local `tsc`, a `cwd` that
  disappeared) rises. "tsc not available" is indistinguishable from "tsc crashed on startup",
  and both approve the cell.
- Suggested Fix: resolve the compiler up front (`bunx tsc --version` once, or check
  `node_modules/.bin/tsc`); if it is genuinely absent, report `unverifiable` (a distinct
  state) rather than `passed`.

### W4. The shell gate's false-positive rate is a security problem, not just an annoyance

- Location: `index.ts:142-188` — `tokens.some(isswarmCliEntrypoint) && tokens.includes("tool")`.
- Problem: this matches anywhere in the command line, not at command position. Any command
  containing both a `swarm`-ish token and the word `tool` is denied — including a search of the
  repo for the CLI name, a `git log --grep` on a commit message, and (observed live during
  this very review) a heredoc that merely *documents* the guard: my first attempt to write
  this file was rejected by the deny hook. The obvious reaction to a false positive is to
  rewrite the command (quote it differently, use `python -c`, use `sed` on a file) — i.e. the
  gate trains agents to use the paths it cannot see. Prior session evidence
  (`mem-f90c60403a0bab42`) records the same false positive hitting a previous reviewer.
- Suggested Fix: restrict the token scan to command position (first word of each properly
  split segment, plus `env`/`xargs`/`nohup` prefixes) and only fall back to "any token
  anywhere" when the command contains a dynamic construct. At minimum, name the matched token
  in the deny message so the agent does not invent a workaround.

### W5. "Review incident" locking is process-local, and the review window is `HEAD~1`

- Location: `packages/swarmx/src/state.ts:370-404` (`withLockKey` over an in-process `Map`),
  `:440-455` (`withAssignmentLock`), `:840-885` (`claimAssignedCell`); diff source in
  `swarm-review.ts:391-405` (`git diff HEAD~1 -- <files>`).
- Problem: (a) every lock, including the new project-wide assignment lock and the pending
  completion lock namespace, is an in-memory promise chain. Two OpenCode processes (or a
  worker spawned into its own runtime) do not serialise; the storage is shared libSQL, the
  mutex is not. (b) The approved artefact is a diff of `HEAD~1` limited to the declared
  files. Uncommitted edits are invisible to it, and nothing re-validates the working tree
  between `markPendingCompletionFinalized` and `revokeWorkerAttempt` — an in-flight worker
  can edit after approval. `submittedAt > reviewedAt` only detects *resubmission*, not
  post-review mutation.
- Suggested Fix: (a) either document the single-process assumption next to `withLockKey`
  (with a `--single-process` guard), or back the lock with a storage-level compare-and-set
  (`set(key, value, { if: previousUpdatedAt })`). (b) Capture the working-tree hash of the
  declared files at review time and re-check it immediately before revocation; include
  `git status --porcelain` paths of the project in the "undeclared changes" check (see C1).

---

## Suggestions 💡

1. **Extract the lock key.** `state.ts:claimAssignedCell` reconstructs
   `` `${projectID}\u0000${sessionID}` `` to test reentrancy while `withMissionLock` builds the
   same string. One `missionLockKey()` helper removes a silent-divergence bug class.
2. **`resolveCanonicalProjectRoot` is called per path.** `safeResolveWithinProject` realpaths
   and `statSync`s the root on *every* file (and again inside `findNearestTsconfigDir`). Pass
   the already-canonical root through, or memoise per gate invocation — cheap, and it removes
   a TOCTOU window where the root symlink can change mid-loop.
3. **Symlink escape for not-yet-existing files.** `safeResolveWithinProject` swallows
   `realpathSync` failure and keeps the lexical result. `docs/link-to-tmp/new.md` therefore
   passes containment and `Bun.file(...).exists()` follows the link. Resolve the *parent*
   directory when the leaf does not exist and contain that.
4. **`samePaths` / `filesTouched` normalisation.** Confirm both sides compare normalised paths
   (`./src/x.ts` vs `src/x.ts`); `isDocOnlyPath` normalises, the receipt comparison does not
   appear to. A trailing `\` on Windows would make "declared" and "diff" disagree in a way
   that fails open in `checkScopedReviewDiff`'s length check.
5. **Test the attacks, not the implementation.** `tests/shell-guard.test.ts` covers the
   self-referencing re-assignment family (14 cases, all good) but none of the C2 cases; add
   `swarm t$(printf oo)l validate`, `swarm $(printf 'to')ol validate`,
   `for i in 1; do "$c" tool x; done`, and `swarm reset`. Same for C1: a test asserting that a
   completion declaring `["docs/x.md"]` while `src/y.ts` is dirty is **rejected**. As written,
   the hardening has tests for the fixes that work and none for the fixes that do not.

---

## What is genuinely fixed (credit where due)

- `expandShellAssignments` is the right shape: left-to-right evaluation with a running map,
  `+=` support, bounded (4-pass) fixed-point substitution. The self-referencing re-assignment
  from the prior incident is closed, and the tests pin it.
- `expandShellAssignments` + `hasDynamicCommandWord` fail closed on the *class* of
  "unprovable command word", which is the correct instinct even though the split alphabet is
  incomplete.
- `checkScopedReviewDiff` is a real acceptance test on the review artefact: paths, ordering,
  non-empty complete hunks, and a SHA-256 over the diff. The receipt binds
  `attemptCallID`, `dispatchToken`, `submittedAt`, and paths before feedback is accepted.
- Path containment (`safeResolveWithinProject`, `findNearestTsconfigDir`) is centralised,
  correct in its lexical and realpath forms, and the nested-tsconfig discovery genuinely
  repairs the "swarmx changes never typechecked" hole.
- The lock-order statement (`session lock -> assignment lock, never the reverse`) is
  documented at the lock, and the three call sites that matter (`finishMission`,
  `resetMission`, `setAssignment`) obey it. `purgeUnownedAssignment` and
  `backfillUnownedAssignment` re-read under the lock instead of trusting the snapshot —
  correct compare-and-swap behaviour.
- `assignedCells` is a defensible ownership model for legacy unowned records: claims are
  written by the claiming mission and dropped when its assignments are removed.

## Out of scope

- `.github/workflows/ci.yml` (the "Add CI full test suite" cell was still `in_progress` at
  review time) and the `claude-plugin/bin/swarm-mcp-server.cjs` deletion (-6059 lines) were
  not reviewed here.
- `swarm-verify.test.ts` and `tests/finalization-hardening.test.ts` were read for intent only;
  no test was executed and no test was modified.

## Residual risk statement

After the fixes above, the remaining exposure is not "a missed regex" — it is the trust model.
Three of the four gates (doc-only exemption, containment boundary, epic binding) accept a
claim about the world from the party being gated, and verify it against itself. Any future
round of hardening should convert those three into repository-derived facts before adding a
fourth layer of pattern matching.
