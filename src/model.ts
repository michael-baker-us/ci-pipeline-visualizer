/**
 * The common pipeline model. Both parsers (GitHub, GitLab) target this shape,
 * and every renderer + the timings/layout code reads only from here. Keeping this
 * the single source of truth is what lets us support two CI flavors (and, later,
 * more) without the renderers knowing which one produced the graph.
 */

export type Source = "github" | "gitlab";

export type Artifacts = {
  produces: string[];
  /**
   * Artifacts this job consumes. When the consumption is *implied* (GitLab's
   * default "download everything from earlier stages" behavior) rather than
   * explicitly declared, the name is recorded here and also flagged via
   * `implicitConsumes` so the renderer can draw those edges dashed.
   */
  consumes: string[];
  implicitConsumes?: string[];
};

export type Job = {
  /** Unique id. Matrix jobs expand to e.g. "test (node 18)". */
  id: string;
  name: string;
  /** Resolved dependency ids (may reference ids that don't exist -> issue). */
  needs: string[];
  /** GitLab stage, or a derived layer name. */
  stage?: string;
  /** Parent id for matrix expansions; groups sibling matrix jobs. */
  matrixGroup?: string;
  artifacts: Artifacts;
  /** Raw `if:` / `rules:` text, shown on the card. */
  condition?: string;
  /** ms, only when run data supplied. */
  duration?: number;
};

export type IssueKind =
  | "cycle"
  | "unknown-needs"
  | "orphaned-artifact"
  | "matrix-cap-exceeded";

export type Issue = {
  kind: IssueKind;
  message: string;
  /** Job ids involved; for a cycle this is the cycle path in order. */
  jobs?: string[];
};

export type PipelineModel = {
  source: Source;
  name: string;
  jobs: Job[];
  issues: Issue[];
};

/** Hard cap on expanded matrix jobs per matrix group. */
export const MATRIX_CAP = 20;

/**
 * Detect issues over an otherwise-built job list and return the completed model.
 * Parsers construct jobs, then hand off to this so issue detection lives in one
 * place and behaves identically across flavors.
 *
 * `preIssues` carries issues the parser already knows about (e.g. matrix cap
 * exceeded), which can't be recovered from the final job list alone.
 */
export function buildModel(
  source: Source,
  name: string,
  jobs: Job[],
  preIssues: Issue[] = [],
): PipelineModel {
  const issues: Issue[] = [...preIssues];
  const ids = new Set(jobs.map((j) => j.id));

  // Unknown needs: a job depends on an id that isn't in the graph.
  for (const job of jobs) {
    for (const need of job.needs) {
      if (!ids.has(need)) {
        issues.push({
          kind: "unknown-needs",
          message: `job "${job.id}" needs unknown job "${need}"`,
          jobs: [job.id, need],
        });
      }
    }
  }

  // Cycles: report each distinct cycle path once.
  for (const cycle of findCycles(jobs)) {
    issues.push({
      kind: "cycle",
      message: `dependency cycle: ${cycle.join(" -> ")}`,
      jobs: cycle,
    });
  }

  // Orphaned artifacts: consumed by some job but produced by none.
  const produced = new Set<string>();
  for (const job of jobs) {
    for (const a of job.artifacts.produces) produced.add(a);
  }
  const reportedOrphans = new Set<string>();
  for (const job of jobs) {
    for (const a of job.artifacts.consumes) {
      if (!produced.has(a) && !reportedOrphans.has(a)) {
        reportedOrphans.add(a);
        issues.push({
          kind: "orphaned-artifact",
          message: `artifact "${a}" is consumed (e.g. by "${job.id}") but never produced`,
          jobs: [job.id],
        });
      }
    }
  }

  return { source, name, jobs, issues };
}

/**
 * Find dependency cycles via DFS with a recursion stack. Returns each cycle as
 * an ordered list of ids that closes back on its first element
 * (e.g. ["a","b","a"]). Only needs pointing at real jobs form edges; unknown
 * needs are handled separately and can't create a cycle.
 */
export function findCycles(jobs: Job[]): string[][] {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenCycleKeys = new Set<string>();

  const visit = (id: string): void => {
    state.set(id, "visiting");
    stack.push(id);
    const job = byId.get(id);
    if (job) {
      for (const need of job.needs) {
        if (!byId.has(need)) continue; // unknown need, not an edge here
        const s = state.get(need);
        if (s === undefined) {
          visit(need);
        } else if (s === "visiting") {
          // Found a back-edge: extract the cycle from the stack.
          const start = stack.indexOf(need);
          const path = stack.slice(start);
          path.push(need); // close the loop
          const key = canonicalCycleKey(path);
          if (!seenCycleKeys.has(key)) {
            seenCycleKeys.add(key);
            cycles.push(path);
          }
        }
      }
    }
    stack.pop();
    state.set(id, "done");
  };

  for (const job of jobs) {
    if (state.get(job.id) === undefined) visit(job.id);
  }
  return cycles;
}

/**
 * Rotation-independent key for a cycle so we don't report the same loop twice
 * from different DFS entry points. The trailing closing node is dropped, the
 * ring is rotated to start at its lexicographically smallest node, then joined.
 */
function canonicalCycleKey(path: string[]): string {
  const ring = path.slice(0, -1); // drop the repeated closing node
  let minIdx = 0;
  for (let i = 1; i < ring.length; i++) {
    if (ring[i]! < ring[minIdx]!) minIdx = i;
  }
  const rotated = [...ring.slice(minIdx), ...ring.slice(0, minIdx)];
  return rotated.join(">");
}
