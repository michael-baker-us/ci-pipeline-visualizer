import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseGithub } from "../src/parse/github.js";
import { renderSummary } from "../src/render/terminal.js";

const here = dirname(fileURLToPath(import.meta.url));

function loadGithub(fixture: string) {
  const path = join(here, "fixtures", "github", `${fixture}.yml`);
  return parseGithub(readFileSync(path, "utf8"), { name: fixture });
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

  it("flags unknown needs", () => {
    const { text, hasIssues } = renderSummary(
      loadGithub("unknown-needs"),
      "unknown-needs.yml",
    );
    expect(hasIssues).toBe(true);
    expect(text).toContain('needs unknown job "pubish"');
  });
});
