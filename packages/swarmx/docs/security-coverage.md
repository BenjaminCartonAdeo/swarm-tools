# Security coverage and its gaps

Written 2026-12-09, after the refonte. This records what the repository actually
checks, so nobody assumes a scanner that is not there.

## What runs today

- **Dependency Review** (`.github/workflows/dependency-review.yml`): runs on
  `pull_request`, **only when a lockfile or a manifest changes**, with
  `continue-on-error: true`. It reports vulnerable dependency diffs on the PR;
  it is advisory, not a gate.
- **Local check**: `bun audit` (Bun 1.3.8) is available:
  `bun audit --audit-level=high --json`. It audits the installed tree; it is not
  run by CI today.
- **Repowise**: `get_security` returns `upgrade_required` on the free tier, so
  reachability, KEV/EPSS and in-tree secret scanning are not available to the
  agent.

## What is not covered

- In-tree secrets (only whatever a human or a future scanner finds).
- Runtime reachability of a vulnerable dependency.
- Dependency drift between PRs (a CVE published after the last lockfile change
  is not reported until the next dependency PR).
- Container or workflow supply-chain scanning beyond `codeql.yml`.

## Decision

The free tier is accepted for now: dependency-review plus `bun audit` on demand.
Moving to a paid Repowise plan is a user decision and is not part of this plan;
no trial is started automatically.
