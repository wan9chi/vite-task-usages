/**
 * Offline verification & summary printout from `data/sampled_repos.json`.
 * Uses the exact same `deriveRenderData()` function that runs at Vite build time.
 */
import { readFileSync } from "node:fs";
import { deriveRenderData } from "./lib/derive.ts";
import type { SampledReposData } from "./lib/types.ts";

function main(): void {
  const data = JSON.parse(readFileSync("data/sampled_repos.json", "utf8")) as SampledReposData;
  const renderData = deriveRenderData(data);

  console.log(`=== VITE TASK USAGE SUMMARY (collected ${renderData.collectedAt}) ===`);
  console.log(
    `Sampled: ${renderData.totalSampled} -> Deduplicated external OSS: ${renderData.deduplicatedCount} (removed ${renderData.removedT3Clones} t3 clones + ${renderData.removedScriptDuplicates} script duplicates)\n`,
  );

  for (const scope of Object.values(renderData.scopes)) {
    const parts = scope.slices
      .map((s) => `${s.id}: ${String(s.count).padStart(3)} (${s.pct.toFixed(1)}%)`)
      .join(" | ");
    console.log(`${scope.label.padEnd(16)} (n=${String(scope.n).padStart(3)}) | ${parts}`);
  }
}

main();
