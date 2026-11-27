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
  line: number;
  depends_on_line?: number;
  explicit_cache_line?: number;
}

interface ViteConfigAnalysis {
  path: string;
  has_run_config: boolean;
  has_dynamic_tasks_ref: boolean;
  root_cache_setting: RootCacheSetting;
  root_cache_scripts: boolean | null;
  root_cache_tasks: boolean | null;
  run_line?: number;
  root_cache_line?: number;
  tasks_line?: number;
  tasks: TaskInfo[];
}

interface VpRunInvocation {
  is_simple_cli: boolean;
  is_advanced_cli: boolean;
  has_cache_flag: boolean;
  location: string;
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

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    if (text[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

function formatLoc(path: string, line: number): string {
  return `${path}#L${line}`;
}

/**
 * Remove // line comments and /* *\/ block comments while preserving string literals
 * AND preserving exact character offsets / line numbers.
 */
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
        out.push(" ");
        i += 1;
      }
    } else if (ch === "/" && i + 1 < n && code[i + 1] === "*") {
      out.push(" ", " ");
      i += 2;
      while (i + 1 < n && !(code[i] === "*" && code[i + 1] === "/")) {
        out.push(code[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (i + 1 < n) {
        out.push(" ", " ");
        i += 2;
      }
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

interface KeyBlockMatch {
  block: string;
  keyOffset: number;
  braceOffset: number;
}

/** Find balanced { ... } values for a key inside a JS/TS object literal with offsets. */
function findTopLevelKeyBlocks(objText: string, key: string): KeyBlockMatch[] {
  const results: KeyBlockMatch[] = [];
  const pattern = new RegExp(`(?:^|[,{\\n\\s])["']?${escapeRegExp(key)}["']?\\s*:\\s*\\{`, "g");
  for (const m of objText.matchAll(pattern)) {
    const braceOffset = m.index + m[0].length - 1;
    const keyPosInMatch = m[0].indexOf(key);
    const keyOffset = m.index + (keyPosInMatch >= 0 ? keyPosInMatch : 0);
    results.push({
      block: extractBalancedBlock(objText, braceOffset),
      keyOffset,
      braceOffset,
    });
  }
  return results;
}

function parseTasksObject(tasksBlock: string, blockStartLine: number): TaskInfo[] {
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

    const keyStart = i;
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

    const taskLine = blockStartLine + lineNumberAt(inner, keyStart) - 1;
    const valStartLine = blockStartLine + lineNumberAt(inner, valStart) - 1;

    const tinfo: TaskInfo = {
      name: key,
      kind,
      has_depends_on: false,
      cache_mode: "default_on",
      line: taskLine,
    };

    if (kind === "object") {
      const mDep = /\bdependsOn\s*:/.exec(raw);
      if (mDep) {
        tinfo.has_depends_on = true;
        tinfo.depends_on_line = valStartLine + lineNumberAt(raw, mDep.index) - 1;
      }

      const mCacheBool = /\bcache\s*:\s*(true|false)\b/.exec(raw);
      const mCacheObj = /\bcache\s*:\s*\{/.exec(raw);
      let legacyMatch: RegExpExecArray | null = null;
      for (const k of CACHE_KEY_NAMES) {
        const m = new RegExp(`\\b${k}\\s*:`).exec(raw);
        if (m) {
          legacyMatch = m;
          break;
        }
      }

      if (mCacheBool) {
        tinfo.cache_mode = mCacheBool[1] === "false" ? "explicit_false" : "explicit_true";
        if (tinfo.cache_mode === "explicit_true") {
          tinfo.explicit_cache_line = valStartLine + lineNumberAt(raw, mCacheBool.index) - 1;
        }
      } else if (mCacheObj) {
        tinfo.cache_mode = "explicit_config";
        tinfo.explicit_cache_line = valStartLine + lineNumberAt(raw, mCacheObj.index) - 1;
      } else if (legacyMatch) {
        tinfo.cache_mode = "explicit_config";
        tinfo.explicit_cache_line = valStartLine + lineNumberAt(raw, legacyMatch.index) - 1;
      }
    }

    tasks.push(tinfo);
  }

  return tasks;
}

/** Replace substring with same-length spaces (preserving newlines) to keep line numbers exact. */
function blankPreservingNewlines(text: string, sub: string): string {
  const replacement = sub.replace(/[^\n]/g, " ");
  return text.replaceAll(sub, replacement);
}

function analyzeViteConfig(path: string, content: string): ViteConfigAnalysis {
  const clean = stripJsComments(content);
  const runBlocks = findTopLevelKeyBlocks(clean, "run");
  const validRunBlocks = runBlocks.filter((rb) =>
    /\b(tasks|cache|enablePrePostScripts)\s*:/.test(rb.block),
  );

  const hasRunConfig = validRunBlocks.length > 0;
  let rootCacheSetting: RootCacheSetting = null;
  let rootCacheScripts: boolean | null = null;
  let rootCacheTasks: boolean | null = null;
  let hasDynamicTasksRef = false;
  let runLine: number | undefined;
  let rootCacheLine: number | undefined;
  let tasksLine: number | undefined;
  const allTasks: TaskInfo[] = [];

  for (const rb of validRunBlocks) {
    if (runLine === undefined) {
      runLine = lineNumberAt(clean, rb.keyOffset);
    }
    const rbStartLine = lineNumberAt(clean, rb.braceOffset);

    let blkNoTasks = rb.block;
    const taskBlocks = findTopLevelKeyBlocks(rb.block, "tasks");
    for (const tb of taskBlocks) {
      if (tasksLine === undefined) {
        tasksLine = rbStartLine + lineNumberAt(rb.block, tb.keyOffset) - 1;
      }
      blkNoTasks = blankPreservingNewlines(blkNoTasks, tb.block);
      const tbStartLine = rbStartLine + lineNumberAt(rb.block, tb.braceOffset) - 1;
      allTasks.push(...parseTasksObject(tb.block, tbStartLine));
    }
    if (taskBlocks.length === 0) {
      const mDynTasks = /\btasks\s*:\s*[A-Za-z_$]/.exec(rb.block);
      if (mDynTasks) {
        hasDynamicTasksRef = true;
        if (tasksLine === undefined) {
          tasksLine = rbStartLine + lineNumberAt(rb.block, mDynTasks.index) - 1;
        }
      }
    }

    const mRcBool = /\bcache\s*:\s*(true|false)\b/.exec(blkNoTasks);
    const mRcObj = /\bcache\s*:\s*\{/.exec(blkNoTasks);
    const mRcDyn = /\bcache\s*:\s*[^,}\n]+/.exec(blkNoTasks);

    if (mRcBool) {
      const val = mRcBool[1] as "true" | "false";
      rootCacheSetting = val;
      rootCacheScripts = val === "true";
      rootCacheTasks = val === "true";
      if (val === "true" && rootCacheLine === undefined) {
        rootCacheLine = rbStartLine + lineNumberAt(blkNoTasks, mRcBool.index) - 1;
      }
    } else if (mRcObj) {
      rootCacheSetting = "obj";
      const cblk = extractBalancedBlock(blkNoTasks, mRcObj.index + mRcObj[0].length - 1);
      const ms = /\bscripts\s*:\s*(true|false)\b/.exec(cblk);
      const mt = /\btasks\s*:\s*(true|false)\b/.exec(cblk);
      if (ms) {
        rootCacheScripts = ms[1] === "true";
        if (rootCacheScripts && rootCacheLine === undefined) {
          rootCacheLine = rbStartLine + lineNumberAt(blkNoTasks, mRcObj.index) - 1;
        }
      }
      if (mt) {
        rootCacheTasks = mt[1] === "true";
      }
    } else if (mRcDyn) {
      rootCacheSetting = "dynamic";
      rootCacheScripts = true;
      rootCacheTasks = true;
      if (rootCacheLine === undefined) {
        rootCacheLine = rbStartLine + lineNumberAt(blkNoTasks, mRcDyn.index) - 1;
      }
    }
  }

  return {
    path,
    has_run_config: hasRunConfig,
    has_dynamic_tasks_ref: hasDynamicTasksRef,
    root_cache_setting: rootCacheSetting,
    root_cache_scripts: rootCacheScripts,
    root_cache_tasks: rootCacheTasks,
    run_line: runLine,
    root_cache_line: rootCacheLine,
    tasks_line: tasksLine,
    tasks: allTasks,
  };
}

function findPackageScriptLine(rawPkgText: string, scriptName: string): number {
  const keyPattern = new RegExp(`"${escapeRegExp(scriptName)}"\\s*:`);
  const scriptsIdx = rawPkgText.indexOf('"scripts"');
  if (scriptsIdx >= 0) {
    const afterScripts = rawPkgText.slice(scriptsIdx);
    const m = keyPattern.exec(afterScripts);
    if (m) {
      return lineNumberAt(rawPkgText, scriptsIdx + m.index);
    }
  }
  const fallback = keyPattern.exec(rawPkgText);
  return fallback ? lineNumberAt(rawPkgText, fallback.index) : 1;
}

function extractVpRunInvocations(
  text: string,
  path: string,
  _sourceType: SourceType,
  fixedLine?: number,
): VpRunInvocation[] {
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
    const line = fixedLine ?? lineNumberAt(text, m.index + (m[0].startsWith("\n") ? 1 : 0));
    invocations.push({
      is_simple_cli: !isAdvancedCli,
      is_advanced_cli: isAdvancedCli,
      has_cache_flag: hasCacheFlag,
      location: formatLoc(path, line),
    });
  }
  return invocations;
}

function checkVitePlusDependency(files: Record<string, string>): {
  isDep: boolean;
  isMonorepo: boolean;
  depLoc?: string;
} {
  let isDep = false;
  let isMonorepo = false;
  let depLoc: string | undefined;

  if ("pnpm-workspace.yaml" in files) {
    const wsText = files["pnpm-workspace.yaml"];
    if (/^\s*packages\s*:/m.test(wsText)) {
      isMonorepo = true;
    }
    const mCat = /['"]?vite-plus['"]?\s*:\s*['"]?([^\s'"#]+)/.exec(wsText);
    if (mCat) {
      isDep = true;
      depLoc = formatLoc("pnpm-workspace.yaml", lineNumberAt(wsText, mCat.index));
    }
  }

  const depFields = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const;

  // Prefer root package.json first for cleaner evidence links
  const pkgPaths = Object.keys(files)
    .filter((p) => p.endsWith("package.json"))
    .sort((a, b) => (a === "package.json" ? -1 : b === "package.json" ? 1 : a.localeCompare(b)));

  for (const path of pkgPaths) {
    const text = files[path];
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

    let foundInThisPkg = false;
    for (const depField of depFields) {
      const deps = pkg[depField];
      if (isPlainRecord(deps) && "vite-plus" in deps) {
        isDep = true;
        foundInThisPkg = true;
      }
    }

    const pnpmSec = pkg.pnpm;
    if (isPlainRecord(pnpmSec)) {
      for (const sub of ["overrides", "catalog"] as const) {
        const subMap = pnpmSec[sub];
        if (isPlainRecord(subMap) && "vite-plus" in subMap) {
          isDep = true;
          foundInThisPkg = true;
        }
      }
    }

    if (foundInThisPkg && (!depLoc || path === "package.json")) {
      const m = /"vite-plus"\s*:/.exec(text);
      depLoc = formatLoc(path, m ? lineNumberAt(text, m.index) : 1);
    }
  }

  return { isDep, isMonorepo, depLoc };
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
  let { isDep, isMonorepo, depLoc } = checkVitePlusDependency(files);
  if (!isDep) {
    return null;
  }

  if (input.subdirs.length > 0) {
    isMonorepo = true;
  }

  const vcAnalyses: ViteConfigAnalysis[] = [];
  const vcPaths = Object.keys(files)
    .filter((path) => {
      const base = path.slice(path.lastIndexOf("/") + 1);
      return /^vite\.config\.(ts|mts|js|mjs|cts|cjs)$/.test(base);
    })
    .sort((a, b) => (a.includes("/") ? 1 : 0) - (b.includes("/") ? 1 : 0) || a.localeCompare(b));

  for (const path of vcPaths) {
    vcAnalyses.push(analyzeViteConfig(path, files[path]));
  }

  const hasRunConfig = vcAnalyses.some((v) => v.has_run_config);
  const hasDynamicTasksRef = vcAnalyses.some((v) => v.has_dynamic_tasks_ref);
  const allTasks = vcAnalyses.flatMap((v) => v.tasks.map((t) => ({ ...t, path: v.path })));
  const hasRunTasks = allTasks.length > 0 || hasDynamicTasksRef;

  const rootVcs = vcAnalyses.filter((v) => !v.path.includes("/"));
  const rootCacheSetting =
    rootVcs.find((v) => v.root_cache_setting !== null)?.root_cache_setting ?? null;
  const rootCacheScripts =
    rootVcs.find((v) => v.root_cache_scripts !== null)?.root_cache_scripts ?? null;
  const rootCacheTasks = rootVcs.find((v) => v.root_cache_tasks !== null)?.root_cache_tasks ?? null;

  const codeInvocations: VpRunInvocation[] = [];
  let ciCachesTaskCache = false;
  let ciCacheLoc: string | undefined;

  const sortedPaths = Object.keys(files).sort((a, b) => {
    const rank = (p: string) =>
      p === "package.json" ? 0 : p.endsWith("package.json") ? 1 : p.startsWith(".github/") ? 2 : 3;
    return rank(a) - rank(b) || a.localeCompare(b);
  });

  for (const path of sortedPaths) {
    const text = files[path];
    if (path.endsWith("package.json")) {
      try {
        const pkg = JSON.parse(text) as unknown;
        if (isPlainRecord(pkg) && isPlainRecord(pkg.scripts)) {
          for (const [sname, scmd] of Object.entries(pkg.scripts)) {
            if (typeof scmd === "string") {
              const line = findPackageScriptLine(text, sname);
              codeInvocations.push(...extractVpRunInvocations(scmd, path, "package_json", line));
            }
          }
        }
      } catch {
        // ignore malformed package.json
      }
    } else if (path.startsWith(".github/workflows/")) {
      codeInvocations.push(...extractVpRunInvocations(text, path, "workflow"));
      const idx = text.indexOf(".vite/task-cache");
      const fallbackIdx = idx >= 0 ? idx : text.indexOf("task-cache");
      if (fallbackIdx >= 0) {
        ciCachesTaskCache = true;
        if (!ciCacheLoc) {
          ciCacheLoc = formatLoc(path, lineNumberAt(text, fallbackIdx));
        }
      }
    } else if (path === "Makefile" || path === "justfile") {
      codeInvocations.push(...extractVpRunInvocations(text, path, "makefile"));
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
  let explicitTaskCacheLoc: string | undefined;
  let defaultOnTaskLoc: string | undefined;
  let dependsOnLoc: string | undefined;

  for (const t of allTasks) {
    if (t.has_depends_on && !dependsOnLoc) {
      dependsOnLoc = formatLoc(t.path, t.depends_on_line ?? t.line);
    }
    if (globalTasksCacheDisabled || t.cache_mode === "explicit_false") {
      uncachedTasks += 1;
    } else if (t.cache_mode === "default_on") {
      cachedTasksDefaultOn += 1;
      if (!defaultOnTaskLoc) {
        defaultOnTaskLoc = formatLoc(t.path, t.line);
      }
    } else {
      cachedTasksExplicit += 1;
      if (!explicitTaskCacheLoc) {
        explicitTaskCacheLoc = formatLoc(t.path, t.explicit_cache_line ?? t.line);
      }
    }
  }

  if (!defaultOnTaskLoc && hasDynamicTasksRef && !globalTasksCacheDisabled) {
    const dynVc = vcAnalyses.find((v) => v.has_dynamic_tasks_ref && v.tasks_line !== undefined);
    if (dynVc?.tasks_line !== undefined) {
      defaultOnTaskLoc = formatLoc(dynVc.path, dynVc.tasks_line);
    }
  }

  const rootCacheVc = rootVcs.find((v) => v.root_cache_scripts === true && v.root_cache_line);
  const rootCacheLoc =
    rootCacheVc?.root_cache_line !== undefined
      ? formatLoc(rootCacheVc.path, rootCacheVc.root_cache_line)
      : undefined;

  const runConfigVc = vcAnalyses.find((v) => v.has_run_config && v.run_line !== undefined);
  const runConfigLoc =
    runConfigVc?.run_line !== undefined
      ? formatLoc(runConfigVc.path, runConfigVc.run_line)
      : undefined;

  const cliCacheLoc = codeInvocations.find((inv) => inv.has_cache_flag)?.location;
  const advancedCliLoc = codeInvocations.find((inv) => inv.is_advanced_cli)?.location;
  const simpleCliLoc = codeInvocations.find((inv) => inv.is_simple_cli)?.location;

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

  const usesViteTask = hasRunConfig || hasSimpleCli || hasAdvancedCli || ciCachesTaskCache;

  // Choose the most direct file#L<line> evidence matching this repo's assigned capability tier
  let evidence: string | undefined;
  if (!usesViteTask) {
    evidence = depLoc;
  } else if (cacheEffective) {
    evidence =
      explicitTaskCacheLoc ?? rootCacheLoc ?? defaultOnTaskLoc ?? ciCacheLoc ?? cliCacheLoc;
  } else if (hasAdvancedCli || hasDependsOn) {
    evidence = dependsOnLoc ?? advancedCliLoc;
  } else {
    evidence = simpleCliLoc ?? runConfigLoc;
  }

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
  if (evidence !== undefined) {
    entry.evidence = evidence;
  }
  return entry;
}
