import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite-plus";
import { deriveRenderData } from "./scripts/lib/derive.ts";
import type { SampledReposData } from "./scripts/lib/types.ts";

const VIRTUAL_ID = "virtual:render-data";
const RESOLVED_VIRTUAL_ID = `\0${VIRTUAL_ID}`;
const DATA_PATH = resolve(import.meta.dirname, "data/sampled_repos.json");
const DEFAULT_REPO_URL = "https://github.com/wan9chi/vite-task-usages";

function resolveRepoUrl(): string {
  if (process.env.GITHUB_REPOSITORY) {
    return `https://github.com/${process.env.GITHUB_REPOSITORY}`;
  }
  try {
    const raw = execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const sshMatch = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/.exec(raw);
    if (sshMatch) {
      return `https://github.com/${sshMatch[1]}`;
    }
    const httpsMatch = /^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(raw);
    if (httpsMatch) {
      return `https://github.com/${httpsMatch[1]}`;
    }
  } catch {
    // fallback to default repository URL when no git remote is configured
  }
  return DEFAULT_REPO_URL;
}

function resolveCommitRef(): string {
  if (process.env.GITHUB_SHA) {
    return process.env.GITHUB_SHA;
  }
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[0-9a-f]{40}$/.test(sha)) {
      return sha;
    }
  } catch {
    // repository has no commits yet
  }
  return "main";
}

function renderDataPlugin() {
  return {
    name: "vite-task-render-data",
    resolveId(id: string) {
      if (id === VIRTUAL_ID) {
        return RESOLVED_VIRTUAL_ID;
      }
      return undefined;
    },
    load(id: string) {
      if (id !== RESOLVED_VIRTUAL_ID) {
        return undefined;
      }
      const raw = JSON.parse(readFileSync(DATA_PATH, "utf8")) as SampledReposData;
      const repoUrl = resolveRepoUrl();
      const commitRef = resolveCommitRef();
      const derived = deriveRenderData(raw, {
        repoUrl,
        methodologyUrl: `${repoUrl}/blob/${commitRef}/METHODOLOGY.md`,
      });
      return `export default ${JSON.stringify(derived)};`;
    },
    configureServer(server: {
      watcher: { add: (p: string) => void };
      moduleGraph: {
        getModuleById: (id: string) => unknown;
        invalidateModule: (mod: unknown) => void;
      };
      ws: { send: (payload: { type: string }) => void };
    }) {
      server.watcher.add(DATA_PATH);
    },
    handleHotUpdate(ctx: {
      file: string;
      server: {
        moduleGraph: {
          getModuleById: (id: string) => unknown;
          invalidateModule: (mod: unknown) => void;
        };
        ws: { send: (payload: { type: string }) => void };
      };
    }) {
      if (ctx.file === DATA_PATH) {
        const mod = ctx.server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_ID);
        if (mod) {
          ctx.server.moduleGraph.invalidateModule(mod);
        }
        ctx.server.ws.send({ type: "full-reload" });
        return [];
      }
      return undefined;
    },
  };
}

export default defineConfig({
  plugins: [renderDataPlugin()],
});
