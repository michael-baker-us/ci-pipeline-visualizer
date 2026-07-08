import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseGithub } from "../src/parse/github.js";
import { renderHtml } from "../src/render/html.js";
import { applyTimings, deriveTimingOverlay } from "../src/timings.js";
import type { Job, PipelineModel } from "../src/model.js";

const here = dirname(fileURLToPath(import.meta.url));
function loadGithub(fixture: string) {
  const path = join(here, "fixtures", "github", `${fixture}.yml`);
  return parseGithub(readFileSync(path, "utf8"), { name: fixture });
}

const fixtures = ["chain", "fanout", "matrix", "artifacts", "diamond"];

describe("html renderer — self-contained", () => {
  for (const fixture of fixtures) {
    it(`${fixture} output has zero external URLs`, () => {
      const html = renderHtml(loadGithub(fixture));
      expect(html).not.toMatch(/https?:\/\//i);
      expect(html).toContain("<svg");
      expect(html).toContain("<!doctype html>");
    });
  }

  it("renders matrix groups inside a labeled container", () => {
    const html = renderHtml(loadGithub("matrix"));
    expect(html).toContain("matrix-box");
    expect(html).toContain("matrix-label");
  });

  it("draws dashed artifact edges with labels", () => {
    const html = renderHtml(loadGithub("artifacts"));
    expect(html).toContain("edge artifact");
    expect(html).toContain("artifact-label");
  });

  it("colors cards and thickens critical edges when timings are present", () => {
    const m = loadGithub("diamond");
    applyTimings(m, readFileSync(join(here, "fixtures", "runs", "diamond.json"), "utf8"));
    const html = renderHtml(m, { timing: deriveTimingOverlay(m) });
    expect(html).toContain("needs critical"); // thickened critical edge class
    expect(html).toMatch(/style="fill:rgb/); // duration color scale
  });
});

describe("html renderer — scale", () => {
  it("generates a 100-job graph well under 1 second", () => {
    const model = syntheticModel(100);
    const t0 = performance.now();
    const html = renderHtml(model);
    const elapsed = performance.now() - t0;
    expect(html).toContain("<svg");
    expect(elapsed).toBeLessThan(1000);
  });
});

/** Build a wide fan-in/out model: layers of 10 jobs, each depending on 2 prior. */
function syntheticModel(n: number): PipelineModel {
  const jobs: Job[] = [];
  for (let i = 0; i < n; i++) {
    const needs: string[] = [];
    if (i >= 10) {
      needs.push(`job${i - 10}`);
      if (i >= 11) needs.push(`job${i - 11}`);
    }
    jobs.push({
      id: `job${i}`,
      name: `job${i}`,
      needs,
      artifacts: { produces: [], consumes: [] },
    });
  }
  return { source: "github", name: "synthetic-100", jobs, issues: [] };
}
