<img src="assets/icon.svg" width="64" height="64" alt="">

# crapload

crapload scores TypeScript functions by how much code a reader has to follow. It measures operations, compound conditions, nesting, merged paths, and how far variables stay live. Calls to functions declared earlier in the file add a separate file-order cost. Reports show where the points come from and what you can change.

Without coverage, the score is calibrated complexity plus file-order cost. With Istanbul or LCOV coverage, the score also includes the CRAP coverage penalty. The penalty grows with the square of calibrated complexity and the cube of the uncovered fraction. Nested functions contribute to their enclosing unit.

## Install and run

Run with Node 22 or later, or Bun 1.2 or later.

```sh
npx crapload
bunx crapload
```

To pin the version in a project, add a development dependency.

```sh
npm install --save-dev crapload
npm exec crapload -- src --no-coverage --top 10
```

With Bun, use `bun add --dev crapload` and run it with `bunx crapload`.
Prefix the commands below with `npx` or `bunx` when the executable is outside your PATH.

## Commands

| Command | Purpose |
| --- | --- |
| `crapload [paths...]` | Analyze the project or the given files and directories. |
| `crapload baseline [paths...]` | Save the scores of units above the active limit. |
| `crapload calibrate sample [paths...]` | Generate a blind-rating quiz and its answer key. |
| `crapload calibrate analyze --sample <file> --ratings <file>` | Compare human ratings with the scores in a sample. |

Run `crapload --help` for the audit flags or add `--help` to a subcommand. Run `crapload --version` for the installed version.

| Flag | Behavior |
| --- | --- |
| `--coverage <file>` | Read Istanbul JSON or LCOV. Repeat the flag to merge reports. If omitted, crapload tries `coverage/coverage-final.json` then `coverage/lcov.info`. |
| `--no-coverage` | Force static scoring, including when a default coverage file exists. |
| `--changed [ref]` | Check units that overlap Git changes, including local changes and untracked files. The default ref is `origin/main`. |
| `--max-score <n>` | Set the coverage-mode limit. The default is 30. |
| `--max-complexity <n>` | Set the static-mode limit. The default is 15. |
| `--baseline <file>` | Compare scores against a saved baseline. |
| `--strict-baseline` | Fail on stale baseline entries and scores that can be tightened. |
| `--format <format>` | Choose `text`, `agent`, `json`, or `sarif`. |
| `--top <n>` | Limit the number of units in text or agent output. The default is 20 for a passing full audit and all eligible units for a failed or changed audit. |
| `--causes <n>` | Limit the number of causes per unit in text or agent output. The default is 5. |
| `--min-score <n>` | Set a display floor. Gate violations remain eligible in failed text and agent reports. |
| `--config <file>` | Use a specific configuration file. |
| `--root <dir>` | Set the project root. The default is the working directory. |
| `--quiet` | Hide passing text summaries and status-only agent reports. Text still shows baseline reminders. On the baseline command, hide the write confirmation. |

The baseline command accepts coverage, threshold, and project options. Use `--out <file>` to override the configured baseline path.

| Exit code | Meaning |
| --- | --- |
| `0` | The command completed and the audit, if any, passed. |
| `1` | The audit found a gate violation. |
| `2` | The command could not run, for example because a flag is invalid, an input file is missing, or Git could not resolve a ref. |

## Output formats

| Format | Output |
| --- | --- |
| `text` | Score distribution, file and line locations, point breakdowns, and the highest-cost causes. |
| `agent` | Gate violations and units selected by `--min-score`, with file and line locations and fixes. The verdict occupies the final line. A passing audit with no details prints one status line. |
| `json` | Complete report with `schemaVersion: 1`, per-unit scores and causes, coverage, skipped items, and gate violations. |
| `sarif` | SARIF 2.1.0 results with source locations for code scanning. |

## Check pull requests

Install crapload as a development dependency and configure a project script called `coverage` to write `coverage/coverage-final.json`. Use the following steps in a GitHub Actions job for pull requests. Fetch history so Git can resolve the base ref and find the merge base.

```yaml
steps:
  - uses: actions/checkout@v6
    with:
      fetch-depth: 0
  - uses: actions/setup-node@v6
    with:
      node-version: 24
  - run: npm ci
  - run: npm run coverage
  - run: npm exec crapload -- --coverage coverage/coverage-final.json --changed "origin/$BASE_REF" --max-score 30
    env:
      BASE_REF: ${{ github.base_ref }}
```

For an existing project with units above your limit, save their scores and commit the baseline file.

```sh
crapload baseline --coverage coverage/coverage-final.json --max-score 30
crapload --coverage coverage/coverage-final.json --baseline crapload-baseline.json
```

For a static baseline, use `--no-coverage` on both commands and set the limit with `--max-complexity`. In either mode, the audit uses the saved limit for new units unless you pass the active threshold flag. A saved unit fails when its score rises by more than the configured tolerance, which defaults to 0.5 points. A unit that improves by more than the tolerance can be tightened by running the baseline command again. A full audit with `--strict-baseline` also fails on removed entries.

Use `--changed` with `--baseline` to check touched units against the saved scores. Run a full audit to detect stale entries across the project. Baseline IDs use the relative path and unit name, so inserting lines above a function keeps its entry.

## Calibrate with blind ratings

```sh
crapload calibrate sample src --count 24 --seed 17 --out-dir round-1
crapload calibrate analyze --sample round-1/sample.json --ratings ratings.json
```

Give the rater `round-1/blind-ranking.html` and keep `sample.json` as the answer key. The quiz runs offline and exports a ratings JSON file. The analysis reports Spearman rank correlations, component diagnostics, and the largest disagreements. Repeat `--ratings` for multiple raters or pair another `--sample` with its ratings to analyze multiple rounds.

Use `--compare <old-report.json>` when sampling to include units whose score ranks changed. Use `--exclude-sample <sample.json>` to keep later rounds free of units already rated. `crapload calibrate sample --help` lists the size, line range, and bucket options.

The npm package includes the [calibrate-crapload skill](skills/calibrate-crapload/SKILL.md). For an agent that loads skills from `.agents/skills`, copy the bundled directory there.

```sh
mkdir -p .agents/skills
cp -R node_modules/crapload/skills/calibrate-crapload .agents/skills/
```

## Configuration

crapload looks for `crapload.config.ts`, `crapload.config.js`, `crapload.config.mjs`, and `crapload.config.json` in that order, then checks the `crapload` field in `package.json`. An explicit `--config` path takes precedence.

```ts
export default {
  include: ["src/**/*.{ts,tsx,mts,cts}"],
  presets: "auto",
  thresholds: { maxScore: 30, maxComplexity: 15 },
  baseline: { file: "crapload-baseline.json", tolerance: 0.5 },
  weights: { ordering: 1 },
};
```

To choose presets explicitly, set `presets: ["effect", "drizzle"]`. Use an empty array to disable them. With `"auto"`, crapload checks the dependencies in the root package manifest.

| Preset | Effect |
| --- | --- |
| `effect` | Treats `Effect.gen`, `Effect.fn`, and `Effect.fnUntraced` as transparent wrappers and scores `pipe` links as flat operations. |
| `drizzle` | Excludes declarations built with `pgTable` or calls to `.table` from scoring. |

Extend the presets with `transparentWrappers`, `flatChainMethods`, and `ignoredDeclarations`. Use `include` and `exclude` to change file discovery, `weights` to tune scoring, and `calibrationFactor` to scale raw complexity. The default calibration factor is 0.0725.

## Empirical validation

Three rounds of blind ratings covered 78 production TypeScript functions in the Deskohub monorepo. The table shows Spearman rank correlations against those ratings for the 75 functions outside table declarations.

| Metric | Round 1 (29) | Round 2 (22) | Round 3 (24) | Combined (75) |
| --- | ---: | ---: | ---: | ---: |
| crapload v3 | 0.490 | 0.762 | 0.616 | 0.687 |
| v2 | 0.468 | 0.719 | 0.579 | 0.675 |
| v1 | 0.421 | 0.537 | 0.581 | 0.647 |
| Cyclomatic complexity | 0.150 | 0.280 | 0.721 | 0.563 |
| Line count | 0.304 | 0.574 | 0.418 | 0.541 |

## Known limits

- The TypeScript parser treats embedded languages such as SQL in template strings as text.
- Path counts follow syntactic branches, including branches that may be impossible at runtime. Variable lifetimes use the distance between statements.
- crapload reports units with unsupported local `enum` or `namespace` declarations as skipped. It omits parameter defaults and class static blocks from scoring.
- Concurrency invariants and error-mapping contracts can span several small functions. Their difficulty may be invisible to a syntax-based score.
