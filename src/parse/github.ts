/**
 * GitHub Actions workflow parser -> PipelineModel.
 *
 * Rules encoded (see plan §"Parser rules"):
 *  - Jobs with no `needs` are roots. `needs: job` and `needs: [a, b]` both valid.
 *  - Matrix: expand `strategy.matrix` combinations (cap at MATRIX_CAP) into jobs
 *    sharing a `matrixGroup`; `include`/`exclude` handled naively.
 *  - Artifacts: `actions/upload-artifact` / `download-artifact` steps map to
 *    produces/consumes by the `with.name` (default "artifact").
 *  - Reusable workflow calls (`uses:` at job level) become one opaque job labeled
 *    with the workflow path.
 *  - `needs` referencing a matrix job key expands to all of that job's ids.
 */

import { parse as parseYaml } from "yaml";
import {
  buildModel,
  MATRIX_CAP,
  type Issue,
  type Job,
  type PipelineModel,
} from "../model.js";

type YamlObj = Record<string, unknown>;

export function parseGithub(
  yamlText: string,
  opts: { name?: string } = {},
): PipelineModel {
  const doc = (parseYaml(yamlText) ?? {}) as YamlObj;
  const name =
    (typeof doc.name === "string" && doc.name) || opts.name || "workflow";

  const jobsObj = (doc.jobs ?? {}) as YamlObj;
  const preIssues: Issue[] = [];

  // First pass: expand each declared job key into one or more concrete jobs,
  // and record how each key maps to its resulting ids so we can resolve `needs`.
  const keyToIds = new Map<string, string[]>();
  const built: Array<{ job: Job; rawNeeds: string[] }> = [];

  for (const [key, rawJob] of Object.entries(jobsObj)) {
    const j = (rawJob ?? {}) as YamlObj;
    const rawNeeds = toStringArray(j.needs);
    const condition = typeof j.if === "string" ? j.if : undefined;

    // Reusable workflow call: a `uses:` at job level -> single opaque job.
    if (typeof j.uses === "string") {
      const job: Job = {
        id: key,
        name: j.uses,
        needs: [],
        artifacts: { produces: [], consumes: [] },
        condition,
      };
      keyToIds.set(key, [key]);
      built.push({ job, rawNeeds });
      continue;
    }

    const artifacts = artifactsFromSteps(j.steps);
    const matrix = readMatrix(j);
    const combos = matrix ? expandMatrix(matrix) : null;

    if (combos && combos.rows.length > 0) {
      let rows = combos.rows;
      if (rows.length > MATRIX_CAP) {
        preIssues.push({
          kind: "matrix-cap-exceeded",
          message: `matrix job "${key}" expands to ${rows.length} combinations; capped at ${MATRIX_CAP}`,
          jobs: [key],
        });
        rows = rows.slice(0, MATRIX_CAP);
      }
      const ids: string[] = [];
      for (const row of rows) {
        const suffix = matrixLabel(combos.orderedKeys, row);
        const id = `${key} (${suffix})`;
        ids.push(id);
        built.push({
          job: {
            id,
            name: id,
            needs: [],
            matrixGroup: key,
            // Clone artifacts so sibling matrix jobs don't share arrays.
            artifacts: {
              produces: [...artifacts.produces],
              consumes: [...artifacts.consumes],
            },
            condition,
          },
          rawNeeds,
        });
      }
      keyToIds.set(key, ids);
    } else {
      const job: Job = {
        id: key,
        name: key,
        needs: [],
        artifacts,
        condition,
      };
      keyToIds.set(key, [key]);
      built.push({ job, rawNeeds });
    }
  }

  // Second pass: resolve needs. A need on a job key expands to *all* ids that
  // key produced (matrix jobs wait for every variation). Unknown keys are kept
  // verbatim so model-level issue detection flags them.
  for (const { job, rawNeeds } of built) {
    const resolved: string[] = [];
    for (const need of rawNeeds) {
      const ids = keyToIds.get(need);
      if (ids) resolved.push(...ids);
      else resolved.push(need);
    }
    job.needs = resolved;
  }

  return buildModel(
    "github",
    name,
    built.map((b) => b.job),
    preIssues,
  );
}

// ---------------------------------------------------------------------------
// Matrix expansion
// ---------------------------------------------------------------------------

type Matrix = {
  arrayKeys: string[];
  arrays: Record<string, unknown[]>;
  include: YamlObj[];
  exclude: YamlObj[];
};

function readMatrix(job: YamlObj): Matrix | null {
  const strategy = job.strategy as YamlObj | undefined;
  const matrix = strategy?.matrix as YamlObj | undefined;
  if (!matrix || typeof matrix !== "object") return null;

  const arrayKeys: string[] = [];
  const arrays: Record<string, unknown[]> = {};
  for (const [k, v] of Object.entries(matrix)) {
    if (k === "include" || k === "exclude") continue;
    if (Array.isArray(v)) {
      arrayKeys.push(k);
      arrays[k] = v;
    }
  }
  const include = Array.isArray(matrix.include)
    ? (matrix.include as YamlObj[])
    : [];
  const exclude = Array.isArray(matrix.exclude)
    ? (matrix.exclude as YamlObj[])
    : [];

  if (arrayKeys.length === 0 && include.length === 0) return null;
  return { arrayKeys, arrays, include, exclude };
}

type Combo = Record<string, unknown>;

function expandMatrix(m: Matrix): { rows: Combo[]; orderedKeys: string[] } {
  // 1. Cartesian product over the array-valued keys.
  let rows: Combo[] = m.arrayKeys.length > 0 ? [{}] : [];
  for (const key of m.arrayKeys) {
    const next: Combo[] = [];
    for (const combo of rows) {
      for (const value of m.arrays[key]!) {
        next.push({ ...combo, [key]: value });
      }
    }
    rows = next;
  }

  // 2. exclude: drop combos that match all keys of an exclude entry.
  if (m.exclude.length > 0) {
    rows = rows.filter(
      (combo) => !m.exclude.some((ex) => matchesAll(combo, ex)),
    );
  }

  // 3. include: merge into combos matching on shared matrix keys; otherwise
  //    append as a new combo. (Naive per plan.)
  for (const inc of m.include) {
    const overlapKeys = Object.keys(inc).filter((k) =>
      m.arrayKeys.includes(k),
    );
    let merged = false;
    for (const combo of rows) {
      if (overlapKeys.every((k) => combo[k] === inc[k])) {
        Object.assign(combo, inc);
        merged = true;
      }
    }
    if (!merged) rows.push({ ...inc });
  }

  // Deterministic key order for labels: array keys first, then include-only keys.
  const orderedKeys = [...m.arrayKeys];
  for (const inc of m.include) {
    for (const k of Object.keys(inc)) {
      if (!orderedKeys.includes(k)) orderedKeys.push(k);
    }
  }

  return { rows, orderedKeys };
}

function matchesAll(combo: Combo, subset: YamlObj): boolean {
  return Object.entries(subset).every(([k, v]) => combo[k] === v);
}

function matrixLabel(orderedKeys: string[], combo: Combo): string {
  const parts: string[] = [];
  for (const k of orderedKeys) {
    if (k in combo) parts.push(`${k} ${stringifyValue(combo[k])}`);
  }
  return parts.join(", ");
}

function stringifyValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

// ---------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------

function artifactsFromSteps(steps: unknown): {
  produces: string[];
  consumes: string[];
} {
  const produces: string[] = [];
  const consumes: string[] = [];
  if (!Array.isArray(steps)) return { produces, consumes };

  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const s = step as YamlObj;
    const uses = typeof s.uses === "string" ? s.uses : "";
    const action = uses.split("@")[0]; // strip version ref
    const withObj = (s.with ?? {}) as YamlObj;
    const artifactName =
      typeof withObj.name === "string" ? withObj.name : "artifact";

    if (action === "actions/upload-artifact") {
      if (!produces.includes(artifactName)) produces.push(artifactName);
    } else if (action === "actions/download-artifact") {
      if (!consumes.includes(artifactName)) consumes.push(artifactName);
    }
  }
  return { produces, consumes };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toStringArray(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return [];
}
