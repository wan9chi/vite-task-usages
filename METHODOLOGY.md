# Methodology

This document explains how the dataset of external open-source repositories depending on `vite-plus` is collected and classified.

## Sampling

We query GitHub Code Search for `"vite-plus" filename:package.json`, split into four `package.json` size buckets so both small single-package apps and large monorepos are represented:

- `size:100..650`
- `size:651..1300`
- `size:1301..2800`
- `size:>2800`

Private repos and forks are skipped.

## Files Inspected

For each candidate repo, we fetch files from its default branch `HEAD` via GitHub GraphQL (and record the commit SHA):

- Root `package.json`, `pnpm-workspace.yaml`, `vite.config.{ts,mts,js,mjs,cts,cjs}`, `Makefile`, `justfile`, plus `package.json` and `vite.config.{ts,mts,js,mjs}` in up to 4 nested directories matched by Code Search
- `.github/workflows/*`
- `package.json` and `vite.config.{ts,mts,js}` for the first 8 subdirectories under `packages/` and `apps/` (to keep GraphQL queries bounded)

README files are excluded so documentation examples don't inflate usage.

## Filtering & Deduplication

- **Dependency check:** Keep only repos where `vite-plus` appears in `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`, `pnpm.overrides`, or a pnpm catalog.
- **First-party:** Exclude `voidzero-dev/*`.
- **Unforked clones:** Sort by stars descending and keep only the highest-starred repo when multiple repos share the exact same root `scripts` + `run.tasks` signature (when a repo has at least 4 root scripts), plus drop unforked `t3code` copies.

## Scopes

- **Monorepos:** `pnpm-workspace.yaml` with `packages:`, non-empty `workspaces` in `package.json`, or subdirectories under `packages/` or `apps/`.
- **Single Packages:** Everything else.

## Tiers

Each repo is placed in one tier (highest match wins, summing to 100%):

1. **Task Caching ON** — Effective caching enabled via any of:
   - `run.tasks` with default-on caching (not disabled by `cache: false` or `run.cache: false`)
   - Explicit task `cache: true` or `cache: { input, output, env, untrackedEnv }`
   - Root `run.cache: true` or `run.cache: { scripts: true }`
   - `vp run --cache`
   - `.vite/task-cache` (or `task-cache`) in `.github/workflows/*`
2. **Uncached Orchestration** — No caching enabled, and uses `dependsOn` in `run.tasks` or workspace CLI flags (`-r`/`--recursive`, `--filter`/`-F`, `-t`/`--transitive`, `pkg#task`, `--parallel`).
3. **Simple `vp run` (Uncached)** — Uses `vp run` / `vpr` or a Vite+ `run` config without orchestration flags or caching.
4. **No Vite Task** — None of the above (built-in `vp` commands only).

## Verification & Caveats

- Every entry in [`data/sampled_repos.json`](./data/sampled_repos.json) stores the exact `commit` SHA and an `evidence` (`<file>#L<line>`) pointer used for the repo links on the page.
- Data snapshots are fetched in GitHub Actions and committed via GitHub's `createCommitOnBranch` API (GitHub-signed).
- **Caveats:**
  - GitHub Code Search only indexes default branches, caps each query at 1,000 results, and ranks by relevance.
  - `vite.config.*` files are statically parsed, not executed.
  - For monorepos, only the first 8 subdirectories under `packages/` and `apps/` are fetched (on top of root files, `.github/workflows/*`, and up to 4 nested directories matched by Code Search). If a large monorepo only configures Vite Task in a 9th+ subpackage and nowhere else, we miss it.
