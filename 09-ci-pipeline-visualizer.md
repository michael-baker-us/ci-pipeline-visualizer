# CI Pipeline Visualizer

A tool that parses GitHub Actions workflows and GitLab CI pipelines into one common model and renders them as an interactive DAG in a self-contained HTML page: job dependencies, stages/parallelism, artifact flow, and — when run data is supplied — timings, the critical path, and bottlenecks.

---

## Instructions for the executing model

Follow milestones in order. The common pipeline model is the heart of the project: both parsers target it, both renderers read from it, and it must be complete (with tests) before any rendering exists. Static YAML analysis first; live timing data is a later, optional enrichment.

---

## Goals

- Parse GitHub Actions workflow YAML (`needs`, matrix, `if`, artifacts up/download) and GitLab CI YAML (`stages`, `needs`, `dependencies`, `extends`, `include` from local files, `artifacts`) into a common model.
- Render an interactive DAG as one self-contained HTML file: layered layout, job cards, artifact edges distinct from dependency edges, matrix jobs grouped.
- Terminal summary: job count, stage/layer structure, maximum parallelism, detected issues (cycles, needs on unknown jobs, orphaned artifacts).
- Timing overlay: given run data (JSON from `gh run view --json jobs` or GitLab pipeline API export supplied as a file), color jobs by duration, compute and highlight the **critical path**, and list bottlenecks (jobs on the critical path, longest first).

## Non-goals (do not build)

- No live API polling or watch mode; run data arrives as a JSON file the user exports.
- No editing of pipeline YAML.
- No support for Jenkins/CircleCI/Azure in v1 (but the common model makes them possible; note this in README).
- No server; output is static HTML.

---

## Tech stack (prescriptive)

- **Language:** TypeScript (Node 20+, ESM). **CLI:** `commander`. **YAML:** `yaml`.
- **Layout:** implement layered (Sugiyama-lite) layout yourself: (1) longest-path layering from the DAG, (2) within-layer ordering by barycenter of predecessors — two passes, good enough, no crossing-minimization research. Do **not** pull in a graph layout library; this is the algorithmic learning core.
- **Rendering:** hand-written SVG inside an HTML template with inline CSS/JS (pan/zoom via viewBox math, ~60 lines; hover tooltips; click-to-highlight ancestors/descendants). No CDN, no dependencies in the output file.
- **Testing:** `vitest`; snapshot tests on the model and on layout coordinates; fixture workflows covering each feature.

## Repository layout

```text
ci-visualizer/
  src/
    index.ts           # CLI: render, summary
    model.ts           # PipelineModel (below) + validation/issue detection
    parse/github.ts
    parse/gitlab.ts    # incl. extends resolution + local include:
    timings.ts         # run-data JSON -> per-job durations; critical path (longest path by duration)
    layout.ts          # DAG -> layers -> x/y coordinates
    render/html.ts     # model+layout(+timings) -> self-contained HTML/SVG
    render/terminal.ts # summary + issues
  test/fixtures/github/*.yml, gitlab/*.yml, runs/*.json
  test/*.test.ts
  README.md
```

## Common model

```ts
type PipelineModel = {
  source: "github" | "gitlab";
  name: string;
  jobs: Job[];
  issues: Issue[];              // cycles, unknown needs, artifact consumed but never produced
};
type Job = {
  id: string;                   // unique; matrix jobs expand to "test (node 18)" etc.
  name: string;
  needs: string[];              // resolved dependency ids
  stage?: string;               // gitlab stage or derived layer
  matrixGroup?: string;         // parent id for matrix expansions
  artifacts: { produces: string[]; consumes: string[] };
  condition?: string;           // raw `if:`/`rules:` text, shown on the card
  duration?: number;            // ms, only when run data supplied
};
```

## Parser rules (encode these)

**GitHub Actions:** jobs with no `needs` are roots. `needs: job` and `needs: [a, b]` both valid. Matrix: expand `strategy.matrix` combinations (cap at 20 with an issue warning beyond) into jobs sharing a `matrixGroup`; `include`/`exclude` handled naively (merge/filter combinations). Artifacts: `actions/upload-artifact` / `download-artifact` steps → `produces`/`consumes` by artifact `name` (default name `artifact`). Reusable workflow calls (`uses:` at job level) become a single opaque job labeled with the workflow path.

**GitLab CI:** default execution order is stage order (every job in stage N implicitly needs all jobs in stage N−1) **unless** the job has `needs`, which overrides staging for that job. Resolve `extends` (deep-merge, parent-first) and local `include:` files before anything else. Hidden jobs (`.template`) are not jobs. `dependencies:` affects artifact flow only, not ordering. `artifacts.paths` → produces; consumption = `dependencies` list or (default) all earlier-stage artifact producers — mark the default case as implicit and render those edges dashed.

**Issue detection:** dependency cycles (report the cycle path), `needs` on unknown/hidden jobs, artifacts consumed but never produced, matrix cap exceeded.

## CLI contract

```text
ci-viz render .github/workflows/ci.yml -o pipeline.html [--timings run.json]
ci-viz render .gitlab-ci.yml -o pipeline.html            # auto-detects flavor
ci-viz summary <file>                                     # terminal output, exit 1 if issues found
```

Flavor detection: `.gitlab-ci*` filename or presence of top-level `stages:`/`include:` → gitlab; presence of `on:`+`jobs:` → github; ambiguous → error asking for `--flavor`.

Terminal summary example:

```text
ci.yml — 14 jobs, 5 layers, max parallelism 6
Layers: [lint, typecheck] -> [build] -> [test (node 18), test (node 20), e2e] -> ...
Issues: 1
  ! job "deploy" needs unknown job "pubish"
With --timings: critical path 14m12s: build (4m) -> e2e (8m) -> deploy (2m12s)
```

## HTML output requirements

Jobs are rounded-rect cards (name, stage, duration badge when known) positioned by `layout.ts`; needs-edges solid, artifact-edges dashed with the artifact name as a mid-edge label; matrix groups drawn inside a labeled container. With timings: cards colored on a sequential scale by duration, critical-path edges thickened. Click a job → dim everything except ancestors+descendants; click background → reset. Pan (drag) + zoom (wheel). Must render fine with 100 jobs.

---

## Milestones

### M1 — Model + GitHub parser

- **Acceptance:** fixtures: simple chain, fan-out/fan-in, matrix (incl. include/exclude), artifacts, reusable workflow, a cycle, unknown needs. Model snapshots assert ids/needs/artifacts/issues exactly.

### M2 — GitLab parser

- **Acceptance:** fixtures: stage-only pipeline (implicit needs correct), `needs` overriding stages, `extends` chains (2 levels), local `include`, hidden jobs, `dependencies` artifact flow. Same snapshot discipline.

### M3 — Layout + terminal summary

- **Acceptance:** layering test (longest-path layers match hand-computed expectation on the fan-out fixture); barycenter ordering is deterministic; `summary` snapshot; exit code 1 on the cycle fixture.

### M4 — HTML renderer

- **Acceptance:** generated HTML for each fixture is written to `examples/` and committed; contains zero external URLs (grep the output for `http` as a test); a 100-job generated fixture renders under 1 s of generation time.

### M5 — Timings + critical path + polish

- **Acceptance:** longest-path-by-duration test on a diamond graph where the visually shorter branch is slower; bottleneck list ordered correctly; job-name matching between run JSON and model handles matrix names; README with embedded example screenshots (or committed example HTML links) and the model documented; CI green.

## Definition of done

`ci-viz render` on this project's own GitHub Actions workflow produces a correct interactive graph committed to `examples/`; all tests and CI green.

## Pitfalls to avoid

- YAML parses the unquoted key `on:` as boolean `true` in some schemas — parse GitHub workflows with the `yaml` package default schema and look up both `"on"` and `true` keys.
- GitLab `extends` merge semantics: arrays replace, maps deep-merge. Encode exactly that; add a test.
- Don't let matrix expansion explode the layout — the 20-job cap per matrix is a hard rule.
- SVG text doesn't wrap: truncate long job names with `…` and put the full name in the tooltip.
