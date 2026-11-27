# Data Collection & Analysis Methodology

This document describes how open-source repositories depending on `vite-plus` are sampled, inspected, deduplicated, and classified into Vite Task capability tiers.

All collection and classification code lives in this repository ([`scripts/fetch.ts`](./scripts/fetch.ts), [`scripts/lib/classify.ts`](./scripts/lib/classify.ts), [`scripts/lib/derive.ts`](./scripts/lib/derive.ts)), and every data refresh commits a reproducible snapshot to [`data/sampled_repos.json`](./data/sampled_repos.json) with each repository's exact audited commit SHA.

---

## 1. Stratified Repository Discovery

To avoid sampling bias toward only large monorepos or only tiny starter apps, GitHub Code Search for `"vite-plus" filename:package.json` is partitioned into four mutually exclusive `package.json` byte-size strata:

| Stratum | GitHub Size Filter | Typical Repository Profile |
|---|---|---|
| `tiny_small` | `size:100..650` | Small single-package apps & minimal starters |
| `medium` | `size:651..1300` | Standard single-package apps & libraries |
| `large` | `size:1301..2800` | Feature-rich apps & small workspaces |
| `xlarge_mono` | `size:>2800` | Multi-package monorepos & large projects |

- For each stratum, `vp run fetch` fetches up to `PAGES_PER_STRATUM` pages (default `8`, up to `10` × `100` items/page, respecting GitHub's 10 req/min Code Search rate limit).
- Private repositories and GitHub forks are skipped during discovery.
- Duplicate hits across multiple `package.json` files within the same repository are merged while retaining up to 4 matched nested directories for deep inspection.

---

## 2. Deep Repository Inspection (GitHub GraphQL)

Each candidate repository is inspected via GitHub's GraphQL API at its default branch `HEAD` (recording `defaultBranchRef.target.oid` as the exact 40-character `commit` hash):

- **Root files:** `package.json`, `pnpm-workspace.yaml`, `vite.config.{ts,mts,js,mjs,cts,cjs}`, `Makefile`, `justfile`
- **CI workflows:** All blob entries under `.github/workflows/`
- **Nested matches:** Up to 4 nested directories where `package.json` matched in Code Search (plus sibling `vite.config.{ts,mts,js,mjs}`)
- **Monorepo subpackages:** For non-fork repositories with `packages/` or `apps/` directories, a second GraphQL pass fetches `package.json` and `vite.config.{ts,mts,js}` for up to 8 subpackages.

Raw file contents are analyzed in memory and **not committed** to this repository; only the compact classified entry (`repo`, `commit`, `stars`, `monorepo`, `script_hash`, `signals`) is persisted in [`data/sampled_repos.json`](./data/sampled_repos.json).

---

## 3. Inclusion Criteria & Deduplication

### Verified `vite-plus` Dependency
A repository is included in `data/sampled_repos.json` only if:
1. It is **not a fork** (`isFork === false`).
2. `vite-plus` appears as an actual dependency in any inspected `package.json` (`dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`, `pnpm.overrides`, `pnpm.catalog`) or in `pnpm-workspace.yaml` catalog entries. Repositories that merely mention `"vite-plus"` in text or comments are excluded.

### Build-Time Filtering & Clone Deduplication
At build time (`scripts/lib/derive.ts`, exposed via `virtual:render-data`), the following deterministic filters run over `data/sampled_repos.json`:
1. **First-party exclusion:** Repositories owned by `voidzero-dev/*` are excluded so metrics reflect external OSS adoption.
2. **Unforked clone deduplication:** Repositories are sorted by `stars` descending (tie-broken alphabetically by `repo`). Unforked template copies are deduplicated by keeping the highest-starred original:
   - Known unforked derivatives of `pingdotgg/t3code` (flagged with `t3_clone` when root `package.json` references `@t3tools/desktop` or `@t3tools/web`).
   - Exact script + task signature clones (`script_hash`: 12-char SHA-256 of sorted root `package.json` scripts and sorted `run.tasks` names when a repository defines at least 4 root scripts).

---

## 4. Scope & Capability Tier Classification

### Monorepo vs. Single-Package Scope
A repository is classified as a **Monorepo** (`monorepo: true`) if any of the following hold:
- `pnpm-workspace.yaml` declares `packages:`
- Any `package.json` defines a non-empty `workspaces` field
- The repository contains subpackage directories under `packages/` or `apps/`

Otherwise it is classified as **Single Packages**.

### Atomic Signals Extracted per Repository
Each repository's files are statically parsed (with JS/TS comment stripping that preserves string literals) to record atomic boolean signals:

- **Vite+ config (`vite.config.*`):**
  - `run_config`: Contains a Vite+ `run: { ... }` block with `tasks`, `cache`, or `enablePrePostScripts`.
  - `run_tasks`: Defines one or more tasks in `run.tasks` (object literal or variable/helper reference).
  - `depends_on`: At least one task in `run.tasks` declares `dependsOn`.
- **CLI invocations** (scanned across `package.json` `scripts`, `.github/workflows/*`, `Makefile`, `justfile`; README prose is excluded from code metrics):
  - `advanced_cli`: Uses `vp run` / `vpr` with workspace or orchestration flags (`-r`/`--recursive`, `-t`/`--transitive`, `-F`/`--filter`, `pkg#task`, `--parallel`).
  - `simple_cli`: Uses `vp run` / `vpr` without those workspace/orchestration flags.
- **Task caching:**
  - `cache_default_on`: Defines at least one task in `run.tasks` without disabling cache (Vite Task caches configured tasks by default unless `run.cache === false`, `run.cache.tasks === false`, or task `cache: false`).
  - `cache_explicit_task`: Sets `cache: true` or `cache: { input, output, env, untrackedEnv }` (or legacy top-level cache keys) on a task.
  - `cache_root_scripts`: Sets `run.cache: true` or `run.cache: { scripts: true }` (or dynamic expression) at root config level.
  - `cache_cli`: Passes `--cache` to `vp run` / `vpr`.
  - `cache_ci`: Persists `.vite/task-cache` (or `task-cache`) in `.github/workflows/*`.
  - `cache_opt_out`: Has `run.tasks` or `run.cache` configured, has no effective caching enabled, and explicitly disables caching (`cache: false` / `run.cache: false`).

### Mutually Exclusive Capability Tiers (Sum to 100%)
Every deduplicated external `vite-plus` repository is assigned to exactly one tier:

1. **No Vite Task (`no-task`)** — No `run_config`, no `vp run`/`vpr` in code/CI, and no CI `task-cache` (uses built-in `vp` commands such as `vp dev`, `vp build`, `vp check`, `vp test` only).
2. **Task Caching ON (`caching`)** — Uses Vite Task and has at least one effective caching signal (`cache_default_on`, `cache_explicit_task`, `cache_root_scripts`, `cache_cli`, or `cache_ci`).
3. **Uncached Orchestration (`orchestration`)** — Uses Vite Task without effective caching, and uses `advanced_cli` (`-r`, `--filter`, `-t`, `pkg#task`, `--parallel`) or `depends_on`.
4. **Simple `vp run` (Uncached) (`simple`)** — Uses Vite Task without effective caching and without workspace CLI flags or `dependsOn`.

All percentages shown on the page are **shares of deduplicated external OSS repositories depending on `vite-plus`** within the selected scope (`All Packages`, `Monorepos`, or `Single Packages`).

---

## 5. Provenance & Build-Time Derivation

- **Signed data commits:** Manual GitHub Actions refreshes ([`.github/workflows/refresh-data.yml`](./.github/workflows/refresh-data.yml)) commit `data/sampled_repos.json` through GitHub's GraphQL `createCommitOnBranch` mutation so GitHub cryptographically signs every data snapshot (`Verified` badge).
- **Zero stale derived files:** Render data (counts, percentages, tier breakdowns, and top-10 starred repositories per slice) is computed at build time from `data/sampled_repos.json` via `vite.config.ts` (`virtual:render-data`).
- **Commit-pinned verification:** Every repository entry in `data/sampled_repos.json` records an `evidence` location (`<file>#L<line>`) pointing to the exact config, script, workflow, or dependency line proving its classification, and every Top Starred link on the page resolves to `https://github.com/<owner>/<repo>/blob/<commit>/<file>#L<line>`.

---

## 6. Known Limitations

- **Default branch only:** GitHub Code Search indexes only each repository's default branch.
- **Search relevance & pagination cap:** GitHub Code Search caps results at 1,000 hits per query and defaults to relevance ordering; partitioning into 4 file-size strata and fetching multiple pages mitigates—but does not eliminate—star/relevance skew.
- **Static config analysis:** `vite.config.*` files are statically parsed without executing user JavaScript/TypeScript. Dynamically imported or generated task configs outside the inspected files may be missed.
- **Subpackage inspection cap:** At most 8 subdirectories under `packages/` and `apps/` are fetched per monorepo.
