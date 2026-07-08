# CI Pipeline Visualizer

Parse **GitHub Actions** workflows and **GitLab CI** pipelines into one common
model and render them as an interactive DAG in a single self-contained HTML file:
job dependencies, stages/parallelism, artifact flow, and — when run data is
supplied — timings, the critical path, and bottlenecks.

![This project's own CI pipeline](docs/img/self-ci.png)

*The tool run on its own `.github/workflows/ci.yml`: matrix jobs grouped in a
labeled container, solid dependency edges, dashed artifact edges labeled with the
artifact name.*

## Why

GitHub Actions and GitLab CI describe the same idea — a DAG of jobs with
dependencies and artifact hand-offs — in two very different YAML dialects. This
tool reduces both to a single [common model](#the-common-model) so that one set
of layout and rendering code works for either. Adding a third CI system later
(Jenkins, CircleCI, Azure) is "just" writing another parser to the same model.

## Install & build

```bash
npm install
npm run build       # compiles to dist/ (bin: ci-viz)
npm test            # vitest
npm run typecheck
```

During development you can run the CLI without building via `npm run dev -- …`
(which is `tsx src/index.ts`).

## CLI

```bash
# Render to a self-contained HTML file (flavor auto-detected)
ci-viz render .github/workflows/ci.yml -o pipeline.html
ci-viz render .gitlab-ci.yml            -o pipeline.html

# Overlay run timings (critical path, bottlenecks, per-job color scale)
ci-viz render .github/workflows/ci.yml -o pipeline.html \
  --timings <(gh run view <run-id> --json jobs)

# Terminal summary (exit code 1 if issues are found)
ci-viz summary .github/workflows/ci.yml

# Force a flavor when detection is ambiguous
ci-viz render pipeline.yml -o out.html --flavor gitlab
```

**Flavor detection:** a `.gitlab-ci*` filename, or a top-level `stages:` /
`include:`, means GitLab; `on:` + `jobs:` means GitHub; anything ambiguous errors
and asks for `--flavor`.

Example terminal summary:

```text
.github/workflows/ci.yml — 7 jobs, 4 layers, max parallelism 4
Layers: [install] -> [typecheck, test (node 18), test (node 20), test (node 22)] -> [build] -> [examples]
Issues: 0
```

With `--timings`, a critical-path line is added:

```text
Critical path 12s: A (1s) -> C (10s) -> D (1s)
```

## Timings overlay

Supply run data as a JSON file (no live API calls). Cards are colored on a
sequential scale by duration, the **critical path** (longest path *by duration*,
not by node count) is highlighted, and bottlenecks are the critical-path jobs
listed longest-first.

![Timing overlay with critical path](docs/img/diamond-timings.png)

*A diamond where the branch with fewer nodes (`A → C → D`) is slower; the critical
path correctly follows duration, not hop count.*

Two run-data shapes are accepted:

| Source | Command / export | Duration field |
| ------ | ---------------- | -------------- |
| GitHub | `gh run view <id> --json jobs` | `startedAt` / `completedAt` (ISO) |
| GitLab | pipeline jobs API export (array or `{ jobs: [...] }`) | `duration` (seconds) |

Matrix job names are matched leniently: a run's `test (18, ubuntu)` matches the
model's `test (node 18, os ubuntu)`.

## The common model

Both parsers target this shape; every renderer + the layout and timings code read
only from here (`src/model.ts`):

```ts
type PipelineModel = {
  source: "github" | "gitlab";
  name: string;
  jobs: Job[];
  issues: Issue[];              // cycles, unknown needs, orphaned artifacts, matrix cap
};

type Job = {
  id: string;                   // unique; matrix jobs expand to "test (node 18)" etc.
  name: string;
  needs: string[];              // resolved dependency ids
  stage?: string;               // gitlab stage or derived layer
  matrixGroup?: string;         // parent id for matrix expansions
  artifacts: {
    produces: string[];
    consumes: string[];
    implicitConsumes?: string[]; // GitLab default "download everything earlier" -> dashed
  };
  condition?: string;           // raw if:/rules: text, shown on the card
  duration?: number;            // ms, only when run data supplied
};
```

## Architecture

```text
src/
  index.ts            CLI (render, summary) + flavor forcing
  detect.ts           flavor detection + model loading
  model.ts            PipelineModel + issue detection (cycles, unknown needs, orphaned artifacts)
  parse/github.ts     GitHub Actions -> model (matrix, artifacts, reusable workflows)
  parse/gitlab.ts     GitLab CI -> model (extends, include, stage-order needs, dependencies)
  timings.ts          run JSON -> durations; critical path; bottlenecks
  layout.ts           DAG -> layers -> x/y coordinates (Sugiyama-lite)
  render/html.ts      model + layout (+timings) -> self-contained HTML/SVG
  render/terminal.ts  summary + issues
```

The **layout** (`layout.ts`) is implemented by hand rather than pulled from a
library — it's the algorithmic core:

1. **Longest-path layering** — `layer(v) = max(layer(u)+1)` over `v`'s
   dependencies; roots are layer 0. Cycle-tolerant (a back-edge contributes 0).
2. **Barycenter ordering** — within each layer, order nodes by the mean position
   of their predecessors; two passes, deterministic tie-break on declaration order.

## Parser rules (summary)

**GitHub Actions:** jobs with no `needs` are roots; `needs` accepts a string or
list. `strategy.matrix` is expanded (cartesian product, then `exclude` filter and
`include` merge/append) into jobs sharing a `matrixGroup`, capped at 20 with an
issue beyond. `actions/upload-artifact` / `download-artifact` steps map to
`produces` / `consumes` by artifact name. A job-level `uses:` (reusable workflow)
becomes one opaque job labeled with the workflow path.

**GitLab CI:** default execution order is stage order — a job implicitly needs all
jobs in the previous stage, unless it declares `needs` (which overrides staging;
`needs: []` means no dependencies). `extends` is resolved by deep-merge,
**parent-first, arrays replace / maps deep-merge**; local `include:` files are
merged first. Hidden `.template` jobs are not jobs (but are valid `extends`
targets). `dependencies:` governs artifact flow only: it lists what a job
consumes, and its absence means "consume all earlier-stage producers" — those
implicit edges are drawn dashed.

**Issue detection** (shared, in `model.ts`): dependency cycles (with the cycle
path), `needs` on unknown/hidden jobs, artifacts consumed but never produced, and
matrix-cap-exceeded.

## Examples

`npm run examples` regenerates the committed HTML in [`examples/`](examples/) from
the test fixtures and this project's own workflow. Open any file directly in a
browser — there are no external dependencies. Highlights:

- [`self-ci.html`](examples/self-ci.html) — this repo's own pipeline
- [`github-diamond-timings.html`](examples/github-diamond-timings.html) — critical path overlay
- [`github-matrix.html`](examples/github-matrix.html) — matrix expansion + grouping
- [`gitlab-dependencies.html`](examples/gitlab-dependencies.html) — explicit vs implicit artifact edges
- [`gitlab-extends.html`](examples/gitlab-extends.html) — `extends` chains

## Interaction

Drag to pan, scroll to zoom (both via SVG `viewBox` math), click a job to dim
everything except its ancestors + descendants, click the background to reset.
Renders comfortably at 100+ jobs.

## Non-goals (v1)

- No live API polling or watch mode — run data arrives as a JSON file you export.
- No editing of pipeline YAML.
- No Jenkins / CircleCI / Azure yet — but the common model makes them a
  parser-only addition.
- No server; output is static HTML.
```
