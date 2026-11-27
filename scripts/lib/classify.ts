import { createHash } from "node:crypto";
import type { SampledRepoEntry, Signal } from "./types.ts";

type CacheMode = "default_on" | "explicit_true" | "explicit_config" | "explicit_false";
type TaskKind = "string" | "array" | "object" | "other";
type RootCacheSetting = "true" | "false" | "obj" | "dynamic" | null;
type SourceType = "package_json" | "workflow" | "makefile";

interface TaskInfo {
  name: string;
  kind: TaskKind;
  has_depends_on: boolean;
  cache_mode: CacheMode;
}

interface ViteConfigAnalysis {
  path: string;
  has_run_config: boolean;
  has_dynamic_tasks_ref: boolean;
  root_cache_setting: RootCacheSetting;
  root_cache_scripts: boolean | null;
  root_cache_tasks: boolean | null;
  tasks: TaskInfo[];
}

interface VpRunInvocation {
  is_simple_cli: boolean;
  is_advanced_cli: boolean;
  has_cache_flag: boolean;
}

export interface RawRepoInput {
  full_name: string;
  commit: string;
  isFork: boolean;
  stargazerCount: number;
  subdirs: string[];
  files: Record<string, string>;
}

const CACHE_KEY_NAMES = ["input", "output", "env", "untrackedEnv"] as const;
const VP_RUN_CMD_RE = /(?:^|[\s;&|`('"$])(?:vp\s+run|vpr)\b([^\n;&|`'")]*)/gm;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

/** Remove // line comments and /* *\/ block comments while preserving string literals. */
function stripJsComments(code: string): string {
  const out: string[] = [];
  let i = 0;
  const n = code.length;
  let inStr: string | null = null;

  while (i < n) {
    const ch = code[i];
    if (inStr !== null) {
      out.push(ch);
      if (ch === "\\" && i + 1 < n) {
        out.push(code[i + 1]);
        i += 2;
        continue;
      }
      if (ch === inStr) {
        inStr = null;
      }
      i += 1;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      inStr = ch;
      out.push(ch);
      i += 1;
    } else if (ch === "/" && i + 1 < n && code[i + 1] === "/") {
      while (i < n && code[i] !== "\n") {
        i += 1;
      }
    } else if (ch === "/" && i + 1 < n && code[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(code[i] === "*" && code[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
    } else {
      out.push(ch);
      i += 1;
    }
  }
  return out.join("");
}

/** Given index of '{', return substring through matching '}'. */
function extractBalancedBlock(text: string, startBraceIdx: number): string {
  let depth = 0;
  let inStr: string | null = null;
  let i = startBraceIdx;
  const n = text.length;

  while (i < n) {
    const ch = text[i];
    if (inStr !== null) {
      if (ch === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === inStr) {
        inStr = null;
      }
    } else if (ch === "'" || ch === '"' || ch === "`") {
      inStr = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startBraceIdx, i + 1);
      }
    }
    i += 1;
  }
  return text.slice(startBraceIdx);
}

/** Find balanced { ... } values for a key inside a JS/TS object literal. */
function findTopLevelKeyBlocks(objText: string, key: string): string[] {
  const results: string[] = [];
  const pattern = new RegExp(`(?:^|[,{\\n\\s])["']?${escapeRegExp(key)}["']?\\s*:\\s*\\{`, "g");
  for (const m of objText.matchAll(pattern)) {
    const braceIdx = m.index + m[0].length - 1;
    results.push(extractBalancedBlock(objText, braceIdx));
  }
  return results;
}

function parseTasksObject(tasksBlock: string): TaskInfo[] {
  if (!tasksBlock.startsWith("{")) {
    return [];
  }
  const inner = tasksBlock.endsWith("}") ? tasksBlock.slice(1, -1) : tasksBlock.slice(1);
  const tasks: TaskInfo[] = [];
  let i = 0;
  const n = inner.length;
  const identRe = /[A-Za-z0-9_$-]+/y;

  while (i < n) {
    while (i < n && " \t\r\n,".includes(inner[i])) {
      i += 1;
    }
    if (i >= n) {
      break;
    }

    let key: string;
    if (inner[i] === "'" || inner[i] === '"') {
      const q = inner[i];
      let j = i + 1;
      while (j < n && inner[j] !== q) {
        j += inner[j] === "\\" ? 2 : 1;
      }
      key = inner.slice(i + 1, j);
      i = j + 1;
    } else {
      identRe.lastIndex = i;
      const m = identRe.exec(inner);
      if (!m) {
        i += 1;
        continue;
      }
      key = m[0];
      i += key.length;
    }

    while (i < n && " \t\r\n".includes(inner[i])) {
      i += 1;
    }
    if (i >= n || inner[i] !== ":") {
      while (i < n && inner[i] !== ",") {
        i += 1;
      }
      continue;
    }
    i += 1;
    while (i < n && " \t\r\n".includes(inner[i])) {
      i += 1;
    }
    if (i >= n) {
      break;
    }

    const valStart = i;
    let raw: string;
    let kind: TaskKind;

    if (inner[i] === "{") {
      raw = extractBalancedBlock(inner, i);
      i += raw.length;
      kind = "object";
    } else if (inner[i] === "[") {
      let depth = 0;
      let inStr: string | null = null;
      let j = i;
      while (j < n) {
        const ch = inner[j];
        if (inStr !== null) {
          if (ch === "\\" && j + 1 < n) {
            j += 2;
            continue;
          }
          if (ch === inStr) {
            inStr = null;
          }
        } else if (ch === "'" || ch === '"' || ch === "`") {
          inStr = ch;
        } else if (ch === "[") {
          depth += 1;
        } else if (ch === "]") {
          depth -= 1;
          if (depth === 0) {
            j += 1;
            break;
          }
        }
        j += 1;
      }
      raw = inner.slice(valStart, j);
      i = j;
      kind = "array";
    } else if (inner[i] === "'" || inner[i] === '"' || inner[i] === "`") {
      const q = inner[i];
      let j = i + 1;
      while (j < n && inner[j] !== q) {
        j += inner[j] === "\\" && j + 1 < n ? 2 : 1;
      }
      raw = inner.slice(valStart, j + 1);
      i = j + 1;
      kind = "string";
    } else {
      let j = i;
      let depth = 0;
      while (j < n) {
        const ch = inner[j];
        if ("({[".includes(ch)) {
          depth += 1;
        } else if (")}]".includes(ch)) {
          if (depth === 0) {
            break;
          }
          depth -= 1;
        } else if (ch === "," && depth === 0) {
          break;
        }
        j += 1;
      }
      raw = inner.slice(valStart, j).trim();
      i = j;
      kind = "other";
    }

    const tinfo: TaskInfo = {
      name: key,
      kind,
      has_depends_on: false,
      cache_mode: "default_on",
    };

    if (kind === "object") {
      if (/\bdependsOn\s*:/.test(raw)) {
        tinfo.has_depends_on = true;
      }

      const mCacheBool = /\bcache\s*:\s*(true|false)\b/.exec(raw);
      const mCacheObj = /\bcache\s*:\s*\{/.exec(raw);
      const hasLegacyKeys = CACHE_KEY_NAMES.some((k) => new RegExp(`\\b${k}\\s*:`).test(raw));

      if (mCacheBool) {
        tinfo.cache_mode = mCacheBool[1] === "false" ? "explicit_false" : "explicit_true";
      } else if (mCacheObj || hasLegacyKeys) {
        tinfo.cache_mode = "explicit_config";
      }
    }

    tasks.push(tinfo);
  }

  return tasks;
}

function analyzeViteConfig(path: string, content: string): ViteConfigAnalysis {
  const clean = stripJsComments(content);
  const runBlocks = findTopLevelKeyBlocks(clean, "run");
  const validRunBlocks = runBlocks.filter((blk) =>
    /\b(tasks|cache|enablePrePostScripts)\s*:/.test(blk),
  );

  const hasRunConfig = validRunBlocks.length > 0;
  let rootCacheSetting: RootCacheSetting = null;
  let rootCacheScripts: boolean | null = null;
  let rootCacheTasks: boolean | null = null;
  let hasDynamicTasksRef = false;
  const allTasks: TaskInfo[] = [];

  for (const blk of validRunBlocks) {
    let blkNoTasks = blk;
    const taskBlocks = findTopLevelKeyBlocks(blk, "tasks");
    for (const tb of taskBlocks) {
      blkNoTasks = blkNoTasks.replaceAll(tb, "{}");
      allTasks.push(...parseTasksObject(tb));
    }
    if (taskBlocks.length === 0 && /\btasks\s*:\s*[A-Za-z_$]/.test(blk)) {
      hasDynamicTasksRef = true;
    }

    const mRcBool = /\bcache\s*:\s*(true|false)\b/.exec(blkNoTasks);
    const mRcObj = /\bcache\s*:\s*\{/.exec(blkNoTasks);
    const mRcDyn = /\bcache\s*:\s*[^,}\n]+/.exec(blkNoTasks);

    if (mRcBool) {
      const val = mRcBool[1] as "true" | "false";
      rootCacheSetting = val;
      rootCacheScripts = val === "true";
      rootCacheTasks = val === "true";
    } else if (mRcObj) {
      rootCacheSetting = "obj";
      const cblk = extractBalancedBlock(blkNoTasks, mRcObj.index + mRcObj[0].length - 1);
      const ms = /\bscripts\s*:\s*(true|false)\b/.exec(cblk);
      const mt = /\btasks\s*:\s*(true|false)\b/.exec(cblk);
      if (ms) {
        rootCacheScripts = ms[1] === "true";
      }
      if (mt) {
        rootCacheTasks = mt[1] === "true";
      }
    } else if (mRcDyn) {
      rootCacheSetting = "dynamic";
      rootCacheScripts = true;
      rootCacheTasks = true;
    }
  }

  return {
    path,
    has_run_config: hasRunConfig,
    has_dynamic_tasks_ref: hasDynamicTasksRef,
    root_cache_setting: rootCacheSetting,
    root_cache_scripts: rootCacheScripts,
    root_cache_tasks: rootCacheTasks,
    tasks: allTasks,
  };
}

function extractVpRunInvocations(text: string, _sourceType: SourceType): VpRunInvocation[] {
  const invocations: VpRunInvocation[] = [];
  for (const m of text.matchAll(VP_RUN_CMD_RE)) {
    const args = m[1].trim();
    const tokens = args ? args.split(/\s+/) : [];
    const hasRecursive = tokens.some(
      (t) =>
        t === "-r" ||
        t === "--recursive" ||
        (t.startsWith("-") && !t.startsWith("--") && t.slice(1).includes("r")),
    );
    const hasTransitive = tokens.some((t) => t === "-t" || t === "--transitive");
    const hasFilter = tokens.some(
      (t) => t === "-F" || t === "--filter" || t.startsWith("--filter="),
    );
    const hasPkgHash = tokens.some(
      (t) => t.includes("#") && !t.startsWith("#") && !t.startsWith("-"),
    );
    const hasCacheFlag = tokens.some((t) => t === "--cache");
    const hasParallel = tokens.some((t) => t === "--parallel");

    const isAdvancedCli = hasRecursive || hasTransitive || hasFilter || hasPkgHash || hasParallel;
    invocations.push({
      is_simple_cli: !isAdvancedCli,
      is_advanced_cli: isAdvancedCli,
      has_cache_flag: hasCacheFlag,
    });
  }
  return invocations;
}

function checkVitePlusDependency(files: Record<string, string>): {
  isDep: boolean;
  isMonorepo: boolean;
} {
  let isDep = false;
  let isMonorepo = false;

  if ("pnpm-workspace.yaml" in files) {
    const wsText = files["pnpm-workspace.yaml"];
    if (/^\s*packages\s*:/m.test(wsText)) {
      isMonorepo = true;
    }
    if (/['"]?vite-plus['"]?\s*:\s*['"]?([^\s'"#]+)/.test(wsText)) {
      isDep = true;
    }
  }

  const depFields = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const;

  for (const [path, text] of Object.entries(files)) {
    if (!path.endsWith("package.json")) {
      continue;
    }
    let pkg: unknown;
    try {
      pkg = JSON.parse(text);
    } catch {
      continue;
    }
    if (!isPlainRecord(pkg)) {
      continue;
    }

    const workspaces = pkg.workspaces;
    if (
      (Array.isArray(workspaces) && workspaces.length > 0) ||
      (isPlainRecord(workspaces) && Object.keys(workspaces).length > 0) ||
      (typeof workspaces === "string" && workspaces.length > 0)
    ) {
      isMonorepo = true;
    }

    for (const depField of depFields) {
      const deps = pkg[depField];
      if (isPlainRecord(deps) && "vite-plus" in deps) {
        isDep = true;
      }
    }

    const pnpmSec = pkg.pnpm;
    if (isPlainRecord(pnpmSec)) {
      for (const sub of ["overrides", "catalog"] as const) {
        const subMap = pnpmSec[sub];
        if (isPlainRecord(subMap) && "vite-plus" in subMap) {
          isDep = true;
        }
      }
    }
  }

  return { isDep, isMonorepo };
}

/**
 * Classify a fetched repository into a compact SampledRepoEntry.
 * Returns null for forks or repositories that do not actually depend on `vite-plus`.
 */
export function classifyRepo(input: RawRepoInput): SampledRepoEntry | null {
  if (input.isFork) {
    return null;
  }

  const files = input.files ?? {};
  let { isDep, isMonorepo } = checkVitePlusDependency(files);
  if (!isDep) {
    return null;
  }

  if (input.subdirs.length > 0) {
    isMonorepo = true;
  }

  const vcAnalyses: ViteConfigAnalysis[] = [];
  for (const [path, text] of Object.entries(files)) {
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (/^vite\.config\.(ts|mts|js|mjs|cts|cjs)$/.test(base)) {
      vcAnalyses.push(analyzeViteConfig(path, text));
    }
  }

  const hasRunConfig = vcAnalyses.some((v) => v.has_run_config);
  const hasDynamicTasksRef = vcAnalyses.some((v) => v.has_dynamic_tasks_ref);
  const allTasks = vcAnalyses.flatMap((v) => v.tasks);
  const hasRunTasks = allTasks.length > 0 || hasDynamicTasksRef;

  const rootVcs = vcAnalyses.filter((v) => !v.path.includes("/"));
  const rootCacheSetting =
    rootVcs.find((v) => v.root_cache_setting !== null)?.root_cache_setting ?? null;
  const rootCacheScripts =
    rootVcs.find((v) => v.root_cache_scripts !== null)?.root_cache_scripts ?? null;
  const rootCacheTasks = rootVcs.find((v) => v.root_cache_tasks !== null)?.root_cache_tasks ?? null;

  const codeInvocations: VpRunInvocation[] = [];
  let ciCachesTaskCache = false;

  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith("package.json")) {
      try {
        const pkg = JSON.parse(text) as unknown;
        if (isPlainRecord(pkg) && isPlainRecord(pkg.scripts)) {
          for (const scmd of Object.values(pkg.scripts)) {
            if (typeof scmd === "string") {
              codeInvocations.push(...extractVpRunInvocations(scmd, "package_json"));
            }
          }
        }
      } catch {
        // ignore malformed package.json
      }
    } else if (path.startsWith(".github/workflows/")) {
      codeInvocations.push(...extractVpRunInvocations(text, "workflow"));
      if (text.includes(".vite/task-cache") || text.includes("task-cache")) {
        ciCachesTaskCache = true;
      }
    } else if (path === "Makefile" || path === "justfile") {
      codeInvocations.push(...extractVpRunInvocations(text, "makefile"));
    }
  }

  const hasSimpleCli = codeInvocations.some((inv) => inv.is_simple_cli);
  const hasAdvancedCli = codeInvocations.some((inv) => inv.is_advanced_cli);
  const hasCliCacheFlag = codeInvocations.some((inv) => inv.has_cache_flag);
  const hasDependsOn = allTasks.some((t) => t.has_depends_on);

  const globalTasksCacheDisabled = rootCacheTasks === false;
  let cachedTasksDefaultOn = 0;
  let cachedTasksExplicit = 0;
  let uncachedTasks = 0;

  for (const t of allTasks) {
    if (globalTasksCacheDisabled || t.cache_mode === "explicit_false") {
      uncachedTasks += 1;
    } else if (t.cache_mode === "default_on") {
      cachedTasksDefaultOn += 1;
    } else {
      cachedTasksExplicit += 1;
    }
  }

  const cacheDefaultOn =
    cachedTasksDefaultOn > 0 || (hasDynamicTasksRef && !globalTasksCacheDisabled);
  const cacheExplicitTask = cachedTasksExplicit > 0;
  const cacheRootScripts = rootCacheScripts === true;
  const cacheEffective =
    cacheDefaultOn || cacheExplicitTask || cacheRootScripts || hasCliCacheFlag || ciCachesTaskCache;
  const cacheOptOut =
    (hasRunTasks || rootCacheSetting !== null) &&
    !cacheEffective &&
    (globalTasksCacheDisabled || uncachedTasks > 0);

  const rootPkgTxt = files["package.json"] ?? "";
  const isT3Clone =
    (rootPkgTxt.includes("@t3tools/desktop") || rootPkgTxt.includes("@t3tools/web")) &&
    input.full_name.toLowerCase() !== "pingdotgg/t3code";

  let scriptHash: string | undefined;
  try {
    const parsed = JSON.parse(rootPkgTxt) as unknown;
    if (isPlainRecord(parsed) && isPlainRecord(parsed.scripts)) {
      const scriptEntries = Object.entries(parsed.scripts).sort(([a], [b]) => a.localeCompare(b));
      if (scriptEntries.length >= 4) {
        const sig = JSON.stringify([scriptEntries, allTasks.map((t) => t.name).sort()]);
        scriptHash = createHash("sha256").update(sig).digest("hex").slice(0, 12);
      }
    }
  } catch {
    // ignore malformed package.json
  }

  const signals: Signal[] = [];
  if (hasRunConfig) signals.push("run_config");
  if (hasRunTasks) signals.push("run_tasks");
  if (hasDependsOn) signals.push("depends_on");
  if (hasSimpleCli) signals.push("simple_cli");
  if (hasAdvancedCli) signals.push("advanced_cli");
  if (cacheDefaultOn) signals.push("cache_default_on");
  if (cacheExplicitTask) signals.push("cache_explicit_task");
  if (cacheRootScripts) signals.push("cache_root_scripts");
  if (hasCliCacheFlag) signals.push("cache_cli");
  if (ciCachesTaskCache) signals.push("cache_ci");
  if (cacheOptOut) signals.push("cache_opt_out");
  if (isT3Clone) signals.push("t3_clone");
  signals.sort();

  const entry: SampledRepoEntry = {
    repo: input.full_name,
    commit: input.commit,
    stars: input.stargazerCount,
  };
  if (isMonorepo) {
    entry.monorepo = true;
  }
  if (scriptHash !== undefined) {
    entry.script_hash = scriptHash;
  }
  if (signals.length > 0) {
    entry.signals = signals;
  }
  return entry;
}
