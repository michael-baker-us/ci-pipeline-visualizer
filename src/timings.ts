/**
 * Run-data ingestion + critical-path computation.
 *
 * Two run-data shapes are accepted:
 *   - GitHub: `gh run view --json jobs` -> { jobs: [{ name, startedAt, completedAt }] }
 *     Duration = completedAt − startedAt (ISO timestamps).
 *   - GitLab: pipeline jobs export -> [{ name, duration }] (duration in seconds),
 *     or wrapped as { jobs: [...] }.
 *
 * Job-name matching handles the mismatch between a run's matrix job name
 * ("test (18, ubuntu)", values only) and our model id ("test (node 18, os ubuntu)").
 */

import type { Job, PipelineModel } from "./model.js";

type RunEntry = {
  name?: string;
  startedAt?: string;
  completedAt?: string;
  started_at?: string;
  finished_at?: string;
  duration?: number;
};

/** Parse run JSON and write per-job `duration` (ms) onto the model in place. */
export function applyTimings(model: PipelineModel, runJson: string): void {
  const parsed = JSON.parse(runJson) as unknown;
  const entries = extractEntries(parsed);

  const durations = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.name) continue;
    const ms = entryDuration(entry);
    if (ms === null) continue;
    durations.set(entry.name, ms);
  }

  const matcher = new JobMatcher(model.jobs);
  for (const job of model.jobs) {
    const ms = matcher.lookup(job, durations);
    if (ms !== undefined) job.duration = ms;
  }
}

function extractEntries(parsed: unknown): RunEntry[] {
  if (Array.isArray(parsed)) return parsed as RunEntry[];
  if (parsed && typeof parsed === "object") {
    const jobs = (parsed as { jobs?: unknown }).jobs;
    if (Array.isArray(jobs)) return jobs as RunEntry[];
  }
  return [];
}

function entryDuration(entry: RunEntry): number | null {
  // GitLab-style explicit duration, in seconds.
  if (typeof entry.duration === "number" && isFinite(entry.duration)) {
    return Math.round(entry.duration * 1000);
  }
  // GitHub-style timestamps (camelCase from gh, snake_case from some exports).
  const start = entry.startedAt ?? entry.started_at;
  const end = entry.completedAt ?? entry.finished_at;
  if (start && end) {
    const ms = Date.parse(end) - Date.parse(start);
    if (isFinite(ms) && ms >= 0) return ms;
  }
  return null;
}

/**
 * Resolves a model job to a duration keyed by run-data name, trying, in order:
 * exact id, exact display name, then a "values-only" matrix normalization
 * (strip the matrix key names so "test (node 18, os ubuntu)" can match
 * "test (18, ubuntu)").
 */
class JobMatcher {
  private normalizedRun = new Map<string, string>(); // normalized -> original name

  constructor(private jobs: Job[]) {}

  lookup(job: Job, durations: Map<string, number>): number | undefined {
    if (durations.has(job.id)) return durations.get(job.id);
    if (durations.has(job.name)) return durations.get(job.name);

    // Lazily build a normalized index of run-data names.
    if (this.normalizedRun.size === 0) {
      for (const name of durations.keys()) {
        this.normalizedRun.set(normalizeMatrixName(name), name);
      }
    }
    const runName = this.normalizedRun.get(normalizeMatrixName(job.id));
    if (runName !== undefined) return durations.get(runName);
    return undefined;
  }
}

/**
 * Normalize a (possibly matrix) job name to `group (v1, v2, ...)` by dropping
 * matrix key labels: "test (node 18, os ubuntu)" -> "test (18|ubuntu)".
 * A run's "test (18, ubuntu)" normalizes to the same thing.
 */
function normalizeMatrixName(name: string): string {
  const m = name.match(/^(.*?)\s*\((.*)\)\s*$/);
  if (!m) return name.trim().toLowerCase();
  const group = m[1]!.trim().toLowerCase();
  const values = m[2]!
    .split(",")
    .map((part) => {
      const tokens = part.trim().split(/\s+/);
      // "node 18" -> "18"; a bare "18" stays "18".
      return tokens[tokens.length - 1]!.toLowerCase();
    })
    .sort() // order-independent so key order between run and model doesn't matter
    .join("|");
  return `${group}(${values})`;
}

// ---------------------------------------------------------------------------
// Critical path
// ---------------------------------------------------------------------------

export type TimingOverlay = {
  criticalPath: string[];
  minDuration: number;
  maxDuration: number;
};

/**
 * Longest-path-by-duration through the needs graph. Each node contributes its
 * own duration; the critical path is the maximum-weight root→sink path. Ties
 * break deterministically toward the predecessor with the smaller id.
 */
export function criticalPath(model: PipelineModel): string[] {
  const byId = new Map(model.jobs.map((j) => [j.id, j]));
  const best = new Map<string, number>();
  const pred = new Map<string, string | null>();
  const onStack = new Set<string>();

  const dur = (id: string): number => byId.get(id)?.duration ?? 0;

  const compute = (id: string): number => {
    const cached = best.get(id);
    if (cached !== undefined) return cached;
    if (onStack.has(id)) return 0; // cycle break
    onStack.add(id);
    let bestPredSum = 0;
    let chosen: string | null = null;
    const job = byId.get(id);
    if (job) {
      for (const need of job.needs) {
        if (!byId.has(need)) continue;
        const s = compute(need);
        // Pick the heaviest predecessor; always seed one (so the path extends
        // back to a root) with a deterministic smaller-id tie-break.
        if (chosen === null || s > bestPredSum || (s === bestPredSum && need < chosen)) {
          bestPredSum = s;
          chosen = need;
        }
      }
    }
    onStack.delete(id);
    best.set(id, dur(id) + bestPredSum);
    pred.set(id, chosen);
    return best.get(id)!;
  };

  let endId: string | null = null;
  let endBest = -1;
  for (const job of model.jobs) {
    const total = compute(job.id);
    if (total > endBest || (total === endBest && endId !== null && job.id < endId)) {
      endBest = total;
      endId = job.id;
    }
  }

  const path: string[] = [];
  let cur = endId;
  const guard = new Set<string>();
  while (cur && !guard.has(cur)) {
    guard.add(cur);
    path.unshift(cur);
    cur = pred.get(cur) ?? null;
  }
  return path;
}

/**
 * Bottlenecks = the jobs on the critical path, longest first (id tie-break).
 * These are the jobs where shaving time would shorten the whole pipeline.
 */
export function bottlenecks(model: PipelineModel): Array<{ id: string; duration: number }> {
  const byId = new Map(model.jobs.map((j) => [j.id, j]));
  return criticalPath(model)
    .map((id) => ({ id, duration: byId.get(id)?.duration ?? 0 }))
    .sort((a, b) => b.duration - a.duration || (a.id < b.id ? -1 : 1));
}

export function deriveTimingOverlay(model: PipelineModel): TimingOverlay {
  const durations = model.jobs
    .map((j) => j.duration)
    .filter((d): d is number => typeof d === "number");
  return {
    criticalPath: criticalPath(model),
    minDuration: durations.length ? Math.min(...durations) : 0,
    maxDuration: durations.length ? Math.max(...durations) : 0,
  };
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
