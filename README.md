<!-- markdownlint-disable MD033 MD041 -->
<div align="center">

# CI Pipeline Visualizer

**Turn GitHub Actions and GitLab CI YAML into one interactive dependency graph.**

Parse either CI dialect into a single common model and render it as a
self-contained, dependency-free HTML page — job dependencies, stages and
parallelism, artifact flow, and (with run data) timings, the critical path, and
bottlenecks.

[![TypeScript](https://img.shields.io/badge/TypeScript-5.6-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node-%E2%89%A520-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Tested with Vitest](https://img.shields.io/badge/tested%20with-vitest-6E9F18?logo=vitest&logoColor=white)](https://vitest.dev/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

</div>

![This project's own CI pipeline, visualized](docs/img/self-ci.png)

<div align="center"><sub>The tool run on its own <code>.github/workflows/ci.yml</code>: matrix jobs grouped in a labeled container, solid dependency edges, dashed artifact edges labeled by name.</sub></div>

---

## Contents

- [Why](#why)
- [Features](#features)
- [Quick start](#quick-start)
- [CLI](#cli)
- [Timings overlay](#timings-overlay)
- [The common model](#the-common-model)
- [Architecture](#architecture)
- [Parser rules](#parser-rules)
- [Examples](#examples)
- [Development](#development)
- [Non-goals](#non-goals-v1)
- [License](#license)

## Why

GitHub Actions and GitLab CI describe the same idea — a DAG of jobs with
dependencies and artifact hand-offs — in two very different YAML dialects. This
tool reduces both to a single [common model](#the-common-model), so one set of
layout and rendering code serves either. Adding a third CI system later (Jenkins,
CircleCI, Azure) is "just" another parser targeting the same model.

## Features

- **Two dialects, one model** — GitHub Actions and GitLab CI, auto-detected.
- **Static analysis first** — layers, maximum parallelism, and problems (cycles,
  `needs` on unknown jobs, orphaned artifacts, matrix-cap overflow) without ever
  running the pipeline.
- **Interactive graph** — pan, zoom, and click a job to trace its full lineage.
  One HTML file, zero external requests, opens straight from disk.
- **Timings overlay** — feed in exported run data to color jobs by duration,
  highlight the **critical path** (longest path *by time*, not hop count), and
  rank bottlenecks.
- **Faithful parsing** — matrix expansion with `include`/`exclude`, reusable
  workflows, GitLab `extends` deep-merge, local `include:`, stage-order implicit
  `needs`, and `dependencies` artifact flow.

## Quick start

```bash
npm install
npm run build          # compiles to dist/ and exposes the `ci-viz` bin

# Render a pipeline to a self-contained HTML file (flavor auto-detected)
node dist/index.js render .github/workflows/ci.yml -o pipeline.html
open pipeline.html
```

> **Requirements:** Node 20+. During development, skip the build and run the CLI
> straight from source with `npm run dev -- render …` (`tsx src/index.ts`).

## CLI

```text
ci-viz render <file> -o <out.html> [--timings <run.json>] [--flavor github|gitlab]
ci-viz summary <file> [--flavor github|gitlab]        # exit code 1 if issues found
```

```bash
# GitLab, explicit output
ci-viz render .gitlab-ci.yml -o pipeline.html

# Overlay run timings from the GitHub CLI
ci-viz render .github/workflows/ci.yml -o pipeline.html \
  --timings <(gh run view <run-id> --json jobs)

# Terminal summary
ci-viz summary .github/workflows/ci.yml
```

**Flavor detection:** a `.gitlab-ci*` filename, or a top-level `stages:` /
`include:`, means GitLab; `on:` + `jobs:` means GitHub; anything ambiguous errors
and asks for `--flavor`.

Example summary output:

```text
.github/workflows/ci.yml — 7 jobs, 4 layers, max parallelism 4
Layers: [install] -> [typecheck, test (node 18), test (node 20), test (node 22)] -> [build] -> [examples]
Issues: 0
```

With `--timings`, a critical-path line is appended:

```text
Critical path 12s: A (1s) -> C (10s) -> D (1s)
```

## Timings overlay

Supply run data as a JSON file — no live API calls. Cards are colored on a
sequential scale by duration, the critical path is highlighted, and bottlenecks
are the critical-path jobs listed longest-first.

![Timing overlay with critical path highlighted](docs/img/diamond-timings.png)

<div align="center"><sub>A diamond where the branch with fewer nodes (<code>A → C → D</code>) is slower. The critical path follows duration, not hop count.</sub></div>

Two run-data shapes are accepted:

| Source | Command / export                                       | Duration field                    |
| ------ | ------------------------------------------------------ | --------------------------------- |
| GitHub | `gh run view <id> --json jobs`                         | `startedAt` / `completedAt` (ISO) |
| GitLab | pipeline jobs API export (array or `{ jobs: [...] }`)  | `duration` (seconds)              |

Matrix job names are matched leniently: a run's `test (18, ubuntu)` maps to the
model's `test (node 18, os ubuntu)`.

## The common model

Both parsers target this shape; every renderer plus the layout and timings code
read only from here (`src/model.ts`):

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
    implicitConsumes?: string[]; // GitLab "download everything earlier" -> dashed edges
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
  model.ts            PipelineModel + issue detection
  parse/github.ts     GitHub Actions -> model (matrix, artifacts, reusable workflows)
  parse/gitlab.ts     GitLab CI -> model (extends, include, stage-order needs, dependencies)
  timings.ts          run JSON -> durations; critical path; bottlenecks
  layout.ts           DAG -> layers -> x/y coordinates (Sugiyama-lite)
  render/html.ts      model + layout (+ timings) -> self-contained HTML/SVG
  render/terminal.ts  summary + issues
```

The **layout** is implemented by hand rather than pulled from a library — it is
the algorithmic core:

1. **Longest-path layering** — `layer(v) = max(layer(u) + 1)` over `v`'s
   dependencies; roots are layer 0. Cycle-tolerant (a back-edge contributes 0).
2. **Barycenter ordering** — within each layer, order nodes by the mean position
   of their predecessors; two passes, with a deterministic tie-break on
   declaration order.

## Parser rules

**GitHub Actions.** Jobs with no `needs` are roots; `needs` accepts a string or a
list. `strategy.matrix` expands to the cartesian product, then applies the
`exclude` filter and `include` merge/append, into jobs sharing a `matrixGroup`
(capped at 20, with an issue beyond). `actions/upload-artifact` /
`download-artifact` steps map to `produces` / `consumes` by artifact name. A
job-level `uses:` (reusable workflow) becomes one opaque job labeled with the
workflow path.

**GitLab CI.** Default execution order is stage order — a job implicitly needs all
jobs in the previous stage, unless it declares `needs` (which overrides staging;
`needs: []` means no dependencies). `extends` is resolved by deep-merge,
**parent-first, arrays replace / maps deep-merge**; local `include:` files are
merged first. Hidden `.template` jobs are not jobs, but are valid `extends`
targets. `dependencies:` governs artifact flow only: it lists what a job consumes,
and its absence means "consume all earlier-stage producers" — those implicit edges
are drawn dashed.

**Issue detection** (shared, in `model.ts`): dependency cycles (with the cycle
path), `needs` on unknown/hidden jobs, artifacts consumed but never produced, and
matrix-cap overflow.

## Examples

`npm run examples` regenerates the committed HTML in [`examples/`](examples/) from
the test fixtures and this project's own workflow. Open any file directly in a
browser — there are no external dependencies. Highlights:

- [`self-ci.html`](examples/self-ci.html) — this repo's own pipeline
- [`github-diamond-timings.html`](examples/github-diamond-timings.html) — critical-path overlay
- [`github-matrix.html`](examples/github-matrix.html) — matrix expansion and grouping
- [`gitlab-dependencies.html`](examples/gitlab-dependencies.html) — explicit vs. implicit artifact edges
- [`gitlab-extends.html`](examples/gitlab-extends.html) — `extends` chains

**Interaction:** drag to pan, scroll to zoom (both via SVG `viewBox` math), click a
job to dim everything except its ancestors + descendants, click the background to
reset. Renders comfortably at 100+ jobs.

## Development

```bash
npm test            # run the vitest suite
npm run test:watch  # watch mode
npm run typecheck   # tsc --noEmit
npm run build       # emit dist/
npm run examples    # regenerate examples/ from fixtures
```

Tests use snapshot discipline on the model and on layout coordinates, with
fixtures under `test/fixtures/` covering each feature (chains, fan-out/in, matrix
with include/exclude, artifacts, reusable workflows, cycles, unknown needs, GitLab
staging/`extends`/`include`/`dependencies`, and a timing diamond).

## Non-goals (v1)

- No live API polling or watch mode — run data arrives as a JSON file you export.
- No editing of pipeline YAML.
- No Jenkins / CircleCI / Azure yet — but the common model makes them a
  parser-only addition.
- No server; output is static HTML.

## License

MIT.
