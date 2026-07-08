import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { deepMerge, parseGitlab } from "../src/parse/gitlab.js";
import type { Job, PipelineModel } from "../src/model.js";

const here = dirname(fileURLToPath(import.meta.url));
const gitlabDir = join(here, "fixtures", "gitlab");

function load(fixture: string): PipelineModel {
  const path = join(gitlabDir, `${fixture}.yml`);
  return parseGitlab(readFileSync(path, "utf8"), {
    name: fixture,
    baseDir: gitlabDir,
  });
}

function byId(m: PipelineModel, id: string): Job {
  const j = m.jobs.find((x) => x.id === id);
  if (!j) throw new Error(`no job ${id}`);
  return j;
}

const fixtures = [
  "stages-only",
  "needs-override",
  "extends",
  "include-main",
  "dependencies",
];

describe("GitLab parser — model snapshots", () => {
  for (const fixture of fixtures) {
    it(`${fixture} matches snapshot`, () => {
      expect(load(fixture)).toMatchSnapshot();
    });
  }
});

describe("GitLab parser — staging", () => {
  it("stage order produces implicit previous-stage needs", () => {
    const m = load("stages-only");
    expect(byId(m, "compile").needs).toEqual([]); // first stage
    expect(byId(m, "lint").needs).toEqual(["compile"]);
    expect(byId(m, "unit").needs).toEqual(["compile"]);
    expect(byId(m, "release").needs).toEqual(["lint", "unit"]); // both test jobs
    expect(m.issues).toEqual([]);
  });

  it("explicit needs overrides staging; empty needs means no deps", () => {
    const m = load("needs-override");
    expect(byId(m, "fast-test").needs).toEqual(["compile"]); // not slow-test
    expect(byId(m, "slow-test").needs).toEqual(["compile"]); // implicit
    expect(byId(m, "notify").needs).toEqual([]); // needs: []
  });
});

describe("GitLab parser — extends & include", () => {
  it("resolves extends chains and hides templates", () => {
    const m = load("extends");
    // .base and .tested are templates, not jobs.
    expect(m.jobs.map((j) => j.id).sort()).toEqual(["deploy", "integration"]);
    // stage inherited through .tested -> .base chain.
    expect(byId(m, "integration").stage).toBe("test");
    expect(byId(m, "deploy").needs).toEqual(["integration"]);
  });

  it("resolves a local include for both templates and stages", () => {
    const m = load("include-main");
    // stages came from the included file.
    expect(byId(m, "test").needs).toEqual(["build"]);
    expect(byId(m, "build").artifacts.produces).toEqual(["build"]);
    expect(byId(m, "test").artifacts.consumes).toEqual(["build"]);
    // .node template is not emitted as a job.
    expect(m.jobs.some((j) => j.id === ".node")).toBe(false);
  });
});

describe("GitLab parser — dependencies / artifact flow", () => {
  it("explicit dependencies are solid; default is implicit (dashed)", () => {
    const m = load("dependencies");
    // explicit dependency -> not implicit
    expect(byId(m, "unit").artifacts.consumes).toEqual(["compile"]);
    expect(byId(m, "unit").artifacts.implicitConsumes).toBeUndefined();
    // no dependencies key -> consumes all earlier-stage producers, implicit
    expect(byId(m, "e2e").artifacts.consumes).toEqual(["compile", "assets"]);
    expect(byId(m, "e2e").artifacts.implicitConsumes).toEqual([
      "compile",
      "assets",
    ]);
    // dependencies: [] -> consumes nothing
    expect(byId(m, "lint").artifacts.consumes).toEqual([]);
    // deploy explicitly depends on assets only
    expect(byId(m, "deploy").artifacts.consumes).toEqual(["assets"]);
  });
});

describe("deepMerge — arrays replace, maps deep-merge", () => {
  it("maps deep-merge", () => {
    const out = deepMerge(
      { variables: { A: "1", B: "2" } },
      { variables: { B: "20", C: "30" } },
    );
    expect(out).toEqual({ variables: { A: "1", B: "20", C: "30" } });
  });

  it("arrays replace wholesale", () => {
    const out = deepMerge({ tags: ["a", "b"] }, { tags: ["c"] });
    expect(out).toEqual({ tags: ["c"] });
  });

  it("scalars override and new keys are added", () => {
    const out = deepMerge({ image: "a", keep: 1 }, { image: "b", add: 2 });
    expect(out).toEqual({ image: "b", keep: 1, add: 2 });
  });
});
