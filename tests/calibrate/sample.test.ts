import { chmod, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCalibrateAnalyze } from "../../src/calibrate/analyze.js";
import { resolveConfig } from "../../src/config.js";
import { runCalibrateSample, selectCalibrationSample, writeCalibrationKit } from "../../src/calibrate/sample.js";
import type { AnalyzeReport, UnitResult } from "../../src/types.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

function unit(id: string, complexity: number, lines = 8, overrides: Partial<UnitResult> = {}): UnitResult {
  return {
    id,
    name: id,
    path: "fixture.ts",
    line: 1,
    endLine: lines,
    lines,
    functions: 1,
    coverage: null,
    cyclomatic: 1,
    rawComplexity: complexity,
    calibratedComplexity: complexity,
    ordering: 0,
    score: complexity,
    sources: { operations: complexity, conditions: 0, nesting: 0, paths: 0, variables: 0, ordering: 0, baseline: 0 },
    causes: [],
    statements: [],
    upward: [],
    variables: [],
    ...overrides,
  };
}

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "crapload-calibrate-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("selectCalibrationSample", () => {
  it("spreads seeded picks across logarithmic bands and applies the default line limits", () => {
    const balanced = Array.from({ length: 30 }, (_, i) => unit(`unit-${i}`, 2 ** Math.floor(i / 5)));
    const input = [...balanced, unit("too-short", 32, 3), unit("too-long", 32, 121)];
    const options = { seed: 71, count: 12 };
    const sample = selectCalibrationSample(input, options);
    expect(selectCalibrationSample(input, options)).toEqual(sample);
    expect(selectCalibrationSample([...input].reverse(), options)).toEqual(sample);
    expect(selectCalibrationSample(input, { ...options, seed: 72 }).items).not.toEqual(sample.items);
    expect(sample.items.map((item) => item.rawComplexity).sort((a, b) => a - b))
      .toEqual([1, 1, 2, 2, 4, 4, 8, 8, 16, 16, 32, 32]);
    expect(sample.items.map((item) => item.id)).not.toContain("too-short");
    expect(sample.items.map((item) => item.id)).not.toContain("too-long");
  });

  it("uses the 99th percentile rather than an outlier to set the band width", () => {
    const input = Array.from({ length: 100 }, (_, i) => unit(`unit-${i}`, 2 ** (i % 6)));
    const sample = selectCalibrationSample([...input, unit("outlier", 2 ** 100)], { count: 12 });
    expect(sample.items.map((item) => item.bucket).sort())
      .toEqual(Array.from({ length: 12 }, (_, i) => `band-${1 + Math.floor(i / 2)}`));
  });

  it("pairs opposite movers on matched scores and excludes all prior IDs", () => {
    const baseline = Array.from({ length: 16 }, (_, i) => unit(`unit-${i}`, i + 1));
    const candidate = baseline.map((item, i) => ({ ...item, score: 16 - i }));
    const excludedIds = new Set(["unit-0", "unit-15", "unmatched-old"]);
    const sample = selectCalibrationSample(candidate, {
      compareUnits: [...baseline, unit("unmatched-old", 100)], excludedIds, count: 8, seed: 19,
    });

    expect(sample.items).toHaveLength(8);
    expect(new Set(sample.items.map((item) => item.id)).size).toBe(8);
    expect(sample.items.every((item) => !excludedIds.has(item.id))).toBe(true);
    expect(sample.items.filter((item) => item.bucket === "disagreement-rise").map((item) => item.id).sort())
      .toEqual(["unit-1", "unit-2"]);
    expect(sample.items.filter((item) => item.bucket === "disagreement-drop").map((item) => item.id).sort())
      .toEqual(["unit-13", "unit-14"]);
  });

  it("computes paired rank changes within the configured line window", () => {
    const baseline = [unit("short", 1, 3), unit("a", 2), unit("b", 3), unit("c", 4), unit("d", 5)];
    const candidate = baseline.map((item, i) => ({ ...item, score: [100, 2, 4, 3, 5][i]! }));
    const { items } = selectCalibrationSample(candidate, { count: 4, compareUnits: baseline });
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "b", bucket: "disagreement-rise" }),
      expect.objectContaining({ id: "c", bucket: "disagreement-drop" }),
    ]));
    expect(items.some(({ id }) => id === "short")).toBe(false);
  });

  it("fills the sample from fresh strata when matched scores have no rank changes", () => {
    const input = Array.from({ length: 8 }, (_, i) => unit(`unit-${i}`, 4));
    const prior = selectCalibrationSample(input, { count: 3 }).items.map((item) => item.id);
    const sample = selectCalibrationSample(input, {
      compareUnits: [...input].reverse(), excludedIds: new Set(prior), count: 10,
    });
    expect(sample.items.map((item) => item.id).sort()).toEqual(input.map((item) => item.id).filter((id) => !prior.includes(id)));
    expect(sample.items.every((item) => item.bucket.startsWith("band-"))).toBe(true);
  });

  it("spreads fresh adjudication picks across candidate scores", () => {
    const input = Array.from({ length: 18 }, (_, i) => unit(`unit-${i}`, 1, 8, { score: 2 ** (i % 6) }));
    const sample = selectCalibrationSample(input, { compareUnits: input, count: 6 });
    expect(sample.items.map((item) => item.score).sort((a, b) => a - b)).toEqual([1, 2, 4, 8, 16, 32]);
  });

  it("includes requested stress cases and honors an explicit maximum for upper-tail units", () => {
    const state = unit("state", 6);
    state.sources.variables = 3;
    const declarative = unit("builder", 5);
    const long = unit("long", 320, 150);
    const tooLong = unit("too-long", 500, 171);
    const ordinary = Array.from({ length: 10 }, (_, i) => unit(`ordinary-${i}`, i + 10, 8, { cyclomatic: 4 }));
    const input = [state, declarative, long, tooLong, ...ordinary];
    const options = { count: 9, compareUnits: input, buckets: ["high-state", "declarative", "upper-tail"] };
    const sample = selectCalibrationSample(input, options);

    expect(sample.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "state", bucket: "high-state" }),
      expect.objectContaining({ id: "builder", bucket: "declarative" }),
      expect.objectContaining({ id: "long", bucket: "upper-tail" }),
    ]));
    expect(sample.items.map((item) => item.id)).not.toContain("too-long");
    expect(selectCalibrationSample(input, { ...options, maxLines: 120 }).items.map((item) => item.id)).not.toContain("long");
  });

  it("computes the upper-tail cutoff from units eligible for the new round", () => {
    const input = [unit("prior", 100, 150), unit("fresh", 80, 150)];
    const sample = selectCalibrationSample(input, {
      count: 1, compareUnits: input, buckets: ["upper-tail"], excludedIds: new Set(["prior"]),
    });
    expect(sample.items).toMatchObject([{ id: "fresh", bucket: "upper-tail" }]);
  });
});

describe("calibration kit files", () => {
  it("writes an answer key and an offline quiz with the exact selected source and opaque IDs", async () => {
    const root = await temporaryDirectory();
    const source = "const outsideBefore = 0;\r\nconst card = () => (\r\n  <div>{'&lt; hello'}</div>\r\n);\r\nconst outsideAfter = 1;";
    const path = "private-filename.tsx";
    await writeFile(join(root, path), source);
    const sample = selectCalibrationSample([
      unit("private-filename.tsx::PRIVATE_UNIT", 345.6789, 3, { name: "PRIVATE_UNIT", path, line: 2, endLine: 4 }),
    ], { root, minLines: 3 });

    const { samplePath, htmlPath } = await writeCalibrationKit(sample, join(root, "kit"), root);
    expect(JSON.parse(await readFile(samplePath, "utf8"))).toEqual(sample);
    const html = await readFile(htmlPath, "utf8");
    expect(html).toContain("hello");
    const quizId = html.match(/item-[a-f\d]{24}-1/)?.[0];
    expect(quizId).toBeDefined();
    const { bucket } = sample.items[0]!;
    for (const privateValue of [root, path, "PRIVATE_UNIT", "345.6789", bucket, "outsideBefore", "outsideAfter"]) {
      expect(html).not.toContain(privateValue);
    }
    const ratings = join(root, "ratings.json");
    await writeFile(ratings, JSON.stringify({ schemaVersion: 1, ratings: [{ id: quizId, rating: 4 }] }));
    const report = await runCalibrateAnalyze({ rounds: [{ sample: samplePath, ratings: [ratings] }] });
    expect(report.buckets).toEqual([{ bucket, count: 1, meanRating: 4, meanScore: 345.6789, meanRankGap: 0 }]);
  });

  it("rejects stale line ranges before creating either output", async () => {
    const root = await temporaryDirectory();
    await writeFile(join(root, "fixture.ts"), "const short = true;\n");
    const sample = selectCalibrationSample([unit("stale-unit", 1)], { root });
    const outDir = join(root, "kit");
    await expect(writeCalibrationKit(sample, outDir, root)).rejects.toThrow(/stale-unit.*invalid source range/);
    await expect(readFile(join(outDir, "sample.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(outDir, "blind-ranking.html"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(!process.getuid || process.getuid() === 0)("keeps an existing kit when the quiz is read-only", async () => {
    const root = await temporaryDirectory();
    const units = [unit("fixture", 2, 4)];
    await writeFile(join(root, "fixture.ts"), "function f() {\n  const value = true;\n  return value;\n}");
    const { samplePath, htmlPath } = await writeCalibrationKit(selectCalibrationSample(units, { root }), root, root);
    const before = await Promise.all([readFile(samplePath, "utf8"), readFile(htmlPath, "utf8")]);
    await chmod(htmlPath, 0o444);
    try {
      await expect(writeCalibrationKit(selectCalibrationSample(units, { root, seed: 42 }), root, root))
        .rejects.toMatchObject({ code: "EACCES" });
      expect(await Promise.all([readFile(samplePath, "utf8"), readFile(htmlPath, "utf8")])).toEqual(before);
    } finally {
      await chmod(htmlPath, 0o644);
    }
  });

  it("restores the previous answer key if publishing the quiz fails", async () => {
    const root = await temporaryDirectory();
    const units = [unit("fixture", 2, 4)];
    await writeFile(join(root, "fixture.ts"), "function f() {\n  const value = true;\n  return value;\n}");
    const { samplePath, htmlPath } = await writeCalibrationKit(selectCalibrationSample(units, { root }), root, root);
    const before = await Promise.all([readFile(samplePath, "utf8"), readFile(htmlPath, "utf8")]);
    const updated = selectCalibrationSample(units, { root, seed: 42 });
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(rename).mockImplementationOnce(actual.rename).mockRejectedValueOnce(new Error("Cannot publish quiz"));
    await expect(writeCalibrationKit(updated, root, root)).rejects.toThrow("Cannot publish quiz");
    expect(await Promise.all([readFile(samplePath, "utf8"), readFile(htmlPath, "utf8")])).toEqual(before);
    await expect(writeCalibrationKit(updated, root, root)).resolves.toEqual({ samplePath, htmlPath });
  });

  it("highlights type annotations on extracted class properties", async () => {
    const root = await temporaryDirectory();
    await writeFile(join(root, "fixture.ts"),
      "class Widget {\n  onReady: Handler = () => {\n    return true;\n  };\n}",
    );
    const sample = selectCalibrationSample([
      unit("fixture.ts::Widget.onReady", 4, 3, { name: "Widget.onReady", line: 2, endLine: 4 }),
    ], { root, minLines: 3 });
    const { htmlPath } = await writeCalibrationKit(sample, root, root);
    const html = await readFile(htmlPath, "utf8");
    expect(html).toMatch(/tok-type.{0,25}Handler/u);
    expect(html).not.toContain("Widget.onReady");
  });

  it("loads comparison and every exclusion file before writing the kit", async () => {
    const root = await temporaryDirectory();
    const config = resolveConfig({ calibrationFactor: 0.2 });
    const items = [unit("a", 10, 4), unit("b", 20, 4), unit("c", 30, 4)];
    await writeFile(join(root, "fixture.ts"), "function sample() {\n  const value = 1;\n  return value;\n}\n");
    const report: AnalyzeReport = {
      schemaVersion: 1,
      root,
      mode: "static",
      calibrationFactor: 0.3,
      coverageFiles: [],
      summary: {
        analyzed: 3, skipped: 0, passed: true, violations: 0,
        thresholds: config.thresholds, distribution: { max: 30, atLeast10: 3, atLeast30: 1, atLeast100: 0 },
      },
      results: items,
      skipped: [],
      violations: [],
    };
    const compare = join(root, "compare.json");
    const excludeSamples = [join(root, "first.json"), join(root, "second.json")];
    await Promise.all([
      writeFile(compare, JSON.stringify(report)),
      ...excludeSamples.map((path, index) => writeFile(path, JSON.stringify(selectCalibrationSample([items[index]!], { root })))),
    ]);
    const analyzeUnits = vi.fn().mockResolvedValue(report);
    const paths = ["fixture.ts"];
    const result = await runCalibrateSample({ root, config, paths, compare, excludeSamples }, analyzeUnits);
    expect(analyzeUnits).toHaveBeenCalledExactlyOnceWith({ root, config, paths });
    expect(result.sample.calibrationFactor).toBe(report.calibrationFactor);
    expect(result.sample.items.map((item) => item.id)).toEqual(["c"]);
    expect(JSON.parse(await readFile(result.samplePath, "utf8"))).toEqual(result.sample);
  });
});
