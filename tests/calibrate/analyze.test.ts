import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  analyzeCalibrationData,
  averageRanks,
  calibrationRoundId,
  formatCalibrationAnalysis,
  runCalibrateAnalyze,
  spearmanCorrelation,
} from "../../src/calibrate/analyze.js";
import type {
  CalibrateRatingsFile,
  CalibrateSampleFile,
  CalibrateSampleItem,
} from "../../src/types.js";

function makeUnit(name: string, score: number, lines: number, cyclomatic: number, operations: number, bucket: string): CalibrateSampleItem {
  return {
    id: `src/example.ts:${name}`,
    name,
    path: "src/example.ts",
    line: 10,
    endLine: 9 + lines,
    lines,
    score,
    rawComplexity: score,
    cyclomatic,
    bucket,
    sources: { operations, nesting: 0, paths: 0, conditions: 0, variables: 0, baseline: score - operations, ordering: 0 },
    statements: [],
    variables: [],
  };
}

const a = makeUnit("a", 10, 30, 2, 2, "lower");
const b = makeUnit("b", 20, 20, 1, 7, "upper");
const c = makeUnit("c", 30, 10, 3, 10, "lower");
const d = makeUnit("d", 40, 5, 4, 39, "upper");
const e = makeUnit("e", 5, 8, 1, 2, "lower");

function makeSample(items: CalibrateSampleItem[], seed = 7): CalibrateSampleFile {
  return { schemaVersion: 1, root: "/project", seed, calibrationFactor: 2, items };
}

function rate(rater: string, entries: [string, CalibrateRatingsFile["ratings"][number]["rating"]][]): CalibrateRatingsFile {
  return { schemaVersion: 1, rater, ratings: entries.map(([id, rating]) => ({ id, rating })) };
}

describe("Spearman correlation", () => {
  it("uses Pearson correlation on average ranks when there's a tie", () => {
    expect(averageRanks([40, 2, 20, 20, 1])).toEqual([5, 2, 3.5, 3.5, 1]);
    expect(spearmanCorrelation([1, 2, 2, 4], [4, 1, 2, 3])).toBeCloseTo(-1 / Math.sqrt(10), 12);
    expect(spearmanCorrelation([1, 1, 2], [3, 3, 4])).toBe(1);
    expect(spearmanCorrelation([1, 1, 2], [4, 4, 3])).toBe(-1);
  });

  it("reports undefined correlation for empty, single-pair, and constant series", () => {
    expect(spearmanCorrelation([], [])).toBeNull();
    expect(spearmanCorrelation([4], [2])).toBeNull();
    expect(spearmanCorrelation([4, 4], [1, 2])).toBeNull();
    expect(spearmanCorrelation([1, 2], [4, 4])).toBeNull();
    expect(() => spearmanCorrelation([1, 2], [2])).toThrow("requires paired values");
  });
});

describe("calibration analysis", () => {
  it("diagnoses per-unit mean ratings and pairs each comparator only on overlap", () => {
    const sample = makeSample([a, b, c, d]);
    const roundId = calibrationRoundId(sample);
    const result = analyzeCalibrationData([{
      sample: "one.json",
      sampleData: sample,
      ratings: [
        rate("Alex", [[`item-${roundId}-1`, 5], [b.id, 2], [c.id, 3], [d.id, 1]]),
        rate("Bea", [[a.id, 1], [b.id, 4], [c.id, 5]]),
        rate("Chris", [[c.id, 4]]),
      ],
    }], new Map([
      ["old.json", new Map([[a.id, 100], [c.id, 0]])],
      ["missing.json", new Map([["never sampled", 1]])],
    ]), 2);

    expect(result.correlations.score).toBeCloseTo(-1 / Math.sqrt(10));
    expect(result.correlations.lines).toBeCloseTo(1 / Math.sqrt(10));
    expect(result.correlations.cyclomatic).toBeCloseTo(-1 / Math.sqrt(10));
    expect(result.correlations.comparisons).toEqual({ "old.json": -1, "missing.json": null });
    expect(result.rounds).toEqual([{
      sample: "one.json",
      correlations: result.correlations,
      agreement: [
        { raters: ["Alex", "Bea"], correlation: -0.5 },
        { raters: ["Alex", "Chris"], correlation: null },
        { raters: ["Bea", "Chris"], correlation: null },
      ],
    }]);
    expect(result.components.map(({ component }) => component)).toEqual(["operations", "nesting", "paths", "conditions", "variables"]);
    expect(result.components[0].correlation).toBeCloseTo(-1 / Math.sqrt(10));
    expect(result.components[0].withoutComponent).toBeCloseTo(3 / Math.sqrt(10));
    expect(result.components[4].correlation).toBeNull();
    expect(result.components[4].withoutComponent).toBe(result.correlations.score);
    expect(result.buckets).toEqual([
      { bucket: "lower", count: 2, meanRating: 3.5, meanScore: 20, meanRankGap: -1.25 },
      { bucket: "upper", count: 2, meanRating: 2, meanScore: 30, meanRankGap: 1.25 },
    ]);
    expect(result.disagreements.map(({ unit, rating, rankGap }) => [unit.name, rating, rankGap])).toEqual([
      ["d", 1, 3], ["a", 3, -1.5], ["c", 4, -1],
    ]);
  });

  it("ranks all rounds together and matches comparison IDs despite shifted lines", () => {
    const result = analyzeCalibrationData([
      { sample: "one.json", sampleData: makeSample([b]), ratings: [rate("Alex", [[b.id, 1]])] },
      { sample: "two.json", sampleData: makeSample([{ ...e, line: 200, endLine: 207 }]), ratings: [rate("Alex", [[e.id, 5]])] },
    ], new Map([["older/snapshot.json", new Map([[e.id, 8], [b.id, 0]])]]), 0);

    expect(result.correlations.score).toBe(-1);
    expect(result.correlations.comparisons["older/snapshot.json"]).toBe(1);
    expect(result.rounds.map((round) => round.correlations.comparisons["older/snapshot.json"])).toEqual([null, null]);
    expect(result.disagreements).toEqual([]);
  });

  it("counts a unit rated in multiple rounds once in the overall bucket", () => {
    const result = analyzeCalibrationData([
      { sample: "one.json", sampleData: makeSample([a]), ratings: [rate("Alex", [[a.id, 1]])] },
      { sample: "two.json", sampleData: makeSample([a], 8), ratings: [rate("Bea", [[a.id, 5]])] },
    ]);
    expect(result.correlations.score).toBeNull();
    expect(result.buckets).toEqual([
      { bucket: "lower", count: 1, meanRating: 3, meanScore: 10, meanRankGap: 0 },
    ]);
  });

  it("keeps different scoring snapshots of the same unit separate across rounds", () => {
    const revised = { ...a, score: 40 };
    const rounds = [
      { sample: "original.json", sampleData: makeSample([a]), ratings: [rate("Alex", [[a.id, 1]])] },
      { sample: "revised.json", sampleData: makeSample([revised]), ratings: [rate("Bea", [[a.id, 5]])] },
    ];
    for (const order of [rounds, [...rounds].reverse()]) {
      const result = analyzeCalibrationData(order);
      expect(result.correlations.score).toBe(1);
      expect(result.buckets).toEqual([
        { bucket: "lower", count: 2, meanRating: 3, meanScore: 25, meanRankGap: 0 },
      ]);
    }
  });

  it("keeps changed per-statement costs separate even when code and totals match", () => {
    function breakdown(costs: number[]) {
      return costs.map((cost, index) => ({
        line: 11 + index, kind: "ExpressionStatement", text: "step" + index + "();",
        counts: { and: 0, or: 0, nullish: 0, not: 0, neq: 0, ternary: 0 },
        penalty: 0, operations: cost, nested: 0, depth: 0, paths: 1, cost,
        parts: { operations: cost, conditions: 0, nesting: 0, paths: 0 },
      }));
    }
    const rounds = [
      { sample: "one.json", sampleData: makeSample([{ ...a, statements: breakdown([3, 1]) }]), ratings: [rate("Alex", [[a.id, 1]])] },
      { sample: "two.json", sampleData: makeSample([{ ...a, statements: breakdown([1, 3]) }]), ratings: [rate("Bea", [[a.id, 5]])] },
    ];
    for (const order of [rounds, [...rounds].reverse()]) {
      const result = analyzeCalibrationData(order);
      expect(result.disagreements.map(({ rating, unit }) => [rating, unit.statements.map(({ cost }) => cost)]))
        .toEqual([[1, [3, 1]], [5, [1, 3]]]);
    }
  });

  it("rejects ratings from another round and duplicate aliases", () => {
    const sample = makeSample([a, b]);
    const data = { sample: "first.json", sampleData: sample };
    const otherRoundId = calibrationRoundId(makeSample([a, b], 11));
    const thisRoundId = calibrationRoundId(sample);
    expect(thisRoundId).toMatch(/^[\da-f]{24}$/);
    const shifted = { ...a, line: a.line + 1, endLine: a.endLine + 1 };
    expect(calibrationRoundId(makeSample([shifted, b]))).not.toBe(thisRoundId);
    expect(calibrationRoundId(makeSample([b, a]))).not.toBe(thisRoundId);
    expect(() => analyzeCalibrationData([{
      ...data, ratings: [rate("Alex", [[`item-${otherRoundId}-1`, 3]])],
    }])).toThrow(/Unknown rating ID .* first\.json/);
    expect(() => analyzeCalibrationData([{
      ...data, ratings: [rate("Alex", [[a.id, 2], [`item-${thisRoundId}-1`, 3]])],
    }])).toThrow(/Duplicate rating.*src\/example\.ts:a/);
  });
});

describe("calibration file runner", () => {
  it("loads detached quiz and comparison files and formats disagreement detail", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crapload-calibrate-"));
    const sample = join(directory, "sample.json");
    const ratings = join(directory, "ratings.json");
    const comparison = join(directory, "candidate-old.json");
    try {
      const annotated = {
        ...a,
        statements: [{
          line: 12,
          kind: "IfStatement",
          text: "if (enabled) run();",
          counts: { and: 0, or: 0, nullish: 0, not: 0, neq: 0, ternary: 0 },
          penalty: 0, operations: 1, nested: 1, depth: 0, paths: 1, cost: 4,
          parts: { operations: 1, nesting: 2, paths: 1, conditions: 0 },
        }],
        variables: [{ name: "enabled", declarationLine: 11, lastUseLine: 12, distance: 1, penalty: 0.5 }],
      };
      const answerKey = makeSample([annotated, { ...b, bucket: "" }]);
      const { bucket: _bucket, ...withoutBucket } = b;
      await Promise.all([
        writeFile(sample, JSON.stringify({ ...answerKey, items: [annotated, withoutBucket] })),
        writeFile(ratings, JSON.stringify(rate("Alex", [
          [`item-${calibrationRoundId(answerKey)}-1`, 5],
          [b.id, 1],
        ]))),
        writeFile(comparison, JSON.stringify({ schemaVersion: 1, results: [
          { id: b.id, line: 990, score: 1 },
          { id: a.id, line: 190, score: 9 },
        ] })),
      ]);

      const result = await runCalibrateAnalyze({ rounds: [{ sample, ratings: [ratings] }], compare: [comparison], top: 1 });
      expect(result.correlations.comparisons).toEqual({ [comparison]: 1 });
      expect(result.buckets.map(({ bucket }) => bucket)).toEqual(["lower"]);
      expect(result.disagreements.map(({ rankGap }) => rankGap)).toEqual([1, -1]);
      const text = formatCalibrationAnalysis(result);
      expect(text).toContain("Spearman correlation (overall)");
      expect(text).toContain(`Round ${sample}`);
      expect(text).toContain("Rank gap +1");
      expect(text).toContain("Rank gap -1");
      expect(text).toContain("Line 12 IfStatement | operations 1.00, nesting 2.00, paths 1.00, conditions 0.00");
      expect(text).toContain("if (enabled) run();");
      expect(text).toContain("Variable enabled, lines 11-12 | penalty 0.50");

      await writeFile(comparison, JSON.stringify({ schemaVersion: 999, results: [{ id: b.id, score: 1 }] }));
      await expect(runCalibrateAnalyze({ rounds: [{ sample, ratings: [ratings] }], compare: [comparison] }))
        .rejects.toThrow(`Invalid calibration comparison report: ${comparison}`);

      await writeFile(ratings, JSON.stringify({ schemaVersion: 1, ratings: [{ id: a.id, rating: 6 }] }));
      await expect(runCalibrateAnalyze({ rounds: [{ sample, ratings: [ratings] }] }))
        .rejects.toThrow(`Invalid calibration rating 1: ${ratings}`);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});
