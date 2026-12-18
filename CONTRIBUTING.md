# Contributing to swarm-tools

## Vouch Requirement

This repo uses [mitchellh/vouch](https://github.com/mitchellh/vouch) to gate pull requests behind explicit contributor trust. PRs from unvouched contributors are **automatically closed** with an explanation.

This is supply chain security for an npm-published package. Nothing personal.

## How to get vouched

1. Open an issue on this repo introducing yourself
2. A maintainer will comment `vouch @your-username` on the issue
3. Your GitHub handle gets added to `.github/VOUCHED.td`
4. Open your PR (or reopen the closed one and comment `/recheck`)

## Re-running the vouch check

If you were vouched after your PR was auto-closed, comment `/recheck` on the PR to trigger a re-check.

## For maintainers

On any issue or PR, comment:
- `vouch @username` - add someone to the trust list
- `unvouch @username` - remove someone
- `denounce @username` - also removes someone

## Development Workflow

This is a Bun + Turborepo monorepo. All code changes follow TDD (write a failing test first, then implement, then refactor). See `AGENTS.md` for full repo conventions and architecture rules.

```bash
bun install          # Install workspace dependencies
bun turbo build      # Build all packages (dependency order)
bun turbo test       # Run all package tests
bun turbo typecheck  # Typecheck all packages
bun turbo test --filter=swarm-mail  # Target one package
```

### Changesets

User-facing changes to published packages need a changeset:

```bash
bunx changeset        # Create a changeset (choose package + bump)
bunx changeset status # Preview pending version bumps
```

Commit the `.changeset/*.md` file with your change. CI creates/merges version PRs; do not bump versions manually. Don't create changesets for ignored packages such as `@swarmtools/web`.
