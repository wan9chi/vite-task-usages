# Vite Task Adoption in `vite-plus` Projects

Interactive breakdown of how open-source repositories depending on [`vite-plus`](https://viteplus.dev) adopt **Vite Task** (`vp run` / `vpr`, workspace orchestration, and task caching).

- **Live Page:** https://vite-task-usages.wan9chi.workers.dev
- **Methodology:** [METHODOLOGY.md](./METHODOLOGY.md)
- **Dataset:** [`data/sampled_repos.json`](./data/sampled_repos.json)

## How It Works

1. **Single source of truth ([`data/sampled_repos.json`](./data/sampled_repos.json)):** Stores only the fetch timestamp and one compact entry per verified `vite-plus` repository (`repo`, audited `commit` SHA, `stars`, `monorepo`, optional `script_hash`, and atomic `signals[]`)—no raw file blobs or precomputed summary statistics.
2. **Build-time derivation (`virtual:render-data`):** [`vite.config.ts`](./vite.config.ts) runs [`scripts/lib/derive.ts`](./scripts/lib/derive.ts) during `vp build` / `vp dev` to deduplicate clones and compute all percentages, capability tiers, KPIs, and top-starred repositories per category.
3. **Manual GitHub-signed refresh + Cloudflare deployment via [Void](https://void.cloud):**
   - [`.github/workflows/refresh-data.yml`](./.github/workflows/refresh-data.yml) (`workflow_dispatch`) fetches fresh data, runs offline verification, commits `data/sampled_repos.json` via GitHub's GraphQL `createCommitOnBranch` mutation (automatically GPG-signed by GitHub with a **Verified** badge), and invokes [`.github/workflows/void-deploy.yml`](./.github/workflows/void-deploy.yml).
   - [`.github/workflows/void-deploy.yml`](./.github/workflows/void-deploy.yml) builds the static site and deploys it to Cloudflare Workers using `vpx void deploy --platform cloudflare --dir dist --skip-build`.

## Scripts

```sh
vp install        # Install dependencies
vp dev            # Run local dev server (derives render data live from data/sampled_repos.json)
vp build          # Build static site into dist/
vp run analyze    # Print offline verification summary from data/sampled_repos.json
vp run fetch      # Re-fetch and classify repos from GitHub (requires `gh` auth; set PAGES_PER_STRATUM=1..10)
```

## GitHub Actions Setup

To enable automated Cloudflare deployments from GitHub Actions:

1. Add a **`CLOUDFLARE_API_TOKEN`** repository secret with **Workers Editor** permission (or **Workers Admin** for first-time provisioning).
2. *(Optional)* Add **`CLOUDFLARE_ACCOUNT_ID`** if your token spans multiple Cloudflare accounts, and **`GH_FETCH_TOKEN`** (read-only public repo PAT) if you want a dedicated token for `vp run fetch` instead of `GITHUB_TOKEN`.

## License

[MIT](./LICENSE)
