/**
 * Self-contained HTML/SVG renderer. Output has zero external references — all
 * CSS and JS are inlined and there are no CDN/font/image URLs — so a generated
 * file opens correctly from disk with no network.
 *
 * Visual language:
 *  - Job = rounded-rect card (name, stage, duration badge when known).
 *  - needs-edges: solid. artifact-edges: dashed, labeled with the artifact name;
 *    implicit (GitLab default) artifact edges are drawn fainter.
 *  - matrix groups: a labeled container box behind their member cards.
 *  - with timings: cards colored on a sequential scale by duration and
 *    critical-path edges thickened.
 *
 * Interaction (inline JS): pan (drag), zoom (wheel) via viewBox math; click a job
 * to dim everything except its ancestors + descendants; click background to reset.
 */

import { computeLayout, type Layout } from "../layout.js";
import type { PipelineModel } from "../model.js";

/**
 * Timing overlay consumed by the renderer. Produced by timings.ts (M5); when
 * absent the graph renders in its neutral, structure-only form.
 */
export type TimingOverlay = {
  /** Ordered job ids forming the longest-duration path. */
  criticalPath: string[];
  minDuration: number;
  maxDuration: number;
};

export type RenderOptions = {
  layout?: Layout;
  timing?: TimingOverlay;
};

export function renderHtml(model: PipelineModel, options: RenderOptions = {}): string {
  const layout = options.layout ?? computeLayout(model);
  const timing = options.timing;

  const jobById = new Map(model.jobs.map((j) => [j.id, j]));
  const nodeById = new Map(layout.nodes.map((n) => [n.id, n]));
  // Stable numeric ids drive the DOM/JS so job ids with spaces/parens are safe.
  const nidOf = new Map<string, number>();
  layout.nodes.forEach((n, i) => nidOf.set(n.id, i));

  // Map each artifact name to a producing job (for drawing artifact edges).
  const producerOf = new Map<string, string>();
  for (const job of model.jobs) {
    for (const name of job.artifacts.produces) {
      if (!producerOf.has(name)) producerOf.set(name, job.id);
    }
  }

  const criticalEdges = new Set<string>();
  if (timing) {
    for (let i = 1; i < timing.criticalPath.length; i++) {
      criticalEdges.add(`${timing.criticalPath[i - 1]}->${timing.criticalPath[i]}`);
    }
  }
  const criticalNodes = new Set(timing?.criticalPath ?? []);

  const PAD = 40;
  const svgW = layout.width + PAD * 2;
  const svgH = Math.max(layout.height + PAD * 2, 200);

  const parts: string[] = [];
  parts.push(matrixContainers(model, nodeById, PAD));
  parts.push(edges(model, nodeById, nidOf, producerOf, criticalEdges, PAD));
  parts.push(cards(model, nodeById, jobById, nidOf, timing, criticalNodes, PAD));

  const edgeData = JSON.stringify(
    needsEdgePairs(model, nidOf).map(([a, b]) => [a, b]),
  );

  return htmlShell({
    title: `${model.name} — pipeline`,
    svgW,
    svgH,
    body: parts.join("\n"),
    edgeData,
    hasTiming: !!timing,
  });
}

// ---------------------------------------------------------------------------
// SVG pieces
// ---------------------------------------------------------------------------

type Box = { x: number; y: number; width: number; height: number };

function matrixContainers(
  model: PipelineModel,
  nodeById: Map<string, Box>,
  pad: number,
): string {
  const groups = new Map<string, string[]>();
  for (const job of model.jobs) {
    if (!job.matrixGroup) continue;
    let members = groups.get(job.matrixGroup);
    if (!members) groups.set(job.matrixGroup, (members = []));
    members.push(job.id);
  }
  const out: string[] = [];
  const M = 10; // inner margin around member cards
  for (const [group, ids] of groups) {
    const boxes = ids.map((id) => nodeById.get(id)).filter(Boolean) as Box[];
    if (boxes.length === 0) continue;
    const minX = Math.min(...boxes.map((b) => b.x)) + pad - M;
    const minY = Math.min(...boxes.map((b) => b.y)) + pad - M - 16;
    const maxX = Math.max(...boxes.map((b) => b.x + b.width)) + pad + M;
    const maxY = Math.max(...boxes.map((b) => b.y + b.height)) + pad + M;
    out.push(
      `<g class="matrix-group">` +
        `<rect x="${r(minX)}" y="${r(minY)}" width="${r(maxX - minX)}" height="${r(
          maxY - minY,
        )}" rx="12" class="matrix-box"/>` +
        `<text x="${r(minX + 10)}" y="${r(minY + 14)}" class="matrix-label">${esc(
          group,
        )}</text>` +
        `</g>`,
    );
  }
  return out.join("\n");
}

function edges(
  model: PipelineModel,
  nodeById: Map<string, Box>,
  nidOf: Map<string, number>,
  producerOf: Map<string, string>,
  criticalEdges: Set<string>,
  pad: number,
): string {
  const out: string[] = ['<g class="edges">'];

  const anchor = (id: string, side: "in" | "out") => {
    const n = nodeById.get(id)!;
    return {
      x: pad + (side === "out" ? n.x + n.width : n.x),
      y: pad + n.y + n.height / 2,
    };
  };

  // needs edges (solid)
  for (const job of model.jobs) {
    for (const need of job.needs) {
      if (!nodeById.has(need) || !nodeById.has(job.id)) continue;
      const a = anchor(need, "out");
      const b = anchor(job.id, "in");
      const critical = criticalEdges.has(`${need}->${job.id}`);
      out.push(
        `<path d="${curve(a, b)}" class="edge needs${critical ? " critical" : ""}" ` +
          `data-a="${nidOf.get(need)}" data-b="${nidOf.get(job.id)}"/>`,
      );
    }
  }

  // artifact edges (dashed), labeled with the artifact name
  for (const job of model.jobs) {
    const implicit = new Set(job.artifacts.implicitConsumes ?? []);
    for (const name of job.artifacts.consumes) {
      const producer = producerOf.get(name);
      if (!producer || !nodeById.has(producer) || producer === job.id) continue;
      const a = anchor(producer, "out");
      const b = anchor(job.id, "in");
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 - 8 };
      const cls = implicit.has(name) ? "edge artifact implicit" : "edge artifact";
      out.push(
        `<path d="${curve(a, b)}" class="${cls}" ` +
          `data-a="${nidOf.get(producer)}" data-b="${nidOf.get(job.id)}"/>`,
      );
      out.push(
        `<text x="${r(mid.x)}" y="${r(mid.y)}" class="artifact-label">${esc(name)}</text>`,
      );
    }
  }

  out.push("</g>");
  return out.join("\n");
}

function cards(
  _model: PipelineModel,
  nodeById: Map<string, Box>,
  jobById: Map<string, PipelineModel["jobs"][number]>,
  nidOf: Map<string, number>,
  timing: TimingOverlay | undefined,
  criticalNodes: Set<string>,
  pad: number,
): string {
  const out: string[] = ['<g class="cards">'];
  for (const [id, nid] of nidOf) {
    const job = jobById.get(id)!;
    const node = nodeById.get(id);
    if (!node) continue;
    const x = pad + node.x;
    const y = pad + node.y;
    const w = node.width;
    const h = node.height;
    const fill = cardFill(job.duration, timing);
    const critical = criticalNodes.has(id);
    const title = [id, job.stage ? `stage: ${job.stage}` : "", job.condition ? `if: ${job.condition}` : ""]
      .filter(Boolean)
      .join("\n");

    out.push(
      `<g class="card${critical ? " critical" : ""}" data-nid="${nid}">` +
        `<title>${esc(title)}</title>` +
        `<rect x="${r(x)}" y="${r(y)}" width="${w}" height="${h}" rx="10" class="card-rect" ` +
        (fill ? `style="fill:${fill}"` : "") +
        `/>` +
        `<text x="${r(x + 12)}" y="${r(y + 22)}" class="card-name">${esc(
          truncate(job.name, 26),
        )}</text>` +
        (job.stage
          ? `<text x="${r(x + 12)}" y="${r(y + 40)}" class="card-stage">${esc(
              truncate(job.stage, 20),
            )}</text>`
          : "") +
        (job.duration !== undefined
          ? `<text x="${r(x + w - 12)}" y="${r(y + 40)}" text-anchor="end" class="card-dur">${esc(
              formatDuration(job.duration),
            )}</text>`
          : "") +
        `</g>`,
    );
  }
  out.push("</g>");
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function needsEdgePairs(model: PipelineModel, nidOf: Map<string, number>): number[][] {
  const pairs: number[][] = [];
  for (const job of model.jobs) {
    const to = nidOf.get(job.id);
    if (to === undefined) continue;
    for (const need of job.needs) {
      const from = nidOf.get(need);
      if (from !== undefined) pairs.push([from, to]);
    }
  }
  return pairs;
}

function curve(a: { x: number; y: number }, b: { x: number; y: number }): string {
  const dx = Math.max(30, (b.x - a.x) / 2);
  return `M ${r(a.x)} ${r(a.y)} C ${r(a.x + dx)} ${r(a.y)}, ${r(b.x - dx)} ${r(b.y)}, ${r(
    b.x,
  )} ${r(b.y)}`;
}

function cardFill(duration: number | undefined, timing: TimingOverlay | undefined): string | null {
  if (duration === undefined || !timing) return null;
  const span = timing.maxDuration - timing.minDuration;
  const t = span > 0 ? (duration - timing.minDuration) / span : 0;
  return lerpColor([232, 240, 254], [217, 48, 37], clamp01(t));
}

function lerpColor(lo: [number, number, number], hi: [number, number, number], t: number): string {
  const c = lo.map((l, i) => Math.round(l + (hi[i]! - l) * t));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

function clamp01(t: number): number {
  return Math.max(0, Math.min(1, t));
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return parts.join(" ");
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function r(n: number): number {
  return Math.round(n * 100) / 100;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// HTML shell (inline CSS + JS, no external references)
// ---------------------------------------------------------------------------

function htmlShell(o: {
  title: string;
  svgW: number;
  svgH: number;
  body: string;
  edgeData: string;
  hasTiming: boolean;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${esc(o.title)}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         background: #f6f7f9; color: #1b1f24; }
  header { padding: 10px 16px; border-bottom: 1px solid #d8dbe0; background: #fff;
           display: flex; gap: 16px; align-items: baseline; }
  header h1 { font-size: 15px; margin: 0; font-weight: 600; }
  header .hint { color: #6a737d; font-size: 12px; }
  #stage { width: 100vw; height: calc(100vh - 44px); overflow: hidden; cursor: grab; }
  #stage.grabbing { cursor: grabbing; }
  svg { width: 100%; height: 100%; display: block; }
  .card-rect { fill: #fff; stroke: #c2c8d0; stroke-width: 1.5; }
  .card-name { font-weight: 600; fill: #1b1f24; }
  .card-stage { fill: #6a737d; font-size: 11px; }
  .card-dur { fill: #444c56; font-size: 11px; font-variant-numeric: tabular-nums; }
  .card.critical .card-rect { stroke: #d93025; stroke-width: 2.5; }
  .edge { fill: none; stroke: #9aa4b2; stroke-width: 1.5; }
  .edge.needs.critical { stroke: #d93025; stroke-width: 3; }
  .edge.artifact { stroke: #7b61ff; stroke-dasharray: 5 4; stroke-width: 1.4; }
  .edge.artifact.implicit { stroke: #b3a7f2; opacity: 0.7; }
  .artifact-label { fill: #7b61ff; font-size: 10px; text-anchor: middle; }
  .matrix-box { fill: rgba(123,97,255,0.06); stroke: #b9a9f5; stroke-dasharray: 3 3; }
  .matrix-label { fill: #7b61ff; font-size: 11px; font-weight: 600; }
  .dim { opacity: 0.12; transition: opacity 0.12s; }
  .card, .edge { transition: opacity 0.12s; }
  @media (prefers-color-scheme: dark) {
    body { background: #0d1117; color: #e6edf3; }
    header { background: #161b22; border-color: #30363d; }
    header .hint { color: #8b949e; }
    #stage { }
    .card-rect { fill: #161b22; stroke: #30363d; }
    .card-name { fill: #e6edf3; }
    .card-stage { fill: #8b949e; }
    .card-dur { fill: #adbac7; }
  }
</style>
</head>
<body>
<header>
  <h1>${esc(o.title)}</h1>
  <span class="hint">drag to pan · scroll to zoom · click a job to trace its lineage${
    o.hasTiming ? " · red = critical path" : ""
  }</span>
</header>
<div id="stage">
  <svg id="canvas" viewBox="0 0 ${o.svgW} ${o.svgH}" preserveAspectRatio="xMidYMid meet">
${o.body}
  </svg>
</div>
<script>
(function () {
  var svg = document.getElementById('canvas');
  var stage = document.getElementById('stage');
  var vb = { x: 0, y: 0, w: ${o.svgW}, h: ${o.svgH} };
  function apply() { svg.setAttribute('viewBox', vb.x + ' ' + vb.y + ' ' + vb.w + ' ' + vb.h); }

  // Zoom around the cursor.
  stage.addEventListener('wheel', function (e) {
    e.preventDefault();
    var rect = svg.getBoundingClientRect();
    var mx = vb.x + (e.clientX - rect.left) / rect.width * vb.w;
    var my = vb.y + (e.clientY - rect.top) / rect.height * vb.h;
    var k = e.deltaY < 0 ? 0.9 : 1.1;
    vb.w *= k; vb.h *= k;
    vb.x = mx - (mx - vb.x) * k;
    vb.y = my - (my - vb.y) * k;
    apply();
  }, { passive: false });

  // Drag to pan.
  var panning = false, sx = 0, sy = 0, ox = 0, oy = 0;
  stage.addEventListener('mousedown', function (e) {
    panning = true; sx = e.clientX; sy = e.clientY; ox = vb.x; oy = vb.y;
    stage.classList.add('grabbing');
  });
  window.addEventListener('mousemove', function (e) {
    if (!panning) return;
    var rect = svg.getBoundingClientRect();
    vb.x = ox - (e.clientX - sx) / rect.width * vb.w;
    vb.y = oy - (e.clientY - sy) / rect.height * vb.h;
    apply();
  });
  window.addEventListener('mouseup', function () { panning = false; stage.classList.remove('grabbing'); });

  // Lineage highlighting.
  var edges = ${o.edgeData};
  var preds = {}, succs = {};
  edges.forEach(function (e) {
    (succs[e[0]] = succs[e[0]] || []).push(e[1]);
    (preds[e[1]] = preds[e[1]] || []).push(e[0]);
  });
  function reach(start, adj) {
    var seen = {}, stack = [start];
    while (stack.length) {
      var n = stack.pop();
      (adj[n] || []).forEach(function (m) { if (!seen[m]) { seen[m] = true; stack.push(m); } });
    }
    return seen;
  }
  var cards = Array.prototype.slice.call(document.querySelectorAll('.card'));
  var edgeEls = Array.prototype.slice.call(document.querySelectorAll('.edge'));

  function focus(nid) {
    var related = {}; related[nid] = true;
    var a = reach(nid, preds), b = reach(nid, succs);
    Object.keys(a).forEach(function (k) { related[k] = true; });
    Object.keys(b).forEach(function (k) { related[k] = true; });
    cards.forEach(function (c) {
      c.classList.toggle('dim', !related[c.getAttribute('data-nid')]);
    });
    edgeEls.forEach(function (el) {
      var on = related[el.getAttribute('data-a')] && related[el.getAttribute('data-b')];
      el.classList.toggle('dim', !on);
    });
  }
  function reset() {
    cards.forEach(function (c) { c.classList.remove('dim'); });
    edgeEls.forEach(function (el) { el.classList.remove('dim'); });
  }
  cards.forEach(function (c) {
    c.style.cursor = 'pointer';
    c.addEventListener('click', function (e) { e.stopPropagation(); focus(c.getAttribute('data-nid')); });
  });
  stage.addEventListener('click', reset);
})();
</script>
</body>
</html>`;
}
