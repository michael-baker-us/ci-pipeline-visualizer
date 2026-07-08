/**
 * Terminal summary: job/layer/parallelism counts, the layer structure, and any
 * detected issues. Pure string building — the caller (CLI) decides on exit code
 * based on `hasIssues`.
 */

import { computeLayout, maxParallelism, type Layout } from "../layout.js";
import type { PipelineModel } from "../model.js";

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

  lines.push(`Issues: ${model.issues.length}`);
  for (const issue of model.issues) {
    lines.push(`  ! ${issue.message}`);
  }

  return { text: lines.join("\n"), hasIssues: model.issues.length > 0 };
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`;
}
