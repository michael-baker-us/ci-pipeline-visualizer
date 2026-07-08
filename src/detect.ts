/**
 * Flavor detection + model loading. Kept separate from the CLI so both the
 * `render` and `summary` commands share one detection path.
 */

import { basename } from "node:path";
import { parse as parseYaml } from "yaml";
import type { PipelineModel, Source } from "./model.js";
import { parseGithub } from "./parse/github.js";
import { parseGitlab } from "./parse/gitlab.js";

type YamlObj = Record<string, unknown>;

export class FlavorError extends Error {}

/**
 * Decide whether a file is a GitHub Actions workflow or a GitLab CI config.
 *
 *  - `.gitlab-ci*` filename => gitlab.
 *  - top-level `stages:` or `include:` => gitlab.
 *  - `on:` + `jobs:` => github. (`on:` unquoted parses as the boolean key `true`
 *    under YAML 1.1, so we look up both.)
 *  - otherwise ambiguous -> throw asking for an explicit flavor.
 */
export function detectFlavor(filePath: string, yamlText: string): Source {
  const file = basename(filePath).toLowerCase();
  if (file.startsWith(".gitlab-ci")) return "gitlab";

  const doc = (parseYaml(yamlText) ?? {}) as YamlObj;

  const hasStages = "stages" in doc;
  const hasInclude = "include" in doc;
  const hasJobs = "jobs" in doc;
  // `on:` unquoted parses as boolean true under YAML 1.1, which lands as the
  // string key "true" on a plain object; look up both spellings.
  const hasOn = "on" in doc || "true" in doc;

  if (hasJobs && hasOn) return "github";
  if (hasStages || hasInclude) return "gitlab";
  // A workflow with `jobs:` but a weird `on:` still looks like GitHub.
  if (hasJobs) return "github";

  throw new FlavorError(
    `could not determine CI flavor for "${basename(filePath)}"; pass --flavor github|gitlab`,
  );
}

export type LoadOptions = {
  flavor?: Source;
  baseDir?: string;
};

/** Parse a CI file into the common model, detecting flavor unless forced. */
export function loadModel(
  filePath: string,
  yamlText: string,
  opts: LoadOptions = {},
): PipelineModel {
  const flavor = opts.flavor ?? detectFlavor(filePath, yamlText);
  const name = basename(filePath);
  if (flavor === "github") return parseGithub(yamlText, { name });
  return parseGitlab(yamlText, { name, baseDir: opts.baseDir });
}
