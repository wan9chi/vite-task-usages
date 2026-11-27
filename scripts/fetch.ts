/**
 * Fetch OSS GitHub repositories depending on `vite-plus`, inspect their configs and workflows
 * via GraphQL, classify Vite Task usage signals, and write `data/sampled_repos.json`.
 *
 * Configure sampling depth with `PAGES_PER_STRATUM` (default: 8, max: 10).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { classifyRepo } from "./lib/classify.ts";
import type { SampledRepoEntry, SampledReposData } from "./lib/types.ts";

interface RateLimitInfo {
  remaining?: number;
  reset?: number;
}

interface CodeSearchItem {
  path: string;
  repository: {
    full_name: string;
    private?: boolean;
    fork?: boolean;
  };
}

interface CodeSearchResponse {
  total_count: number;
  items?: CodeSearchItem[];
}

interface DiscoveredRepo {
  full_name: string;
  matched_paths: string[];
}

interface BlobObject {
  text?: string | null;
}

interface TreeEntry {
  name: string;
  type: string;
  object?: BlobObject | null;
}

interface TreeObject {
  entries?: TreeEntry[] | null;
}

interface GraphQLRepoData {
  nameWithOwner: string;
  isFork: boolean;
  stargazerCount: number;
  defaultBranchRef?: {
    name?: string;
    target?: { oid?: string | null } | null;
  } | null;
  workflows?: TreeObject | null;
  pkgs_tree?: TreeObject | null;
  apps_tree?: TreeObject | null;
  [key: string]: unknown;
}

interface GraphQLPayload {
  data?: Record<string, GraphQLRepoData | null> | null;
}

interface FetchedRawRepo {
  full_name: string;
  commit: string;
  isFork: boolean;
  stargazerCount: number;
  subdirs: string[];
  files: Record<string, string>;
}

const STRATA: ReadonlyArray<readonly [name: string, sizeFilter: string]> = [
  ["tiny_small", "size:100..650"],
  ["medium", "size:651..1300"],
  ["large", "size:1301..2800"],
  ["xlarge_mono", "size:>2800"],
];

const ROOT_FILE_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["pkg", "package.json"],
  ["pnpm_ws", "pnpm-workspace.yaml"],
  ["vc_ts", "vite.config.ts"],
  ["vc_mts", "vite.config.mts"],
  ["vc_js", "vite.config.js"],
  ["vc_mjs", "vite.config.mjs"],
  ["vc_cts", "vite.config.cts"],
  ["vc_cjs", "vite.config.cjs"],
  ["makefile", "Makefile"],
  ["justfile", "justfile"],
];

function getPagesPerStratum(): number {
  const raw = process.env.PAGES_PER_STRATUM;
  const parsed = raw ? Number.parseInt(raw, 10) : 5;
  if (Number.isNaN(parsed)) return 5;
  return Math.max(1, Math.min(10, parsed));
}

function runGh(args: string[], maxBuffer = 50 * 1024 * 1024) {
  return spawnSync("gh", args, { encoding: "utf8", maxBuffer });
}

async function ensureCodeSearchBudget(minRemaining = 2): Promise<void> {
  const rl = runGh(["api", "rate_limit", "--jq", ".resources.code_search"]);
  if (rl.status === 0) {
    const info = JSON.parse(rl.stdout) as RateLimitInfo;
    const rem = info.remaining ?? 0;
    const reset = info.reset ?? 0;
    if (rem < minRemaining) {
      const now = Math.floor(Date.now() / 1000);
      const wait = Math.max(3, Math.min(70, reset - now + 3));
      console.error(`  [budget] remaining=${rem}, sleeping ${wait}s until reset...`);
      await sleep(wait * 1000);
    }
  }
}

async function ghApiJson<T>(endpoint: string, maxRetries = 8): Promise<T> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const res = runGh(["api", endpoint]);
    if (res.status === 0) {
      return JSON.parse(res.stdout) as T;
    }
    const stderr = (res.stderr ?? "").trim();
    if (
      stderr.includes("403") ||
      stderr.includes("429") ||
      stderr.toLowerCase().includes("rate limit")
    ) {
      let wait = Math.min(120, 20 * (attempt + 1));
      const retryAfter = /try again in\s+(\d+(?:\.\d+)?)s/i.exec(stderr);
      if (retryAfter) {
        wait = Math.max(5, Math.min(120, Math.ceil(Number(retryAfter[1])) + 2));
      } else {
        const rl = runGh(["api", "rate_limit", "--jq", ".resources.code_search"]);
        if (rl.status === 0) {
          const info = JSON.parse(rl.stdout) as RateLimitInfo;
          const rem = info.remaining ?? 0;
          const reset = info.reset ?? 0;
          const now = Math.floor(Date.now() / 1000);
          if (rem === 0) {
            wait = Math.max(5, Math.min(70, reset - now + 3));
          }
        }
      }
      console.error(
        `  [rate limit] waiting ${wait}s (attempt ${attempt + 1}/${maxRetries}): ${stderr.slice(0, 180)}`,
      );
      await sleep(wait * 1000);
    } else {
      console.error(`  [error] ${stderr}`);
      await sleep(5000);
    }
  }
  throw new Error(`Failed gh api ${endpoint}`);
}

async function runGraphql(query: string, maxRetries = 4): Promise<GraphQLPayload | null> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const res = runGh(["api", "graphql", "-f", `query=${query}`], 100 * 1024 * 1024);
    if (res.status === 0) {
      const payload = JSON.parse(res.stdout) as GraphQLPayload;
      if ("data" in payload) {
        return payload;
      }
    }
    const stderr = (res.stderr ?? "").trim();
    console.error(`  [graphql retry ${attempt + 1}] ${stderr.slice(0, 200)}`);
    await sleep(3000 * (attempt + 1));
  }
  return null;
}

function gqlStr(s: string): string {
  return JSON.stringify(s);
}

function splitOwnerName(fullName: string): [string, string] {
  const idx = fullName.indexOf("/");
  if (idx === -1) {
    throw new Error(`Invalid repository full_name: ${fullName}`);
  }
  return [fullName.slice(0, idx), fullName.slice(idx + 1)];
}

async function discoverRepos(pagesPerStratum: number): Promise<DiscoveredRepo[]> {
  console.log(`=== Step 1/2: Discovering repositories (${pagesPerStratum} pages/stratum) ===`);
  const repos = new Map<string, DiscoveredRepo>();

  for (const [stratumName, sizeFilter] of STRATA) {
    const q = encodeURIComponent(`"vite-plus" filename:package.json ${sizeFilter}`);
    for (let page = 1; page <= pagesPerStratum; page++) {
      await ensureCodeSearchBudget(2);
      const data = await ghApiJson<CodeSearchResponse>(
        `search/code?q=${q}&per_page=100&page=${page}`,
      );
      const items = data.items ?? [];
      console.log(
        `  Stratum ${stratumName} (${sizeFilter}) page ${page}/${pagesPerStratum}: got ${items.length} items`,
      );
      for (const item of items) {
        const repo = item.repository;
        if (repo.private || repo.fork) {
          continue;
        }
        const existing = repos.get(repo.full_name);
        if (!existing) {
          repos.set(repo.full_name, {
            full_name: repo.full_name,
            matched_paths: [item.path],
          });
        } else if (!existing.matched_paths.includes(item.path)) {
          existing.matched_paths.push(item.path);
        }
      }
      if (items.length < 100) {
        break;
      }
      // Stay cleanly below GitHub's 10 req/min Code Search limit to avoid secondary rate limits
      await sleep(7000);
    }
  }

  console.log(`Discovered ${repos.size} unique public non-fork candidate repos.\n`);
  return Array.from(repos.values());
}

function buildRepoFragment(
  alias: string,
  owner: string,
  name: string,
  extraDirs: string[],
): string {
  const extraFields: string[] = [];
  for (const [idx, d] of extraDirs.slice(0, 4).entries()) {
    const prefix = d ? `${d}/` : "";
    extraFields.push(
      `extra_pkg_${idx}: object(expression: ${gqlStr(`HEAD:${prefix}package.json`)}) { ... on Blob { text } }`,
    );
    for (const ext of ["ts", "mts", "js", "mjs"] as const) {
      extraFields.push(
        `extra_vc_${idx}_${ext}: object(expression: ${gqlStr(`HEAD:${prefix}vite.config.${ext}`)}) { ... on Blob { text } }`,
      );
    }
  }
  const extraBlock = extraFields.join("\n    ");

  return `
  ${alias}: repository(owner: ${gqlStr(owner)}, name: ${gqlStr(name)}) {
    nameWithOwner
    isFork
    stargazerCount
    defaultBranchRef {
      name
      target { ... on Commit { oid } }
    }
    pkg: object(expression: "HEAD:package.json") { ... on Blob { text } }
    pnpm_ws: object(expression: "HEAD:pnpm-workspace.yaml") { ... on Blob { text } }
    vc_ts: object(expression: "HEAD:vite.config.ts") { ... on Blob { text } }
    vc_mts: object(expression: "HEAD:vite.config.mts") { ... on Blob { text } }
    vc_js: object(expression: "HEAD:vite.config.js") { ... on Blob { text } }
    vc_mjs: object(expression: "HEAD:vite.config.mjs") { ... on Blob { text } }
    vc_cts: object(expression: "HEAD:vite.config.cts") { ... on Blob { text } }
    vc_cjs: object(expression: "HEAD:vite.config.cjs") { ... on Blob { text } }
    makefile: object(expression: "HEAD:Makefile") { ... on Blob { text } }
    justfile: object(expression: "HEAD:justfile") { ... on Blob { text } }
    workflows: object(expression: "HEAD:.github/workflows") {
      ... on Tree {
        entries {
          name
          type
          object { ... on Blob { text } }
        }
      }
    }
    pkgs_tree: object(expression: "HEAD:packages") {
      ... on Tree {
        entries { name type }
      }
    }
    apps_tree: object(expression: "HEAD:apps") {
      ... on Tree {
        entries { name type }
      }
    }
    ${extraBlock}
  }`;
}

async function fetchSubpackages(
  monorepos: Array<[string, string[]]>,
): Promise<Record<string, Record<string, string>>> {
  const results: Record<string, Record<string, string>> = {};
  const batchSize = 10;

  for (let i = 0; i < monorepos.length; i += batchSize) {
    const batch = monorepos.slice(i, i + batchSize);
    const frags: string[] = [];

    for (const [bIdx, [fullName, subdirs]] of batch.entries()) {
      const [owner, name] = splitOwnerName(fullName);
      const fields: string[] = [];
      for (const [sIdx, sub] of subdirs.slice(0, 8).entries()) {
        fields.push(
          `sp_pkg_${sIdx}: object(expression: ${gqlStr(`HEAD:${sub}/package.json`)}) { ... on Blob { text } }`,
        );
        fields.push(
          `sp_vts_${sIdx}: object(expression: ${gqlStr(`HEAD:${sub}/vite.config.ts`)}) { ... on Blob { text } }`,
        );
        fields.push(
          `sp_vmts_${sIdx}: object(expression: ${gqlStr(`HEAD:${sub}/vite.config.mts`)}) { ... on Blob { text } }`,
        );
        fields.push(
          `sp_vjs_${sIdx}: object(expression: ${gqlStr(`HEAD:${sub}/vite.config.js`)}) { ... on Blob { text } }`,
        );
      }
      frags.push(
        `  r${bIdx}: repository(owner: ${gqlStr(owner)}, name: ${gqlStr(name)}) {\n    nameWithOwner\n    ${fields.join("\n    ")}\n  }`,
      );
    }

    const payload = await runGraphql(`query {\n${frags.join("\n")}\n}`);
    if (!payload?.data) {
      continue;
    }

    for (const [bIdx, [fullName, subdirs]] of batch.entries()) {
      const rdata = payload.data[`r${bIdx}`];
      if (!rdata) {
        continue;
      }
      const subFiles: Record<string, string> = {};
      for (const [sIdx, sub] of subdirs.slice(0, 8).entries()) {
        const entries: Array<[string, string]> = [
          [`sp_pkg_${sIdx}`, `${sub}/package.json`],
          [`sp_vts_${sIdx}`, `${sub}/vite.config.ts`],
          [`sp_vmts_${sIdx}`, `${sub}/vite.config.mts`],
          [`sp_vjs_${sIdx}`, `${sub}/vite.config.js`],
        ];
        for (const [key, fname] of entries) {
          const blob = rdata[key] as BlobObject | null | undefined;
          if (blob?.text) {
            subFiles[fname] = blob.text;
          }
        }
      }
      results[fullName] = subFiles;
    }

    console.log(
      `  [subpkgs] fetched ${Math.min(i + batchSize, monorepos.length)}/${monorepos.length} monorepos`,
    );
  }

  return results;
}

async function fetchAndClassify(repoList: DiscoveredRepo[]): Promise<SampledRepoEntry[]> {
  console.log(`=== Step 2/2: Inspecting ${repoList.length} repos via GraphQL ===`);

  const fetched = new Map<string, FetchedRawRepo>();
  const batchSize = 12;

  for (let i = 0; i < repoList.length; i += batchSize) {
    const batch = repoList.slice(i, i + batchSize);
    const frags: string[] = [];

    for (const [idx, r] of batch.entries()) {
      const [owner, name] = splitOwnerName(r.full_name);
      const extraDirs: string[] = [];
      for (const p of r.matched_paths) {
        if (p !== "package.json" && p.endsWith("/package.json")) {
          const d = p.slice(0, -"/package.json".length);
          if (!extraDirs.includes(d)) {
            extraDirs.push(d);
          }
        }
      }
      frags.push(buildRepoFragment(`r${idx}`, owner, name, extraDirs));
    }

    const payload = await runGraphql(`query {\n${frags.join("\n")}\n}`);
    if (!payload?.data) {
      console.error(`  [warn] batch ${i} failed completely, skipping`);
      continue;
    }

    for (const [idx, r] of batch.entries()) {
      const rdata = payload.data[`r${idx}`];
      const commit = rdata?.defaultBranchRef?.target?.oid;
      if (!rdata || !commit) {
        continue;
      }

      const files: Record<string, string> = {};
      for (const [field, fname] of ROOT_FILE_FIELDS) {
        const blob = rdata[field] as BlobObject | null | undefined;
        if (blob && typeof blob === "object" && typeof blob.text === "string") {
          files[fname] = blob.text;
        }
      }

      const wf = rdata.workflows;
      if (wf?.entries) {
        for (const ent of wf.entries) {
          if (ent.type === "blob" && ent.object && typeof ent.object.text === "string") {
            files[`.github/workflows/${ent.name}`] = ent.object.text;
          }
        }
      }

      const extraDirs: string[] = [];
      for (const p of r.matched_paths) {
        if (p !== "package.json" && p.endsWith("/package.json")) {
          const d = p.slice(0, -"/package.json".length);
          if (!extraDirs.includes(d)) {
            extraDirs.push(d);
          }
        }
      }
      for (const [eIdx, d] of extraDirs.slice(0, 4).entries()) {
        const blob = rdata[`extra_pkg_${eIdx}`] as BlobObject | null | undefined;
        if (blob && typeof blob.text === "string") {
          files[`${d}/package.json`] = blob.text;
        }
        for (const ext of ["ts", "mts", "js", "mjs"] as const) {
          const vblob = rdata[`extra_vc_${eIdx}_${ext}`] as BlobObject | null | undefined;
          if (vblob && typeof vblob.text === "string") {
            files[`${d}/vite.config.${ext}`] = vblob.text;
          }
        }
      }

      const subdirs: string[] = [];
      const treePairs: ReadonlyArray<readonly [string, "pkgs_tree" | "apps_tree"]> = [
        ["packages", "pkgs_tree"],
        ["apps", "apps_tree"],
      ];
      for (const [parent, key] of treePairs) {
        const tr = rdata[key];
        if (tr?.entries) {
          for (const ent of tr.entries) {
            if (ent.type === "tree") {
              const sub = `${parent}/${ent.name}`;
              if (!extraDirs.includes(sub)) {
                subdirs.push(sub);
              }
            }
          }
        }
      }

      fetched.set(rdata.nameWithOwner, {
        full_name: rdata.nameWithOwner,
        commit,
        isFork: rdata.isFork,
        stargazerCount: rdata.stargazerCount,
        subdirs,
        files,
      });
    }

    console.log(
      `  [root] fetched ${Math.min(i + batchSize, repoList.length)}/${repoList.length} (ok: ${fetched.size})`,
    );
  }

  const monorepos: Array<[string, string[]]> = Array.from(fetched.values())
    .filter((d) => !d.isFork && d.subdirs.length > 0)
    .map((d) => [d.full_name, d.subdirs]);

  console.log(`  Fetching subpackage configs for ${monorepos.length} monorepos...`);
  const subMap = await fetchSubpackages(monorepos);
  for (const [fn, sfiles] of Object.entries(subMap)) {
    const target = fetched.get(fn);
    if (target) {
      Object.assign(target.files, sfiles);
    }
  }

  const classified: SampledRepoEntry[] = [];
  for (const raw of fetched.values()) {
    const entry = classifyRepo(raw);
    if (entry) {
      classified.push(entry);
    }
  }

  classified.sort((a, b) => a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()));
  return classified;
}

async function main(): Promise<void> {
  mkdirSync("data", { recursive: true });
  const pagesPerStratum = getPagesPerStratum();
  const candidates = await discoverRepos(pagesPerStratum);
  const repos = await fetchAndClassify(candidates);

  const out: SampledReposData = {
    collected_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    repos,
  };

  writeFileSync("data/sampled_repos.json", JSON.stringify(out, null, 2) + "\n");
  console.log(`\nSaved ${repos.length} classified repos to data/sampled_repos.json`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
