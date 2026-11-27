import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyBaselineToReport,
  compareBaseline,
  createBaseline,
  readBaseline,
  writeBaseline,
} from "../../src/baseline/index.js";
import type { AnalyzeReport, BaselineFile, UnitResult, Violation } from "../../src/types.js";

function unit(id: string, score: number): UnitResult {
  return {
    id,
    name: id,
    path: "src/example.ts",
    line: 5,
    endLine: 10,
    lines: 6,
    functions: 1,
    coverage: 10,
    cyclomatic: 1,
    rawComplexity: 1,
    calibratedComplexity: 1,
    ordering: 0,
    score,
    sources: { operations: 0, conditions: 0, nesting: 0, paths: 0, ordering: 0, variables: 0, baseline: 1 },
    causes: [],
    upward: [],
    statements: [],
    variables: [],
  };
}

function report(results: UnitResult[], violations: Violation[] = []): AnalyzeReport {
  return {
    schemaVersion: 1,
    mode: "crap",
    root: "/example",
    coverageFiles: [],
    calibrationFactor: 0.0725,
    summary: {
      analyzed: results.length,
      skipped: 0,
      passed: violations.length === 0,
      violations: violations.length,
      thresholds: { maxScore: 30, maxComplexity: 15 },
      distribution: { max: 0, atLeast10: 0, atLeast30: 0, atLeast100: 0 },
    },
    violations,
    results,
    skipped: [],
  };
}

describe("baseline files", () => {
  let directory: string;
  let file: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "crapload-baseline-test-"));
    file = join(directory, "baseline.json");
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("round trips only scores above the threshold at their original precision", async () => {
    const baseline = createBaseline(report([
      unit("src/z.ts::save", 43.12345678901234),
      unit("src/a.ts::read", 31),
      unit("src/a.ts::read#2", 30),
      unit("src/a.ts::list", 29),
    ]), 30);
    expect(Object.keys(baseline.entries)).toEqual(["src/a.ts::read", "src/z.ts::save"]);

    await writeBaseline(file, {
      ...baseline,
      entries: {
        "src/z.ts::save": baseline.entries["src/z.ts::save"],
        "src/a.ts::read": baseline.entries["src/a.ts::read"],
      },
    });

    expect(await readFile(file, "utf8")).toBe(`{
  "schemaVersion": 1,
  "calibrationFactor": 0.0725,
  "maxScore": 30,
  "entries": {
    "src/a.ts::read": {
      "score": 31
    },
    "src/z.ts::save": {
      "score": 43.12345678901234
    }
  }
}
`);
    const loaded = await readBaseline(file);
    expect(loaded).toEqual(baseline);
    expect(compareBaseline([unit("src/z.ts::save", 43.12345678901234)], loaded, {
      tolerance: 0,
      strict: true,
      checkedOnly: true,
    }).violations).toEqual([]);
  });

  it.each([
    ["{", /valid JSON/],
    ["null", /expected an object/],
    ['{"schemaVersion":2}', /schemaVersion/],
    ['{"schemaVersion":1,"calibrationFactor":0}', /calibrationFactor/],
    ['{"schemaVersion":1,"calibrationFactor":0.0725,"maxScore":1e400}', /maxScore/],
    ['{"schemaVersion":1,"calibrationFactor":0.0725,"maxScore":30,"entries":[]}', /entries must be an object/],
    [
      '{"schemaVersion":1,"calibrationFactor":0.0725,"maxScore":30,"entries":{"src/a.ts::read":{"score":"33"}}}',
      /entries\["src\/a\.ts::read"\]\.score/,
    ],
  ])("rejects malformed baseline %s with the invalid field", async (contents, reason) => {
    await writeFile(file, contents, "utf8");
    await expect(readBaseline(file)).rejects.toThrow(reason);
  });

  it.each(["read", "::read", "src/a.ts::", "/src/a.ts::read"])(
    "identifies malformed unit ID %j",
    async (id) => {
      await writeFile(file, JSON.stringify({
        schemaVersion: 1,
        calibrationFactor: 0.0725,
        maxScore: 30,
        entries: { [id]: { score: 40 } },
      }), "utf8");

      await expect(readBaseline(file)).rejects.toThrow(`invalid unit ID ${JSON.stringify(id)}`);
    },
  );

  it.skipIf(process.platform === "win32").each(["::math.ts", "C:/src/math.ts"])(
    "round trips the POSIX relative path %s",
    async (path) => {
      const score = 40;
      const name = "read";
      const id = `${path}::${name}`;
      const baseline = createBaseline(report([{ ...unit(id, score), path, name }]), 30);

      await writeBaseline(file, baseline);

      expect((await readBaseline(file)).entries).toEqual({ [id]: { score } });
    },
  );

  it.skipIf(process.platform === "win32")("preserves permissions when replacing an existing file", async () => {
    const baseline = createBaseline(report([unit("src/a.ts::read", 31)]), 30);
    const previousUmask = process.umask(0o022);
    try {
      await writeFile(file, "{}", { mode: 0o600 });
      await writeBaseline(file, baseline);

      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(await readBaseline(file)).toEqual(baseline);
    } finally {
      process.umask(previousUmask);
    }
  });

  it("leaves one complete file when writers overlap", async () => {
    const first = createBaseline(report([unit("src/a.ts::read", 31)]), 30);
    const second = createBaseline(report([unit("src/b.ts::write", 51)]), 30);

    await Promise.all([writeBaseline(file, first), writeBaseline(file, second)]);

    expect([first, second]).toContainEqual(await readBaseline(file));
    expect(await readdir(directory)).toEqual(["baseline.json"]);
  });
});

describe("compareBaseline", () => {
  const baseline: BaselineFile = {
    schemaVersion: 1,
    calibrationFactor: 0.0725,
    maxScore: 30,
    entries: {
      "src/example.ts::regression": { score: 40 },
      "src/example.ts::atUpperLimit": { score: 40 },
      "src/example.ts::improvement": { score: 40 },
      "src/example.ts::atLowerLimit": { score: 40 },
      "src/example.ts::deleted": { score: 55 },
    },
  };
  const results = [
    unit("src/example.ts::regression", 40.51),
    unit("src/example.ts::atUpperLimit", 40.5),
    unit("src/example.ts::improvement", 39.49),
    unit("src/example.ts::atLowerLimit", 39.5),
    unit("src/example.ts::newHigh", 30.01),
    unit("src/example.ts::newPassing", 30),
  ];

  it("checks existing and new units with their respective limits", () => {
    expect(compareBaseline(results, baseline)).toEqual({
      violations: [
        { id: "src/example.ts::regression", reason: "baseline-regression", score: 40.51, limit: 40.5 },
        { id: "src/example.ts::newHigh", reason: "new-unit-exceeds-max-score", score: 30.01, limit: 30 },
      ],
      tightenable: [{ id: "src/example.ts::improvement", score: 39.49, baselineScore: 40 }],
      stale: ["src/example.ts::deleted"],
    });
  });

  it("adds violations for improvements and stale entries in strict mode", () => {
    const strict = compareBaseline(results, baseline, { strict: true, tolerance: 0 });
    expect(strict.violations).toEqual([
      { id: "src/example.ts::regression", reason: "baseline-regression", score: 40.51, limit: 40 },
      { id: "src/example.ts::atUpperLimit", reason: "baseline-regression", score: 40.5, limit: 40 },
      { id: "src/example.ts::improvement", reason: "baseline-tightenable", score: 39.49, limit: 40 },
      { id: "src/example.ts::atLowerLimit", reason: "baseline-tightenable", score: 39.5, limit: 40 },
      { id: "src/example.ts::newHigh", reason: "new-unit-exceeds-max-score", score: 30.01, limit: 30 },
      { id: "src/example.ts::deleted", reason: "stale-baseline-entry", limit: 55 },
    ]);
  });

  it("only checks results within the requested subset", () => {
    const check = compareBaseline([results[2]], baseline, { checkedOnly: true, strict: true });
    expect(check).toEqual({
      violations: [{ id: "src/example.ts::improvement", reason: "baseline-tightenable", score: 39.49, limit: 39.5 }],
      tightenable: [{ id: "src/example.ts::improvement", score: 39.49, baselineScore: 40 }],
      stale: [],
    });
  });
});

describe("applyBaselineToReport", () => {
  const existing = unit("src/example.ts::existing", 40);
  const newcomer = unit("src/example.ts::newcomer", 32);
  const input = report([existing, newcomer], [
    { id: existing.id, reason: "exceeds-max-score", score: 40, limit: 30 },
    { id: newcomer.id, reason: "exceeds-max-score", score: 32, limit: 30 },
  ]);

  it("grandfathers existing scores and uses the file threshold unless overridden", () => {
    const baseline = createBaseline(report([existing]), 35);
    const applied = applyBaselineToReport(input, baseline);

    expect(applied.summary).toEqual({ ...input.summary, passed: true, violations: 0 });
    expect(applied.violations).toEqual([]);
    expect(applied.baseline).toEqual({ violations: [], tightenable: [], stale: [] });
    expect(input.violations).toHaveLength(2);

    const override = applyBaselineToReport(applied, baseline, { maxScore: 30 });
    expect(override.violations).toEqual([
      { id: newcomer.id, reason: "new-unit-exceeds-max-score", score: 32, limit: 30 },
    ]);
    expect(override.baseline?.violations).toEqual(override.violations);
    expect(override.summary).toMatchObject({ passed: false, violations: 1 });
  });

  it("preserves the complexity gate and replaces previous baseline findings", () => {
    const complexity: Violation = { id: existing.id, reason: "exceeds-max-complexity", score: 20, limit: 15 };
    const original = report(input.results, [...input.violations, complexity]);
    const oldBaseline = createBaseline(report([unit(existing.id, 39)]), 30);
    const oldReport = applyBaselineToReport(original, oldBaseline);
    expect(oldReport.violations.map(({ reason }) => reason)).toEqual([
      "exceeds-max-complexity",
      "baseline-regression",
      "new-unit-exceeds-max-score",
    ]);

    const updated = applyBaselineToReport(oldReport, createBaseline(original, 30));
    expect(updated.violations).toEqual([complexity]);
    expect(updated.baseline).toEqual({ violations: [], tightenable: [], stale: [] });
    expect(updated.summary).toMatchObject({ passed: false, violations: 1 });
  });
});
