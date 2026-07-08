import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseGithub } from "../src/parse/github.js";
import type { PipelineModel } from "../src/model.js";

const here = dirname(fileURLToPath(import.meta.url));

function load(fixture: string): PipelineModel {
  const path = join(here, "fixtures", "github", `${fixture}.yml`);
  return parseGithub(readFileSync(path, "utf8"), { name: fixture });
}

const fixtures = [
  "chain",
  "fanout",
  "matrix",
  "artifacts",
  "reusable",
  "cycle",
  "unknown-needs",
];

describe("GitHub parser — model snapshots", () => {
  for (const fixture of fixtures) {
    it(`${fixture} matches snapshot`, () => {
      expect(load(fixture)).toMatchSnapshot();
    });
  }
});

describe("GitHub parser — specifics", () => {
  it("chain resolves linear needs", () => {
    const m = load("chain");
    expect(m.jobs.map((j) => j.id)).toEqual(["lint", "build", "deploy"]);
    expect(m.jobs.find((j) => j.id === "build")!.needs).toEqual(["lint"]);
    expect(m.issues).toEqual([]);
  });

  it("fanout resolves array needs and has no issues", () => {
    const m = load("fanout");
    expect(m.jobs.find((j) => j.id === "package")!.needs).toEqual([
      "lint",
      "typecheck",
      "unit",
    ]);
    expect(m.issues).toEqual([]);
  });

  it("matrix expands cartesian product with exclude and include", () => {
    const m = load("matrix");
    const testJobs = m.jobs.filter((j) => j.matrixGroup === "test");
    const ids = testJobs.map((j) => j.id).sort();
    // Base: node[18,20] x os[ubuntu,windows] = 4; exclude (18,windows) -> 3;
    // include (20,ubuntu,coverage) merges into existing; include (22,ubuntu) appends -> 4.
    expect(ids).toEqual([
      "test (node 18, os ubuntu)",
      "test (node 20, os ubuntu, coverage true)",
      "test (node 20, os windows)",
      "test (node 22, os ubuntu)",
    ]);
    // Every matrix job depends on the single build job.
    for (const j of testJobs) expect(j.needs).toEqual(["build"]);
  });

  it("artifacts map upload/download to produces/consumes", () => {
    const m = load("artifacts");
    expect(m.jobs.find((j) => j.id === "build")!.artifacts.produces).toEqual([
      "dist",
    ]);
    expect(m.jobs.find((j) => j.id === "e2e")!.artifacts.consumes).toEqual([
      "dist",
    ]);
    // "coverage" is consumed by report but produced by nobody.
    expect(m.issues.map((i) => i.kind)).toContain("orphaned-artifact");
  });

  it("reusable workflow becomes one opaque job labeled with its path", () => {
    const m = load("reusable");
    const deploy = m.jobs.find((j) => j.id === "deploy")!;
    expect(deploy.name).toBe("./.github/workflows/deploy.yml");
    expect(deploy.needs).toEqual(["build"]);
    expect(deploy.matrixGroup).toBeUndefined();
  });

  it("detects a dependency cycle with its path", () => {
    const m = load("cycle");
    const cycle = m.issues.find((i) => i.kind === "cycle");
    expect(cycle).toBeDefined();
    // Canonical rotation starts at "a".
    expect(cycle!.jobs).toEqual(["a", "c", "b", "a"]);
  });

  it("detects needs on an unknown job", () => {
    const m = load("unknown-needs");
    const issue = m.issues.find((i) => i.kind === "unknown-needs");
    expect(issue!.message).toContain('needs unknown job "pubish"');
  });
});
