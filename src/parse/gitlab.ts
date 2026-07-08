/**
 * GitLab CI parser -> PipelineModel.
 *
 * Rules encoded (see plan §"Parser rules"):
 *  - Default execution order is stage order: every job in stage N implicitly
 *    needs all jobs in stage N−1 — UNLESS the job declares `needs`, which
 *    overrides staging for that job.
 *  - Resolve `extends` (deep-merge, parent-first) and local `include:` files
 *    before anything else.
 *  - Hidden jobs (".template") are not jobs, but can be `extends` targets.
 *  - `dependencies:` affects artifact flow only, not ordering.
 *  - `artifacts.paths` => produces (keyed by producing job id). Consumption is
 *    the `dependencies` list, or (default) all earlier-stage artifact producers,
 *    marked implicit so the renderer can dash those edges.
 *
 * Deep-merge semantics (critical): arrays REPLACE, maps DEEP-MERGE.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  buildModel,
  type Artifacts,
  type Job,
  type PipelineModel,
} from "../model.js";

type YamlObj = Record<string, unknown>;

export type GitlabParseOptions = {
  name?: string;
  /** Base directory used to resolve local `include:` paths from disk. */
  baseDir?: string;
  /**
   * Reader for local includes. Returns file contents or null if missing.
   * Injectable for tests; defaults to reading from `baseDir` on disk.
   */
  readFile?: (relPath: string) => string | null;
};

/** Top-level keys that configure the pipeline rather than declaring a job. */
const RESERVED_KEYS = new Set([
  "default",
  "include",
  "stages",
  "variables",
  "workflow",
  "image",
  "services",
  "before_script",
  "after_script",
  "cache",
]);

const DEFAULT_STAGES = ["build", "test", "deploy"];
const DEFAULT_JOB_STAGE = "test";

export function parseGitlab(
  yamlText: string,
  opts: GitlabParseOptions = {},
): PipelineModel {
  const readFile = opts.readFile ?? diskReader(opts.baseDir);
  const main = (parseYaml(yamlText) ?? {}) as YamlObj;

  // 1. Resolve includes: gather included docs (nested-first), main doc wins.
  const docs = [...gatherIncludeDocs(main, readFile, new Set()), main];
  const merged = docs.reduce<YamlObj>((acc, d) => deepMerge(acc, d), {});

  const name = readPipelineName(merged) ?? opts.name ?? ".gitlab-ci";

  // 2. Split top-level keys into "raw jobs" (incl. hidden templates) vs config.
  const rawJobs: Record<string, YamlObj> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (RESERVED_KEYS.has(key)) continue;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      rawJobs[key] = value as YamlObj;
    }
  }

  // 3. Resolve `extends` for every job/template (parent-first deep-merge).
  const resolved: Record<string, YamlObj> = {};
  for (const key of Object.keys(rawJobs)) {
    resolved[key] = resolveExtends(key, rawJobs, new Set());
  }

  // 4. Visible jobs = non-hidden keys. Hidden (".x") remain only as templates.
  const visibleNames = Object.keys(resolved).filter((k) => !k.startsWith("."));

  // 5. Stage ordering.
  const stagesList = buildStageList(merged, resolved, visibleNames);
  const stageOf = (name: string): string => {
    const s = resolved[name]?.stage;
    return typeof s === "string" ? s : DEFAULT_JOB_STAGE;
  };
  const jobsByStage = new Map<string, string[]>();
  for (const stage of stagesList) jobsByStage.set(stage, []);
  for (const jobName of visibleNames) {
    const stage = stageOf(jobName);
    if (!jobsByStage.has(stage)) jobsByStage.set(stage, []);
    jobsByStage.get(stage)!.push(jobName);
  }
  // Ordered list of stages that actually contain jobs, for "previous stage".
  const nonEmptyStages = stagesList.filter(
    (s) => (jobsByStage.get(s) ?? []).length > 0,
  );
  const prevStageOf = (stage: string): string | null => {
    const idx = nonEmptyStages.indexOf(stage);
    return idx > 0 ? nonEmptyStages[idx - 1]! : null;
  };

  // Which jobs produce artifacts (for implicit consumption resolution).
  const producers = new Set<string>();
  for (const jobName of visibleNames) {
    if (hasArtifactPaths(resolved[jobName]!)) producers.add(jobName);
  }
  const stageIndex = new Map(stagesList.map((s, i) => [s, i]));

  // 6. Build Job objects.
  const jobs: Job[] = [];
  for (const jobName of visibleNames) {
    const cfg = resolved[jobName]!;
    const stage = stageOf(jobName);
    const condition = readCondition(cfg);

    // needs: explicit overrides staging; absent => implicit previous-stage deps.
    let needs: string[];
    if ("needs" in cfg) {
      needs = readNeeds(cfg.needs);
    } else {
      const prev = prevStageOf(stage);
      needs = prev ? [...(jobsByStage.get(prev) ?? [])] : [];
    }

    const artifacts = buildArtifacts(
      jobName,
      cfg,
      producers,
      stageOf,
      stageIndex,
      visibleNames,
    );

    jobs.push({ id: jobName, name: jobName, needs, stage, artifacts, condition });
  }

  return buildModel("gitlab", name, jobs);
}

// ---------------------------------------------------------------------------
// Includes
// ---------------------------------------------------------------------------

function diskReader(baseDir?: string): (relPath: string) => string | null {
  const base = baseDir ?? process.cwd();
  return (relPath) => {
    try {
      return readFileSync(resolve(base, relPath), "utf8");
    } catch {
      return null;
    }
  };
}

/**
 * Gather docs referenced by local `include:` entries, depth-first with the
 * nested includes emitted before the file that included them, so a later
 * `reduce(deepMerge)` gives the main doc the highest precedence.
 */
function gatherIncludeDocs(
  doc: YamlObj,
  readFile: (relPath: string) => string | null,
  visited: Set<string>,
): YamlObj[] {
  const out: YamlObj[] = [];
  for (const rel of normalizeIncludes(doc.include)) {
    if (visited.has(rel)) continue;
    visited.add(rel);
    const text = readFile(rel);
    if (text == null) continue;
    const child = (parseYaml(text) ?? {}) as YamlObj;
    out.push(...gatherIncludeDocs(child, readFile, visited));
    out.push(child);
  }
  return out;
}

/** Normalize the many `include:` shapes down to a list of local file paths. */
function normalizeIncludes(include: unknown): string[] {
  const paths: string[] = [];
  const pushEntry = (entry: unknown): void => {
    if (typeof entry === "string") {
      paths.push(entry);
    } else if (entry && typeof entry === "object") {
      const local = (entry as YamlObj).local;
      if (typeof local === "string") paths.push(local);
      // remote/project/template includes are out of scope for v1.
    }
  };
  if (Array.isArray(include)) include.forEach(pushEntry);
  else if (include != null) pushEntry(include);
  return paths;
}

// ---------------------------------------------------------------------------
// extends
// ---------------------------------------------------------------------------

function resolveExtends(
  name: string,
  rawJobs: Record<string, YamlObj>,
  seen: Set<string>,
): YamlObj {
  const raw = rawJobs[name];
  if (!raw) return {};
  if (seen.has(name)) return stripExtends(raw); // guard extends cycles
  const nextSeen = new Set(seen).add(name);

  const parents = toStringArray(raw.extends);
  // parent-first, left-to-right: later parents override earlier ones.
  let merged: YamlObj = {};
  for (const parent of parents) {
    merged = deepMerge(merged, resolveExtends(parent, rawJobs, nextSeen));
  }
  // The job's own keys win over all inherited ones.
  return deepMerge(merged, stripExtends(raw));
}

function stripExtends(job: YamlObj): YamlObj {
  const { extends: _extends, ...rest } = job;
  return rest;
}

// ---------------------------------------------------------------------------
// Deep merge: arrays REPLACE, maps DEEP-MERGE
// ---------------------------------------------------------------------------

export function deepMerge(a: YamlObj, b: YamlObj): YamlObj {
  const result: YamlObj = { ...a };
  for (const [key, bVal] of Object.entries(b)) {
    const aVal = result[key];
    if (isPlainObject(aVal) && isPlainObject(bVal)) {
      result[key] = deepMerge(aVal, bVal);
    } else {
      // arrays and scalars replace wholesale
      result[key] = clone(bVal);
    }
  }
  return result;
}

function isPlainObject(v: unknown): v is YamlObj {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

function clone<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => clone(x)) as unknown as T;
  if (isPlainObject(v)) {
    const out: YamlObj = {};
    for (const [k, val] of Object.entries(v)) out[k] = clone(val);
    return out as unknown as T;
  }
  return v;
}

// ---------------------------------------------------------------------------
// Stages, needs, artifacts, conditions
// ---------------------------------------------------------------------------

function buildStageList(
  merged: YamlObj,
  resolved: Record<string, YamlObj>,
  visibleNames: string[],
): string[] {
  const declared = Array.isArray(merged.stages)
    ? (merged.stages.filter((s) => typeof s === "string") as string[])
    : DEFAULT_STAGES;
  const list = [...declared];
  // Append any stage referenced by a job but not declared (encounter order).
  for (const name of visibleNames) {
    const s = resolved[name]?.stage;
    const stage = typeof s === "string" ? s : DEFAULT_JOB_STAGE;
    if (!list.includes(stage)) list.push(stage);
  }
  return list;
}

function readNeeds(needs: unknown): string[] {
  if (!Array.isArray(needs)) return typeof needs === "string" ? [needs] : [];
  const out: string[] = [];
  for (const entry of needs) {
    if (typeof entry === "string") out.push(entry);
    else if (entry && typeof entry === "object") {
      const job = (entry as YamlObj).job;
      if (typeof job === "string") out.push(job);
    }
  }
  return out;
}

function hasArtifactPaths(cfg: YamlObj): boolean {
  const artifacts = cfg.artifacts as YamlObj | undefined;
  return (
    !!artifacts &&
    Array.isArray(artifacts.paths) &&
    artifacts.paths.length > 0
  );
}

function buildArtifacts(
  jobName: string,
  cfg: YamlObj,
  producers: Set<string>,
  stageOf: (name: string) => string,
  stageIndex: Map<string, number>,
  visibleNames: string[],
): Artifacts {
  const produces = producers.has(jobName) ? [jobName] : [];

  // Explicit `dependencies:` (including an empty list) governs consumption.
  if ("dependencies" in cfg) {
    return { produces, consumes: toStringArray(cfg.dependencies) };
  }

  // Default: consume artifacts from all earlier-stage producers (implicit).
  const myStageIdx = stageIndex.get(stageOf(jobName)) ?? 0;
  const consumes: string[] = [];
  for (const other of visibleNames) {
    if (other === jobName) continue;
    if (!producers.has(other)) continue;
    const otherIdx = stageIndex.get(stageOf(other)) ?? 0;
    if (otherIdx < myStageIdx) consumes.push(other);
  }
  return consumes.length > 0
    ? { produces, consumes, implicitConsumes: [...consumes] }
    : { produces, consumes };
}

function readCondition(cfg: YamlObj): string | undefined {
  if (typeof cfg.if === "string") return cfg.if;
  if (Array.isArray(cfg.rules)) {
    const clauses: string[] = [];
    for (const rule of cfg.rules) {
      if (rule && typeof rule === "object") {
        const ifExpr = (rule as YamlObj).if;
        if (typeof ifExpr === "string") clauses.push(ifExpr);
      }
    }
    if (clauses.length > 0) return clauses.join(" | ");
  }
  return undefined;
}

function readPipelineName(merged: YamlObj): string | undefined {
  const workflow = merged.workflow as YamlObj | undefined;
  if (workflow && typeof workflow.name === "string") return workflow.name;
  return undefined;
}

function toStringArray(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return [];
}
