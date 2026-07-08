import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseGithub } from "../src/parse/github.js";
import {
  applyTimings,
  bottlenecks,
  criticalPath,
  formatDuration,
} from "../src/timings.js";

const here = dirname(fileURLToPath(import.meta.url));

function loadGithub(fixture: string) {
  const path = join(here, "fixtures", "github", `${fixture}.yml`);
  return parseGithub(readFileSync(path, "utf8"), { name: fixture });
}
function loadRun(name: string) {
  return readFileSync(join(here, "fixtures", "runs", `${name}.json`), "utf8");
}

describe("timings — run-data ingestion", () => {
  it("parses GitHub ISO timestamps into ms durations", () => {
    const m = loadGithub("diamond");
    applyTimings(m, loadRun("diamond"));
    const dur = (id: string) => m.jobs.find((j) => j.id === id)!.duration;
    expect(dur("A")).toBe(1000);
    expect(dur("C")).toBe(10000);
    expect(dur("B1")).toBe(1000);
    expect(dur("D")).toBe(1000);
  });

  it("matches matrix run names (values-only) to model ids", () => {
    const m = loadGithub("matrix");
    applyTimings(m, loadRun("matrix")); // GitLab-style seconds
    const dur = (id: string) => m.jobs.find((j) => j.id === id)!.duration;
    expect(dur("build")).toBe(30_000);
    expect(dur("test (node 18, os ubuntu)")).toBe(120_000);
    expect(dur("test (node 20, os windows)")).toBe(200_000);
    expect(dur("test (node 22, os ubuntu)")).toBe(60_000);
  });
});

describe("timings — critical path", () => {
  it("follows the slower branch even when it has fewer nodes", () => {
    const m = loadGithub("diamond");
    applyTimings(m, loadRun("diamond"));
    // A->B1->B2->D is longer by node count (4) but A->C->D is slower by duration.
    expect(criticalPath(m)).toEqual(["A", "C", "D"]);
  });

  it("orders bottlenecks longest-first", () => {
    const m = loadGithub("diamond");
    applyTimings(m, loadRun("diamond"));
    const b = bottlenecks(m);
    expect(b.map((x) => x.id)).toEqual(["C", "A", "D"]); // 10s, 1s, 1s (id tie-break)
  });
});

describe("formatDuration", () => {
  it("formats compactly", () => {
    expect(formatDuration(852_000)).toBe("14m 12s");
    expect(formatDuration(240_000)).toBe("4m");
    expect(formatDuration(3_600_000)).toBe("1h");
    expect(formatDuration(500)).toBe("500ms");
    expect(formatDuration(0)).toBe("0ms");
  });
});
