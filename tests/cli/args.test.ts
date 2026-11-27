import { describe, expect, it } from "vitest";
import { parseCliArgs, UsageError } from "../../src/cli/index.js";

describe("parseCliArgs", () => {
  it("parses the default audit with positional paths and all reporting options", () => {
    expect(parseCliArgs([
      "src", "--coverage", "coverage/lcov.info", "--config", "check.json",
      "--coverage=api/coverage.json", "packages/api", "--root", "workspace",
      "--changed", "upstream/trunk", "--format", "agent", "--top", "12",
      "--causes", "3", "--min-score", "9.5", "--max-score", "30.25",
      "--max-complexity", "15", "--baseline", "saved.json", "--strict-baseline", "--quiet",
    ])).toEqual({
      command: "analyze",
      paths: ["src", "packages/api"],
      root: "workspace",
      configFile: "check.json",
      coverage: ["coverage/lcov.info", "api/coverage.json"],
      noCoverage: false,
      thresholds: { maxScore: 30.25, maxComplexity: 15 },
      changed: "upstream/trunk",
      format: "agent",
      baseline: "saved.json",
      strictBaseline: true,
      options: { top: 12, causes: 3, minScore: 9.5, quiet: true, changed: true },
    });
  });

  it("defaults the ref without consuming another flag or the path separator", () => {
    for (const argv of [["--changed"], ["--changed", "--quiet"], ["--changed", "--", "--module.ts"]]) {
      expect(parseCliArgs(argv)).toMatchObject({
        command: "analyze",
        changed: "origin/main",
        options: { changed: true, top: undefined },
      });
    }
    expect(parseCliArgs(["--changed", "--", "--module.ts"])).toMatchObject({ paths: ["--module.ts"] });
    expect(parseCliArgs(["--changed=HEAD~2", "src"])).toMatchObject({ changed: "HEAD~2", paths: ["src"] });
  });

  it("parses baseline options and leaves config-based defaults for the runner", () => {
    expect(parseCliArgs(["baseline", "src", "--out", "new.json", "--coverage", "first", "--coverage", "second",
      "--root", "/project", "--config", "custom.json", "--max-score", "20", "--max-complexity", "12", "--quiet"])).toEqual({
      command: "baseline",
      paths: ["src"],
      out: "new.json",
      coverage: ["first", "second"],
      noCoverage: false,
      root: "/project",
      configFile: "custom.json",
      thresholds: { maxScore: 20, maxComplexity: 12 },
      quiet: true,
    });
    expect(parseCliArgs(["baseline", "--no-coverage"])).toMatchObject({
      command: "baseline", out: undefined, noCoverage: true, thresholds: {},
    });
  });

  it("parses calibration sampling inputs, including repeated excludes and buckets", () => {
    expect(parseCliArgs([
      "calibrate", "sample", "src", "--min-lines", "5", "--max-lines", "60",
      "--count", "9", "--seed", "-8", "--out-dir", "round2", "--compare", "previous.json",
      "--exclude-sample", "r1/sample.json", "--exclude-sample=r2/sample.json",
      "--bucket", "high-state", "--bucket", "large", "--config", "custom.json", "--root", "/project",
    ])).toEqual({
      command: "calibrate sample",
      paths: ["src"],
      minLines: 5,
      maxLines: 60,
      count: 9,
      seed: -8,
      outDir: "round2",
      compare: "previous.json",
      excludeSamples: ["r1/sample.json", "r2/sample.json"],
      buckets: ["high-state", "large"],
      configFile: "custom.json",
      root: "/project",
    });
  });

  it("groups several raters within each calibration round", () => {
    expect(parseCliArgs([
      "calibrate", "analyze", "--sample", "round1.json", "--ratings", "a.json", "--ratings", "b.json",
      "--sample", "round2.json", "--ratings", "c.json", "--compare", "old.json", "--compare", "older.json",
      "--top", "2", "--format", "json",
    ])).toEqual({
      command: "calibrate analyze",
      rounds: [{ sample: "round1.json", ratings: ["a.json", "b.json"] }, { sample: "round2.json", ratings: ["c.json"] }],
      compare: ["old.json", "older.json"],
      top: 2,
      format: "json",
    });
  });

  it("pairs samples and ratings by order when there is one ratings file per sample", () => {
    expect(parseCliArgs([
      "calibrate", "analyze", "--sample", "round1.json", "--sample", "round2.json", "--ratings", "a.json", "--ratings", "b.json",
    ])).toMatchObject({
      rounds: [{ sample: "round1.json", ratings: ["a.json"] }, { sample: "round2.json", ratings: ["b.json"] }],
      format: "text",
    });
  });

  it("supports subcommand help, the version alias and option-like paths", () => {
    expect(parseCliArgs(["-v"])).toEqual({ command: "version" });
    expect(parseCliArgs(["-h"])).toEqual({ command: "help", topic: "analyze" });
    expect(parseCliArgs(["calibrate", "analyze", "--help"])).toEqual({ command: "help", topic: "calibrate analyze" });
    expect(parseCliArgs(["calibrate", "--help"])).toEqual({ command: "help", topic: "calibrate" });
    expect(parseCliArgs(["--", "baseline", "-v"])).toMatchObject({ command: "analyze", paths: ["baseline", "-v"] });
  });

  it.each([
    { argv: ["--unknown"], message: "Unknown option --unknown" },
    { argv: ["--coverage", "--quiet"], message: "--coverage requires a value" },
    { argv: ["--changed="], message: "--changed requires a value" },
    { argv: ["--quiet=false"], message: "--quiet does not take a value" },
    { argv: ["--format", "yaml"], message: "--format must be one of text, agent, json, sarif" },
    { argv: ["--top", "1.5"], message: "--top must be a non-negative integer" },
    { argv: ["--causes", "-1"], message: "--causes must be a non-negative integer" },
    { argv: ["--max-score", "Infinity"], message: "--max-score must be a finite non-negative number" },
    { argv: ["baseline", "--changed"], message: "Unknown option --changed" },
    { argv: ["calibrate"], message: "calibrate requires a sample or analyze subcommand" },
    { argv: ["calibrate", "compare"], message: "Unknown calibrate command compare" },
    { argv: ["calibrate", "sample", "--count", "0"], message: "--count must be a positive integer" },
    { argv: ["calibrate", "sample", "--min-lines", "12", "--max-lines", "6"], message: "--min-lines must be at most --max-lines" },
    { argv: ["calibrate", "analyze", "src"], message: "Unexpected argument src" },
    { argv: ["calibrate", "analyze", "--sample", "round.json"], message: "calibrate analyze requires --sample and --ratings" },
    { argv: ["calibrate", "analyze", "--sample", "round.json", "--ratings", "ratings.json", "--format", "agent"], message: "--format must be one of text, json" },
  ])("reports usage errors for $argv", ({ argv, message }) => {
    expect(() => parseCliArgs(argv)).toThrow(UsageError);
    expect(() => parseCliArgs(argv)).toThrow(message);
  });
});
