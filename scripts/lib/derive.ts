import type {
  CacheMechanismStat,
  CategoryId,
  CountPct,
  RenderData,
  SampledRepoEntry,
  SampledReposData,
  ScopeKey,
  ScopeRenderData,
  Signal,
  TopRepoItem,
} from "./types.ts";

const TOP_REPOS_LIMIT = 10;

function round(n: number, digits = 1): number {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function pctOf(count: number, total: number): number {
  return total > 0 ? round((count / total) * 100, 1) : 0;
}

function countPct(count: number, total: number): CountPct {
  return { count, pct: pctOf(count, total) };
}

function hasSignal(repo: SampledRepoEntry, signal: Signal): boolean {
  return repo.signals?.includes(signal) ?? false;
}

function usesViteTask(r: SampledRepoEntry): boolean {
  return (
    hasSignal(r, "run_config") ||
    hasSignal(r, "simple_cli") ||
    hasSignal(r, "advanced_cli") ||
    hasSignal(r, "cache_ci")
  );
}

function usesTaskCaching(r: SampledRepoEntry): boolean {
  return (
    hasSignal(r, "cache_default_on") ||
    hasSignal(r, "cache_explicit_task") ||
    hasSignal(r, "cache_root_scripts") ||
    hasSignal(r, "cache_cli") ||
    hasSignal(r, "cache_ci")
  );
}

export function classifyCategory(r: SampledRepoEntry): CategoryId {
  if (!usesViteTask(r)) {
    return "no-task";
  }
  if (usesTaskCaching(r)) {
    return "caching";
  }
  if (hasSignal(r, "advanced_cli") || hasSignal(r, "depends_on")) {
    return "orchestration";
  }
  return "simple";
}

function deduplicate(repos: SampledRepoEntry[]): {
  deduped: SampledRepoEntry[];
  removedT3Clones: number;
  removedScriptDuplicates: number;
} {
  const external = repos.filter((r) => !r.repo.toLowerCase().startsWith("voidzero-dev/"));
  const sorted = [...external].sort((a, b) => b.stars - a.stars || a.repo.localeCompare(b.repo));

  let removedT3Clones = 0;
  let removedScriptDuplicates = 0;
  const seenScriptHashes = new Set<string>();
  const deduped: SampledRepoEntry[] = [];

  for (const r of sorted) {
    if (hasSignal(r, "t3_clone")) {
      removedT3Clones += 1;
      continue;
    }
    if (r.script_hash) {
      if (seenScriptHashes.has(r.script_hash)) {
        removedScriptDuplicates += 1;
        continue;
      }
      seenScriptHashes.add(r.script_hash);
    }
    deduped.push(r);
  }

  return { deduped, removedT3Clones, removedScriptDuplicates };
}

function toTopRepos(group: SampledRepoEntry[]): TopRepoItem[] {
  return [...group]
    .sort((a, b) => b.stars - a.stars || a.repo.localeCompare(b.repo))
    .slice(0, TOP_REPOS_LIMIT)
    .map((r) => ({
      repo: r.repo,
      commit: r.commit,
      stars: r.stars,
      ...(r.evidence ? { evidence: r.evidence } : {}),
    }));
}

function buildScope(key: ScopeKey, label: string, subset: SampledRepoEntry[]): ScopeRenderData {
  const n = subset.length;
  const groups: Record<CategoryId, SampledRepoEntry[]> = {
    "no-task": [],
    simple: [],
    orchestration: [],
    caching: [],
  };

  for (const r of subset) {
    groups[classifyCategory(r)].push(r);
  }

  const cached = groups.caching;
  const cachedTotal = cached.length;
  const anyTaskCount = n - groups["no-task"].length;
  const optOutCount = subset.filter((r) => hasSignal(r, "cache_opt_out")).length;

  const cDep = cached.filter((r) => hasSignal(r, "depends_on")).length;
  const cWsNoDep = cached.filter(
    (r) => !hasSignal(r, "depends_on") && hasSignal(r, "advanced_cli"),
  ).length;
  const cSimpleOnly = cachedTotal - cDep - cWsNoDep;

  const mDef = cached.filter(
    (r) => hasSignal(r, "cache_default_on") && !hasSignal(r, "cache_explicit_task"),
  ).length;
  const mExp = cached.filter((r) => hasSignal(r, "cache_explicit_task")).length;
  const mRoot = cached.filter(
    (r) =>
      hasSignal(r, "cache_root_scripts") &&
      !hasSignal(r, "cache_default_on") &&
      !hasSignal(r, "cache_explicit_task"),
  ).length;
  const mCliCi = cached.filter(
    (r) =>
      !(
        hasSignal(r, "cache_default_on") ||
        hasSignal(r, "cache_explicit_task") ||
        hasSignal(r, "cache_root_scripts")
      ),
  ).length;
  const ciCacheCount = subset.filter((r) => hasSignal(r, "cache_ci")).length;

  const mechStat = (count: number): CacheMechanismStat => ({
    count,
    pctOfAll: pctOf(count, n),
    shareOfCached: pctOf(count, cachedTotal),
  });

  return {
    key,
    label,
    n,
    anyViteTask: countPct(anyTaskCount, n),
    taskCachingOn: countPct(cachedTotal, n),
    taskCachingShareOfUsersPct: pctOf(cachedTotal, anyTaskCount),
    explicitOptOut: countPct(optOutCount, n),
    slices: [
      {
        id: "no-task",
        name: "No Vite Task",
        desc: "Built-in vp commands only",
        count: groups["no-task"].length,
        pct: pctOf(groups["no-task"].length, n),
        topRepos: toTopRepos(groups["no-task"]),
      },
      {
        id: "simple",
        name: "Simple vp run (Uncached)",
        desc: "Script runner without workspace flags or caching",
        count: groups.simple.length,
        pct: pctOf(groups.simple.length, n),
        topRepos: toTopRepos(groups.simple),
      },
      {
        id: "orchestration",
        name: "Uncached Orchestration",
        desc: "Workspace -r, --filter, or dependsOn without caching",
        count: groups.orchestration.length,
        pct: pctOf(groups.orchestration.length, n),
        topRepos: toTopRepos(groups.orchestration),
      },
      {
        id: "caching",
        name: "Task Caching ON",
        desc: "Effective task caching enabled",
        count: cachedTotal,
        pct: pctOf(cachedTotal, n),
        topRepos: toTopRepos(cached),
      },
    ],
    cachingBreakdown: {
      dependsOn: countPct(cDep, n),
      workspaceNoDependsOn: countPct(cWsNoDep, n),
      simpleOrConfigOnly: countPct(cSimpleOnly, n),
      mechanisms: {
        rootRunCache: mechStat(mRoot),
        explicitTaskConfig: mechStat(mExp),
        defaultOnTask: mechStat(mDef),
        cliOrCiOnly: mechStat(mCliCi),
        ciTaskCache: mechStat(ciCacheCount),
      },
    },
  };
}

export interface DeriveLinks {
  repoUrl?: string;
  methodologyUrl?: string;
}

export function deriveRenderData(data: SampledReposData, links: DeriveLinks = {}): RenderData {
  const { deduped, removedT3Clones, removedScriptDuplicates } = deduplicate(data.repos);
  const monorepos = deduped.filter((r) => Boolean(r.monorepo));
  const single = deduped.filter((r) => !r.monorepo);
  const repoUrl = links.repoUrl ?? "https://github.com/wan9chi/vite-task-usages";
  const methodologyUrl = links.methodologyUrl ?? `${repoUrl}/blob/main/METHODOLOGY.md`;

  return {
    collectedAt: data.collected_at,
    totalSampled: data.repos.length,
    deduplicatedCount: deduped.length,
    removedT3Clones,
    removedScriptDuplicates,
    repoUrl,
    methodologyUrl,
    scopes: {
      all: buildScope("all", "All Packages", deduped),
      monorepos: buildScope("monorepos", "Monorepos", monorepos),
      single: buildScope("single", "Single Packages", single),
    },
  };
}
