import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseGithub } from "../src/parse/github.js";
import { renderSummary } from "../src/render/terminal.js";
import { applyTimings } from "../src/timings.js";

const here = dirname(fileURLToPath(import.meta.url));

function loadGithub(fixture: string) {
  const path = join(here, "fixtures", "github", `${fixture}.yml`);
  return parseGithub(readFileSync(path, "utf8"), { name: fixture });
}
function loadRun(name: string) {
  return readFileSync(join(here, "fixtures", "runs", `${name}.json`), "utf8");
}

describe("terminal summary", () => {
  it("summarizes the fan-out pipeline", () => {
    const { text, hasIssues } = renderSummary(loadGithub("fanout"), "fanout.yml");
    expect(hasIssues).toBe(false);
    expect(text).toMatchSnapshot();
  });

  it("reports issues and flags hasIssues on the cycle fixture", () => {
    const { text, hasIssues } = renderSummary(loadGithub("cycle"), "cycle.yml");
    expect(hasIssues).toBe(true);
    expect(text).toContain("Issues: 1");
    expect(text).toContain("dependency cycle:");
  });

  it("adds a critical-path line only when timings are present", () => {
    const noTimings = renderSummary(loadGithub("diamond"), "diamond.yml");
    expect(noTimings.text).not.toContain("Critical path");

    const m = loadGithub("diamond");
    applyTimings(m, loadRun("diamond"));
    const withTimings = renderSummary(m, "diamond.yml");
    expect(withTimings.text).toContain("Critical path 12s: A (1s) -> C (10s) -> D (1s)");
  });

  it("flags unknown needs", () => {
    const { text, hasIssues } = renderSummary(
      loadGithub("unknown-needs"),
      "unknown-needs.yml",
    );
    expect(hasIssues).toBe(true);
    expect(text).toContain('needs unknown job "pubish"');
  });
});
