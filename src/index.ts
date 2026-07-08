#!/usr/bin/env node
/**
 * ci-viz CLI.
 *
 *   ci-viz render <file> -o pipeline.html [--timings run.json] [--flavor ...]
 *   ci-viz summary <file> [--flavor ...]        # exit 1 if issues found
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Command } from "commander";
import { FlavorError, loadModel, type LoadOptions } from "./detect.js";
import { computeLayout } from "./layout.js";
import type { Source } from "./model.js";
import { renderHtml } from "./render/html.js";
import { renderSummary } from "./render/terminal.js";
import { applyTimings, deriveTimingOverlay } from "./timings.js";

const program = new Command();

program
  .name("ci-viz")
  .description("Visualize GitHub Actions / GitLab CI pipelines as an interactive DAG");

program
  .command("render")
  .argument("<file>", "workflow / pipeline YAML file")
  .requiredOption("-o, --out <file>", "output HTML file")
  .option("--timings <file>", "run-data JSON (gh run view --json jobs, or GitLab export)")
  .option("--flavor <flavor>", "force flavor: github | gitlab")
  .action((file: string, opts: { out: string; timings?: string; flavor?: string }) => {
    const yamlText = readFileSync(file, "utf8");
    const model = load(file, yamlText, opts.flavor);

    let timing;
    if (opts.timings) {
      const runJson = readFileSync(opts.timings, "utf8");
      applyTimings(model, runJson);
      timing = deriveTimingOverlay(model);
    }

    const layout = computeLayout(model);
    const html = renderHtml(model, { layout, timing });
    writeFileSync(opts.out, html, "utf8");

    const { text } = renderSummary(model, file, layout);
    process.stderr.write(text + "\n");
    process.stdout.write(`Wrote ${opts.out}\n`);
  });

program
  .command("summary")
  .argument("<file>", "workflow / pipeline YAML file")
  .option("--flavor <flavor>", "force flavor: github | gitlab")
  .action((file: string, opts: { flavor?: string }) => {
    const yamlText = readFileSync(file, "utf8");
    const model = load(file, yamlText, opts.flavor);
    const { text, hasIssues } = renderSummary(model, file);
    process.stdout.write(text + "\n");
    if (hasIssues) process.exitCode = 1;
  });

function load(file: string, yamlText: string, flavor?: string) {
  const opts: LoadOptions = { baseDir: dirname(file) };
  if (flavor) {
    if (flavor !== "github" && flavor !== "gitlab") {
      process.stderr.write(`Unknown flavor "${flavor}"; use github or gitlab\n`);
      process.exit(2);
    }
    opts.flavor = flavor as Source;
  }
  try {
    return loadModel(file, yamlText, opts);
  } catch (err) {
    if (err instanceof FlavorError) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(2);
    }
    throw err;
  }
}

program.parse();
