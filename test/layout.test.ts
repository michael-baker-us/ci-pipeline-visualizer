import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseGithub } from "../src/parse/github.js";
import { computeLayout, maxParallelism } from "../src/layout.js";

const here = dirname(fileURLToPath(import.meta.url));

function loadGithub(fixture: string) {
  const path = join(here, "fixtures", "github", `${fixture}.yml`);
  return parseGithub(readFileSync(path, "utf8"), { name: fixture });
}

describe("layout — longest-path layering", () => {
  it("matches hand-computed layers on the fan-out fixture", () => {
    const layout = computeLayout(loadGithub("fanout"));
    // install -> {lint, typecheck, unit} -> package
    expect(layout.layers).toEqual([
      ["install"],
      ["lint", "typecheck", "unit"],
      ["package"],
    ]);
    expect(maxParallelism(layout)).toBe(3);
  });

  it("chains produce one job per layer", () => {
    const layout = computeLayout(loadGithub("chain"));
    expect(layout.layers).toEqual([["lint"], ["build"], ["deploy"]]);
    expect(maxParallelism(layout)).toBe(1);
  });

  it("does not loop forever on a cyclic graph", () => {
    // Cycle-breaking still terminates and places every node exactly once, with
    // no empty layers left behind.
    const layout = computeLayout(loadGithub("cycle"));
    expect(layout.nodes.map((n) => n.id).sort()).toEqual(["a", "b", "c"]);
    expect(layout.layers.every((col) => col.length > 0)).toBe(true);
    expect(maxParallelism(layout)).toBe(1);
  });
});

describe("layout — determinism", () => {
  it("produces identical output across runs", () => {
    const a = computeLayout(loadGithub("matrix"));
    const b = computeLayout(loadGithub("matrix"));
    expect(a).toEqual(b);
  });

  it("coordinates snapshot (fan-out)", () => {
    const layout = computeLayout(loadGithub("fanout"));
    expect(
      layout.nodes.map((n) => ({
        id: n.id,
        layer: n.layer,
        order: n.order,
        x: n.x,
        y: n.y,
      })),
    ).toMatchSnapshot();
  });
});
