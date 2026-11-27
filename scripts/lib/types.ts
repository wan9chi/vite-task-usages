export type Signal =
  | "run_config"
  | "run_tasks"
  | "depends_on"
  | "simple_cli"
  | "advanced_cli"
  | "cache_default_on"
  | "cache_explicit_task"
  | "cache_root_scripts"
  | "cache_cli"
  | "cache_ci"
  | "cache_opt_out"
  | "t3_clone";

export type CategoryId = "no-task" | "simple" | "orchestration" | "caching";

export type ScopeKey = "all" | "monorepos" | "single";

export interface SampledRepoEntry {
  repo: string;
  commit: string;
  stars: number;
  monorepo?: true;
  script_hash?: string;
  signals?: Signal[];
  evidence?: string;
}

export interface SampledReposData {
  collected_at: string;
  repos: SampledRepoEntry[];
}

export interface CountPct {
  count: number;
  pct: number;
}

export interface CacheMechanismStat {
  count: number;
  pctOfAll: number;
  shareOfCached: number;
}

export interface TopRepoItem {
  repo: string;
  commit: string;
  stars: number;
  evidence?: string;
}

export interface CategorySlice {
  id: CategoryId;
  name: string;
  desc: string;
  count: number;
  pct: number;
  topRepos: TopRepoItem[];
}

export interface ScopeRenderData {
  key: ScopeKey;
  label: string;
  n: number;
  anyViteTask: CountPct;
  taskCachingOn: CountPct;
  taskCachingShareOfUsersPct: number;
  explicitOptOut: CountPct;
  slices: CategorySlice[];
  cachingBreakdown: {
    dependsOn: CountPct;
    workspaceNoDependsOn: CountPct;
    simpleOrConfigOnly: CountPct;
    mechanisms: {
      rootRunCache: CacheMechanismStat;
      explicitTaskConfig: CacheMechanismStat;
      defaultOnTask: CacheMechanismStat;
      cliOrCiOnly: CacheMechanismStat;
      ciTaskCache: CacheMechanismStat;
    };
  };
}

export interface RenderData {
  collectedAt: string;
  totalSampled: number;
  deduplicatedCount: number;
  removedT3Clones: number;
  removedScriptDuplicates: number;
  repoUrl: string;
  methodologyUrl: string;
  scopes: Record<ScopeKey, ScopeRenderData>;
}
