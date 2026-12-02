import renderData from "virtual:render-data";
import type { CategoryId, CategorySlice, ScopeKey, ScopeRenderData } from "../scripts/lib/types.ts";

interface SliceStyle {
  fill: string;
  swatchClass?: string;
  labelColor: string;
  hero?: boolean;
}

const SLICE_STYLES: Record<CategoryId, SliceStyle> = {
  "no-task": {
    fill: "var(--no-task-fill)",
    swatchClass: "swatch-t0",
    labelColor: "var(--foreground)",
  },
  simple: {
    fill: "var(--chart-3)",
    labelColor: "var(--slice-label-dark)",
  },
  orchestration: {
    fill: "var(--chart-1)",
    labelColor: "var(--slice-label-light)",
  },
  caching: {
    fill: "var(--chart-2)",
    labelColor: "var(--slice-label-dark)",
    hero: true,
  },
};

const CX = 140;
const CY = 140;
const R = 118;
const SVG_NS = "http://www.w3.org/2000/svg";

const svg = document.getElementById("pie-svg") as unknown as SVGSVGElement;
const stage = document.getElementById("pie-stage") as HTMLDivElement;
const legendCol = document.getElementById("legend-col") as HTMLDivElement;
const tooltip = document.getElementById("tooltip") as HTMLDivElement;
const kpiNLabel = document.getElementById("kpi-n-label") as HTMLDivElement;
const kpiN = document.getElementById("kpi-n") as HTMLDivElement;
const kpiAny = document.getElementById("kpi-any") as HTMLDivElement;
const kpiCache = document.getElementById("kpi-cache") as HTMLDivElement;
const reposSwatch = document.getElementById("repos-swatch") as HTMLSpanElement;
const reposTitle = document.getElementById("repos-title") as HTMLHeadingElement;
const reposMeta = document.getElementById("repos-meta") as HTMLSpanElement;
const reposList = document.getElementById("repos-list") as HTMLUListElement;
const subtitleTotal = document.getElementById("subtitle-total") as HTMLSpanElement;
const subtitleDate = document.getElementById("subtitle-date") as HTMLSpanElement;
const headerRepo = document.getElementById("header-repo") as HTMLAnchorElement;
const subtitleMethodology = document.getElementById("subtitle-methodology") as HTMLAnchorElement;
const themeToggle = document.getElementById("theme-toggle") as HTMLButtonElement;

const DEFAULT_SCOPE: ScopeKey = "all";
const DEFAULT_CATEGORY: CategoryId = "caching";

function isScopeKey(value: string | null): value is ScopeKey {
  return value !== null && Object.hasOwn(renderData.scopes, value);
}

function isCategoryId(value: string | null): value is CategoryId {
  return value !== null && Object.hasOwn(SLICE_STYLES, value);
}

function readSelectionFromUrl(): { scope: ScopeKey; category: CategoryId } {
  const params = new URLSearchParams(window.location.search);
  const rawScope = params.get("scope");
  const rawUsage = params.get("usage");
  return {
    scope: isScopeKey(rawScope) ? rawScope : DEFAULT_SCOPE,
    category: isCategoryId(rawUsage) ? rawUsage : DEFAULT_CATEGORY,
  };
}

function writeSelectionToUrl(scope: ScopeKey, category: CategoryId): void {
  const url = new URL(window.location.href);
  if (scope === DEFAULT_SCOPE) {
    url.searchParams.delete("scope");
  } else {
    url.searchParams.set("scope", scope);
  }
  if (category === DEFAULT_CATEGORY) {
    url.searchParams.delete("usage");
  } else {
    url.searchParams.set("usage", category);
  }
  const nextUrl = `${url.pathname}${url.search}${url.hash}`;
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl !== currentUrl) {
    window.history.replaceState(null, "", nextUrl);
  }
}

const initialSelection = readSelectionFromUrl();
let currentScopeKey: ScopeKey = initialSelection.scope;
let selectedCategoryId: CategoryId = initialSelection.category;
let hoveredCategoryId: CategoryId | null = null;
let currentFractions: number[] = renderData.scopes[currentScopeKey].slices.map(
  (s) => s.count / Math.max(1, renderData.scopes[currentScopeKey].n),
);
let animFrame: number | null = null;

function polar(cx: number, cy: number, r: number, angleRad: number) {
  return {
    x: cx + r * Math.cos(angleRad),
    y: cy + r * Math.sin(angleRad),
  };
}

function slicePath(startAngle: number, endAngle: number): string {
  const sweep = endAngle - startAngle;
  if (sweep <= 0.0001) return "";
  if (sweep >= Math.PI * 2 - 0.0001) {
    return `M ${CX} ${CY - R} A ${R} ${R} 0 1 1 ${CX - 0.01} ${CY - R} Z`;
  }
  const p1 = polar(CX, CY, R, startAngle);
  const p2 = polar(CX, CY, R, endAngle);
  const largeArc = sweep > Math.PI ? 1 : 0;
  return `M ${CX} ${CY} L ${p1.x.toFixed(2)} ${p1.y.toFixed(2)} A ${R} ${R} 0 ${largeArc} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)} Z`;
}

function formatStars(stars: number): string {
  if (stars >= 1000) {
    return `${(stars / 1000).toFixed(stars >= 10000 ? 1 : 1)}k`;
  }
  return stars.toLocaleString();
}

function buildRepoPermalink(repo: string, commit: string, evidence?: string): string {
  if (evidence) {
    const hashIdx = evidence.indexOf("#");
    const filePath = hashIdx === -1 ? evidence : evidence.slice(0, hashIdx);
    const fragment = hashIdx === -1 ? "" : evidence.slice(hashIdx);
    const encodedPath = filePath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return `https://github.com/${encodeURI(repo)}/blob/${encodeURIComponent(commit)}/${encodedPath}${fragment}`;
  }
  return `https://github.com/${encodeURI(repo)}/tree/${encodeURIComponent(commit)}`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

interface SliceNode {
  id: CategoryId;
  g: SVGGElement;
  path: SVGPathElement;
  text: SVGTextElement;
  midAngle: number;
}

const sliceNodes: SliceNode[] = renderData.scopes.all.slices.map((s) => {
  const style = SLICE_STYLES[s.id];
  const g = document.createElementNS(SVG_NS, "g");
  g.classList.add("pie-slice-group");
  g.dataset.id = s.id;

  const path = document.createElementNS(SVG_NS, "path");
  path.classList.add("pie-slice-path");
  path.setAttribute("fill", style.fill);

  const text = document.createElementNS(SVG_NS, "text");
  text.classList.add("pie-pct-label");
  text.setAttribute("fill", style.labelColor);

  g.appendChild(path);
  g.appendChild(text);
  svg.appendChild(g);

  g.addEventListener("mouseenter", () => setHovered(s.id));
  g.addEventListener("mouseleave", () => setHovered(null));
  g.addEventListener("click", () => selectCategory(s.id));

  return { id: s.id, g, path, text, midAngle: 0 };
});

function drawGeometry(fractions: number[], scope: ScopeRenderData): void {
  let angle = -Math.PI / 2;
  fractions.forEach((frac, i) => {
    const sweep = frac * Math.PI * 2;
    const start = angle;
    const end = angle + sweep;
    const mid = start + sweep / 2;
    angle = end;

    const node = sliceNodes[i];
    node.midAngle = mid;
    node.path.setAttribute("d", slicePath(start, end));

    const pct = frac * 100;
    if (pct >= 5.5) {
      const labelR = pct < 11 ? R * 0.72 : R * 0.63;
      const pos = polar(CX, CY, labelR, mid);
      node.text.setAttribute("x", pos.x.toFixed(2));
      node.text.setAttribute("y", pos.y.toFixed(2));
      node.text.textContent = `${pct.toFixed(1)}%`;
      node.text.style.opacity = "1";
    } else {
      node.text.textContent = "";
      node.text.style.opacity = "0";
    }
  });
  applyVisualState(scope);
}

function applyVisualState(scope: ScopeRenderData): void {
  const focusId = hoveredCategoryId ?? selectedCategoryId;

  sliceNodes.forEach((node) => {
    const isFocused = node.id === focusId;
    const isDim = hoveredCategoryId !== null && node.id !== hoveredCategoryId;
    node.g.classList.toggle("dimmed", isDim);
    if (isFocused) {
      const dist = node.id === hoveredCategoryId ? 8 : 5;
      const dx = Math.cos(node.midAngle) * dist;
      const dy = Math.sin(node.midAngle) * dist;
      node.g.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px)`;
    } else {
      node.g.style.transform = "translate(0px, 0px)";
    }
  });

  const legendItems = legendCol.querySelectorAll<HTMLButtonElement>(".legend-item");
  legendItems.forEach((el) => {
    const id = el.dataset.id as CategoryId;
    const isSelected = id === selectedCategoryId;
    el.classList.toggle("selected", isSelected);
    el.setAttribute("aria-selected", String(isSelected));
    el.classList.toggle("dimmed", hoveredCategoryId !== null && id !== hoveredCategoryId);
  });

  if (hoveredCategoryId) {
    const idx = scope.slices.findIndex((s) => s.id === hoveredCategoryId);
    const slice = scope.slices[idx];
    const node = sliceNodes[idx];
    const style = SLICE_STYLES[slice.id];
    const anchor = polar(CX, CY, R * 0.65, node.midAngle);
    const scale = stage.clientWidth / 280;

    tooltip.innerHTML = `
      <div class="tooltip-head">
        <span class="tooltip-dot" style="background:${style.fill};${style.swatchClass ? "border:1px solid var(--border);" : ""}"></span>
        <span>${escapeHtml(slice.name)}</span>
      </div>
      <div class="tooltip-stat">${slice.pct.toFixed(1)}% (${slice.count.toLocaleString()})</div>
    `;

    const left = Math.max(88, Math.min(stage.clientWidth - 88, anchor.x * scale));
    const top = Math.max(46, anchor.y * scale);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
    tooltip.classList.add("visible");
  } else {
    tooltip.classList.remove("visible");
  }
}

function setHovered(id: CategoryId | null): void {
  hoveredCategoryId = id;
  applyVisualState(renderData.scopes[currentScopeKey]);
}

function selectCategory(id: CategoryId, updateUrl = true): void {
  selectedCategoryId = id;
  const scope = renderData.scopes[currentScopeKey];
  applyVisualState(scope);
  renderTopRepos(scope);
  if (updateUrl) {
    writeSelectionToUrl(currentScopeKey, selectedCategoryId);
  }
}

function renderTopRepos(scope: ScopeRenderData): void {
  const slice = scope.slices.find((s) => s.id === selectedCategoryId) ?? scope.slices[3];
  const style = SLICE_STYLES[slice.id];

  reposSwatch.className = `swatch ${style.swatchClass ?? ""}`;
  reposSwatch.style.background = style.swatchClass ? "" : style.fill;
  reposTitle.textContent = `Top Starred · ${slice.name}`;
  reposMeta.textContent = `${scope.label} · ${slice.count.toLocaleString()} repos (${slice.pct.toFixed(1)}%)`;

  reposList.innerHTML = "";
  if (slice.topRepos.length === 0) {
    const li = document.createElement("li");
    li.className = "repo-empty";
    li.textContent = "No repositories in this slice.";
    reposList.appendChild(li);
    return;
  }

  slice.topRepos.forEach((item, idx) => {
    const li = document.createElement("li");
    const url = buildRepoPermalink(item.repo, item.commit, item.evidence);
    const shortSha = item.commit.slice(0, 7);
    const proof = item.evidence ? ` · ${item.evidence}` : "";

    li.innerHTML = `
      <a class="repo-row" href="${url}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(item.repo)}${escapeHtml(proof)} @ ${escapeHtml(shortSha)} (${item.stars.toLocaleString()} stars)">
        <span class="repo-rank">${idx + 1}</span>
        <span class="repo-name">${escapeHtml(item.repo)}</span>
        <span class="repo-stars">★ ${formatStars(item.stars)}</span>
      </a>
    `;
    reposList.appendChild(li);
  });
}

function renderLegendAndKpis(scope: ScopeRenderData): void {
  kpiNLabel.textContent = scope.label;
  kpiN.textContent = scope.n.toLocaleString();
  kpiAny.textContent = `${scope.anyViteTask.pct.toFixed(1)}%`;
  kpiCache.textContent = `${scope.taskCachingOn.pct.toFixed(1)}%`;

  legendCol.innerHTML = "";
  scope.slices.forEach((s: CategorySlice) => {
    const style = SLICE_STYLES[s.id];
    const item = document.createElement("button");
    item.type = "button";
    item.role = "option";
    item.className = `legend-item${style.hero ? " legend-item-hero" : ""}`;
    item.dataset.id = s.id;

    item.innerHTML = `
      <div class="legend-top">
        <div class="legend-left">
          <span class="swatch ${style.swatchClass ?? ""}" style="${style.swatchClass ? "" : `background:${style.fill}`}"></span>
          <span class="legend-name">${escapeHtml(s.name)}</span>
        </div>
        <div class="legend-nums">
          <span class="legend-pct">${s.pct.toFixed(1)}%</span>
          <span class="legend-count">(${s.count.toLocaleString()})</span>
        </div>
      </div>
      <div class="legend-desc">${escapeHtml(s.desc)}</div>
    `;

    item.addEventListener("mouseenter", () => setHovered(s.id));
    item.addEventListener("mouseleave", () => setHovered(null));
    item.addEventListener("click", () => selectCategory(s.id));

    legendCol.appendChild(item);
  });
}

function switchScope(scopeKey: ScopeKey, animate = true, updateUrl = true): void {
  currentScopeKey = scopeKey;
  hoveredCategoryId = null;
  if (updateUrl) {
    writeSelectionToUrl(currentScopeKey, selectedCategoryId);
  }
  const scope = renderData.scopes[scopeKey];
  const targetFractions = scope.slices.map((s) => s.count / Math.max(1, scope.n));

  document.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((btn) => {
    const isSelected = btn.dataset.scope === scopeKey;
    btn.classList.toggle("active", isSelected);
    btn.setAttribute("aria-selected", String(isSelected));
  });

  renderLegendAndKpis(scope);
  renderTopRepos(scope);

  if (animFrame !== null) cancelAnimationFrame(animFrame);

  if (!animate) {
    currentFractions = targetFractions;
    drawGeometry(currentFractions, scope);
    return;
  }

  const startFractions = currentFractions.slice();
  const duration = 320;
  const t0 = performance.now();

  function step(now: number): void {
    const raw = Math.min(1, (now - t0) / duration);
    const ease = 1 - Math.pow(1 - raw, 3);
    currentFractions = startFractions.map((sf, i) => sf + (targetFractions[i] - sf) * ease);
    drawGeometry(currentFractions, scope);
    if (raw < 1) {
      animFrame = requestAnimationFrame(step);
    } else {
      currentFractions = targetFractions;
      animFrame = null;
    }
  }
  animFrame = requestAnimationFrame(step);
}

// Scope switcher
document.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const next = btn.dataset.scope as ScopeKey;
    if (next !== currentScopeKey) {
      switchScope(next, true);
    }
  });
});

// Theme toggle
themeToggle.addEventListener("click", () => {
  const root = document.documentElement;
  const current = root.dataset.theme;
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isCurrentlyDark = current ? current === "dark" : prefersDark;
  root.dataset.theme = isCurrentlyDark ? "light" : "dark";
});

// Header metadata & permalinks
subtitleTotal.textContent = renderData.deduplicatedCount.toLocaleString();
subtitleDate.textContent = renderData.collectedAt.slice(0, 10);
headerRepo.href = renderData.repoUrl;
subtitleMethodology.href = renderData.methodologyUrl;

// Sync selection on browser history navigation
window.addEventListener("popstate", () => {
  const { scope, category } = readSelectionFromUrl();
  selectedCategoryId = category;
  if (scope !== currentScopeKey) {
    switchScope(scope, true, false);
  } else {
    const scopeData = renderData.scopes[currentScopeKey];
    applyVisualState(scopeData);
    renderTopRepos(scopeData);
  }
});

// Initial render
switchScope(currentScopeKey, false, false);
