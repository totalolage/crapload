import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { analyzeProject } from "../../src/core/index.js";

it("uses full declaration spans and coverage mode through the project entry point", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  try {
    const changedPath = join(root, "fixture.ts");
    await writeFile(changedPath, [
      "export",
      "function changed() {",
      "  return work();",
      "}",
      "export function unchanged() {}",
    ].join("\n"));
    await writeFile(join(root, "untouched.ts"), "export function untouched() {}");
    const changed = new Map([[changedPath, [{ startLine: 1, endLine: 1 }]]]);
    const staticReport = await analyzeProject({ root, changed, thresholds: { maxComplexity: 1 } });
    expect(staticReport.mode).toBe("static");
    expect(staticReport.results.map(({ id }) => id)).toEqual(["fixture.ts::changed"]);
    expect(staticReport.results[0]).toMatchObject({ line: 1, endLine: 4, score: 1, coverage: null });
    expect(staticReport.summary.passed).toBe(true);

    const crapReport = await analyzeProject({
      root, changed, thresholds: { maxScore: 1.5 },
      coverage: { files: ["lcov.info"], data: new Map([["fixture.ts", { lines: [{ line: 3, hits: 0 }] }]]) },
    });
    expect(crapReport.mode).toBe("crap");
    expect(crapReport.results[0]).toMatchObject({ id: "fixture.ts::changed", score: 2, coverage: 0 });
    expect(crapReport.violations).toEqual([{
      id: "fixture.ts::changed", reason: "exceeds-max-score", score: 2, limit: 1.5,
    }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
