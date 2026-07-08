/**
 * Regenerate the committed example HTML in examples/. Run via `npm run examples`.
 * Also renders this project's own CI workflow (the definition of done).
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadModel } from "../src/detect.js";
import { renderHtml } from "../src/render/html.js";
import { renderSummary } from "../src/render/terminal.js";
import { applyTimings, deriveTimingOverlay } from "../src/timings.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "examples");
mkdirSync(outDir, { recursive: true });

type Target = {
  out: string;
  file: string;
  timings?: string;
};

const targets: Target[] = [];

// Every GitHub + GitLab fixture, except partial files meant only to be included.
const skip = new Set(["include-templates.yml"]);
for (const flavor of ["github", "gitlab"] as const) {
  const dir = join(root, "test", "fixtures", flavor);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".yml") && !skip.has(n))) {
    targets.push({ out: `${flavor}-${f.replace(/\.ya?ml$/, "")}.html`, file: join(dir, f) });
  }
}

// Timing overlay example.
targets.push({
  out: "github-diamond-timings.html",
  file: join(root, "test", "fixtures", "github", "diamond.yml"),
  timings: join(root, "test", "fixtures", "runs", "diamond.json"),
});

// Definition of done: this project's own workflow.
targets.push({
  out: "self-ci.html",
  file: join(root, ".github", "workflows", "ci.yml"),
});

for (const t of targets) {
  const yamlText = readFileSync(t.file, "utf8");
  const model = loadModel(t.file, yamlText, { baseDir: dirname(t.file) });
  let timing;
  if (t.timings) {
    applyTimings(model, readFileSync(t.timings, "utf8"));
    timing = deriveTimingOverlay(model);
  }
  const html = renderHtml(model, { timing });
  writeFileSync(join(outDir, t.out), html, "utf8");
  const { text } = renderSummary(model, t.out);
  process.stdout.write(`✓ ${t.out}  (${text.split("\n")[0]})\n`);
}

process.stdout.write(`\nWrote ${targets.length} examples to examples/\n`);
