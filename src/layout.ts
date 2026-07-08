/**
 * Sugiyama-lite layered layout. This is the algorithmic core of the project, so
 * it's implemented by hand rather than pulled from a graph-layout library.
 *
 *   1. Longest-path layering: layer(v) = max(layer(u)+1) over v's dependencies,
 *      0 for roots. Cycle-tolerant (a back-edge contributes 0 so it terminates).
 *   2. Within-layer ordering by barycenter of predecessor positions, two passes,
 *      with a stable id/declaration-order tie-break so output is deterministic.
 *
 * Layers flow left-to-right (each layer is a column); jobs stack vertically
 * within a column and each column is centered on a shared midline.
 */

import type { Job, PipelineModel } from "./model.js";

export type LayoutNode = {
  id: string;
  layer: number;
  /** Index of the node within its layer, after ordering. */
  order: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Layout = {
  nodes: LayoutNode[];
  /** Ordered job ids per layer; index is the layer number. */
  layers: string[][];
  width: number;
  height: number;
};

export type LayoutOptions = {
  cardWidth?: number;
  cardHeight?: number;
  gapX?: number;
  gapY?: number;
};

const DEFAULTS = { cardWidth: 190, cardHeight: 56, gapX: 90, gapY: 28 };

export function computeLayout(
  model: PipelineModel,
  options: LayoutOptions = {},
): Layout {
  const opts = { ...DEFAULTS, ...options };
  const jobs = model.jobs;
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const originalIndex = new Map(jobs.map((j, i) => [j.id, i]));

  const layerOf = assignLayers(jobs, byId);
  const maxLayer = Math.max(0, ...[...layerOf.values()]);

  // Group ids into layers, seeded in declaration order for a stable starting point.
  const raw: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const job of jobs) raw[layerOf.get(job.id)!]!.push(job.id);
  // Drop empty layers (a no-op for valid DAGs; can appear only when cycle-breaking
  // has pushed nodes past a now-empty layer) and renumber contiguously.
  const layers: string[][] = raw.filter((col) => col.length > 0);

  orderWithinLayers(layers, byId, originalIndex);

  // Assign coordinates. Column height = tallest layer; shorter columns center.
  const colHeights = layers.map(
    (col) => col.length * opts.cardHeight + Math.max(0, col.length - 1) * opts.gapY,
  );
  const maxColHeight = Math.max(0, ...colHeights);

  const nodes: LayoutNode[] = [];
  layers.forEach((col, layer) => {
    const colHeight = colHeights[layer]!;
    const topPad = (maxColHeight - colHeight) / 2;
    col.forEach((id, order) => {
      nodes.push({
        id,
        layer,
        order,
        x: layer * (opts.cardWidth + opts.gapX),
        y: topPad + order * (opts.cardHeight + opts.gapY),
        width: opts.cardWidth,
        height: opts.cardHeight,
      });
    });
  });

  const width =
    layers.length * opts.cardWidth + Math.max(0, layers.length - 1) * opts.gapX;
  const height = maxColHeight;

  return { nodes, layers, width, height };
}

/**
 * Longest-path layering via memoized DFS. Edge u->v means "v needs u", so u sits
 * in an earlier layer. Cycles are broken by returning 0 for a node already on the
 * recursion stack, which keeps the recursion finite; unknown needs are skipped.
 */
function assignLayers(jobs: Job[], byId: Map<string, Job>): Map<string, number> {
  const memo = new Map<string, number>();
  const onStack = new Set<string>();

  const layer = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (onStack.has(id)) return 0; // cycle: break the back-edge
    onStack.add(id);
    let best = 0;
    const job = byId.get(id);
    if (job) {
      for (const need of job.needs) {
        if (byId.has(need)) best = Math.max(best, layer(need) + 1);
      }
    }
    onStack.delete(id);
    memo.set(id, best);
    return best;
  };

  const result = new Map<string, number>();
  for (const job of jobs) result.set(job.id, layer(job.id));
  return result;
}

/**
 * Order nodes within each layer by the barycenter (mean position) of their
 * predecessors in the layer(s) they depend on. Two downward passes let the
 * ordering propagate; ties break on original declaration order for determinism.
 */
function orderWithinLayers(
  layers: string[][],
  byId: Map<string, Job>,
  originalIndex: Map<string, number>,
): void {
  const positionOf = new Map<string, number>();
  const refreshPositions = (): void => {
    for (const col of layers) {
      col.forEach((id, i) => positionOf.set(id, i));
    }
  };
  refreshPositions();

  const barycenter = (id: string, currentIndex: number): number => {
    const job = byId.get(id);
    if (!job) return currentIndex;
    const positions: number[] = [];
    for (const need of job.needs) {
      const p = positionOf.get(need);
      if (p !== undefined) positions.push(p);
    }
    if (positions.length === 0) return currentIndex; // keep put if no preds
    return positions.reduce((a, b) => a + b, 0) / positions.length;
  };

  for (let pass = 0; pass < 2; pass++) {
    for (let l = 1; l < layers.length; l++) {
      const col = layers[l]!;
      const keyed = col.map((id, i) => ({
        id,
        bc: barycenter(id, i),
        orig: originalIndex.get(id) ?? 0,
      }));
      keyed.sort((a, b) => a.bc - b.bc || a.orig - b.orig);
      layers[l] = keyed.map((k) => k.id);
      refreshPositions();
    }
  }
}

/** Max number of jobs in any single layer — the pipeline's peak parallelism. */
export function maxParallelism(layout: Layout): number {
  return Math.max(0, ...layout.layers.map((l) => l.length));
}
