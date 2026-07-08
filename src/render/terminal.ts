/**
 * Terminal summary: job/layer/parallelism counts, the layer structure, and any
 * detected issues. Pure string building — the caller (CLI) decides on exit code
 * based on `hasIssues`.
 */

import { computeLayout, maxParallelism, type Layout } from "../layout.js";
import type { PipelineModel } from "../model.js";
import { criticalPath, formatDuration } from "../timings.js";

export type Summary = {
  text: string;
  hasIssues: boolean;
};

export function renderSummary(
  model: PipelineModel,
  label: string,
  layout: Layout = computeLayout(model),
): Summary {
  const lines: string[] = [];
  const layerCount = layout.layers.length;
  const parallelism = maxParallelism(layout);

  lines.push(
    `${label} — ${model.jobs.length} ${plural(model.jobs.length, "job")}, ` +
      `${layerCount} ${plural(layerCount, "layer")}, max parallelism ${parallelism}`,
  );

  if (layout.layers.length > 0) {
    const layerStr = layout.layers
      .map((col) => `[${col.join(", ")}]`)
      .join(" -> ");
    lines.push(`Layers: ${layerStr}`);
  }

  const critical = criticalPathLine(model);
  if (critical) lines.push(critical);

  lines.push(`Issues: ${model.issues.length}`);
  for (const issue of model.issues) {
    lines.push(`  ! ${issue.message}`);
  }

  return { text: lines.join("\n"), hasIssues: model.issues.length > 0 };
}

/**
 * "critical path 14m 12s: build (4m) -> e2e (8m) -> deploy (2m 12s)".
 * Only emitted when run data has been applied (jobs carry durations).
 */
function criticalPathLine(model: PipelineModel): string | null {
  if (!model.jobs.some((j) => typeof j.duration === "number")) return null;
  const byId = new Map(model.jobs.map((j) => [j.id, j]));
  const path = criticalPath(model);
  if (path.length === 0) return null;
  const total = path.reduce((sum, id) => sum + (byId.get(id)?.duration ?? 0), 0);
  const steps = path
    .map((id) => `${id} (${formatDuration(byId.get(id)?.duration ?? 0)})`)
    .join(" -> ");
  return `Critical path ${formatDuration(total)}: ${steps}`;
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`;
}
