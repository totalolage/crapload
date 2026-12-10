import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, resolveConfig } from "../src/config.js";

describe("resolveConfig", () => {
  it("uses the reference defaults without applying framework rules to unrelated projects", () => {
    expect(resolveConfig()).toEqual({
      include: ["**/*.{ts,tsx,mts,cts}"],
      exclude: [
        "**/node_modules/**",
        "**/dist/**",
        "**/.next/**",
        "**/generated/**",
        "**/e2e/**",
        "**/scripts/**",
        "**/*.{test,spec,pw,test-utils}.{ts,tsx}",
        "**/*.d.ts",
      ],
      presets: [],
      calibrationFactor: 0.0725,
      weights: {
        flatOperation: 0.5,
        variableDistance: 1,
        ordering: 1,
        conditionSwitch: 3,
        conditionNegatedCompound: 4,
        conditionNegationInOr: 2,
        conditionNegation: 1,
        nestedTernary: 5,
        branchScope: 1,
      },
      thresholds: { maxScore: 30, maxComplexity: 15 },
      baseline: { file: "crapload-baseline.json", tolerance: 0.5 },
      transparentWrappers: [],
      flatChainMethods: [],
      ignoredDeclarations: [],
    });
  });

  it("merges partial settings and replaces default file globs", () => {
    const config = resolveConfig({
      include: ["src/**/*.ts"],
      exclude: [],
      calibrationFactor: 0.08,
      weights: { flatOperation: 0, ordering: 2 },
      thresholds: { maxComplexity: 9 },
      baseline: { tolerance: 0 },
    });
    expect(config).toMatchObject({
      include: ["src/**/*.ts"],
      exclude: [],
      calibrationFactor: 0.08,
      weights: { flatOperation: 0, ordering: 2, variableDistance: 1 },
      thresholds: { maxScore: 30, maxComplexity: 9 },
      baseline: { file: "crapload-baseline.json", tolerance: 0 },
    });

    config.include.push("unexpected.ts");
    config.weights.ordering = 10;
    expect(resolveConfig()).toMatchObject({
      include: ["**/*.{ts,tsx,mts,cts}"],
      weights: { ordering: 1 },
    });
  });

  it("uses explicit presets in place of package detection and adds custom rules once", () => {
    const manifest = { dependencies: { effect: "*", "drizzle-orm": "*" } };
    expect(resolveConfig({ presets: [], flatChainMethods: ["then"] }, manifest)).toMatchObject({
      presets: [],
      transparentWrappers: [],
      flatChainMethods: ["then"],
      ignoredDeclarations: [],
    });
    expect(resolveConfig({
      presets: ["drizzle", "drizzle"],
      transparentWrappers: ["Custom.wrap"],
      ignoredDeclarations: ["pgTable", "custom.defineTable"],
    }, manifest)).toMatchObject({
      presets: ["drizzle"],
      transparentWrappers: ["Custom.wrap"],
      flatChainMethods: [],
      ignoredDeclarations: ["pgTable", "*.table", "custom.defineTable"],
    });
    expect(resolveConfig({ presets: ["effect"] }).presets).toEqual(["effect"]);
  });

  it.each([
    ["config array", [], /config must be an object/],
    ["unknown option", { preset: "auto" }, /unknown option preset/],
    ["unknown preset", { presets: ["react"] }, /presets must be an array/],
    ["preset string", { presets: "effect" }, /presets must be an array/],
    ["sparse preset array", { presets: [, "effect"] }, /presets must be an array/],
    ["bad include item", { include: [1] }, /include must be an array of non-empty strings/],
    ["blank exclusion", { exclude: [" "] }, /exclude must be an array of non-empty strings/],
    ["bad wrapper", { transparentWrappers: "Effect.gen" }, /transparentWrappers must be an array/],
    ["bad method", { flatChainMethods: [null] }, /flatChainMethods must be an array/],
    ["bad ignored declaration", { ignoredDeclarations: false }, /ignoredDeclarations must be an array/],
    ["zero calibration", { calibrationFactor: 0 }, /calibrationFactor must be a finite positive number/],
    ["nonfinite calibration", { calibrationFactor: Infinity }, /calibrationFactor must be a finite positive number/],
    ["negative weight", { weights: { ordering: -1 } }, /weights.ordering must be a finite non-negative number/],
    ["unknown weight", { weights: { conditionSwitches: 2 } }, /unknown option weights.conditionSwitches/],
    ["bad thresholds object", { thresholds: null }, /thresholds must be an object/],
    ["bad threshold", { thresholds: { maxScore: "30" } }, /thresholds.maxScore must be a finite non-negative number/],
    ["bad baseline path", { baseline: { file: "" } }, /baseline.file must be a non-empty string/],
    ["bad baseline tolerance", { baseline: { tolerance: NaN } }, /baseline.tolerance must be a finite non-negative number/],
  ])("rejects %s", (_label, input, message) => {
    expect(() => resolveConfig(input)).toThrow(message);
  });
});

describe("loadConfig", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "crapload config "));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function write(file: string, content: string) {
    return writeFile(join(root, file), content);
  }

  function writeManifest(manifest: object) {
    return write("package.json", JSON.stringify(manifest));
  }

  it("uses defaults when no config or package.json exists", async () => {
    expect(await loadConfig(root)).toEqual(resolveConfig());
  });

  it.each(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])(
    "detects Effect and Drizzle in %s",
    async (field) => {
      await writeManifest({ [field]: { effect: "^3", "drizzle-orm": "^0.44" } });
      expect(await loadConfig(root)).toMatchObject({
        presets: ["effect", "drizzle"],
        transparentWrappers: ["Effect.gen", "Effect.fn", "Effect.fnUntraced"],
        flatChainMethods: ["pipe"],
        ignoredDeclarations: ["pgTable", "*.table"],
      });
    },
  );

  it("reads the package.json crapload field and honors its preset override", async () => {
    await writeManifest({
      dependencies: { effect: "^3" },
      crapload: { presets: ["drizzle"], weights: { ordering: 4 }, baseline: { file: "baseline.json" } },
    });
    expect(await loadConfig(root)).toMatchObject({
      presets: ["drizzle"],
      transparentWrappers: [],
      ignoredDeclarations: ["pgTable", "*.table"],
      weights: { ordering: 4, flatOperation: 0.5 },
      baseline: { file: "baseline.json", tolerance: 0.5 },
    });
  });

  it("loads a TypeScript config and resolves its sibling imports", async () => {
    await write("threshold.ts", "export enum Limits { Static = 7 }");
    await write("crapload.config.ts", `
      import { Limits } from "./threshold.ts";
      const config = { thresholds: { maxComplexity: Limits.Static } } satisfies object;
      export default config;
    `);
    expect((await loadConfig(root)).thresholds.maxComplexity).toBe(7);
  });

  it.each([
    ["module", "crapload.config.js", "export default { thresholds: { maxScore: 31 } }"],
    ["commonjs", "crapload.config.js", "module.exports = { thresholds: { maxScore: 31 } }"],
    ["commonjs", "crapload.config.mjs", "export default { thresholds: { maxScore: 31 } }"],
    ["commonjs", "crapload.config.json", '{"thresholds":{"maxScore":31}}'],
  ])("loads %s %s", async (type, file, content) => {
    await writeManifest({ type });
    await write(file, content);
    expect((await loadConfig(root)).thresholds.maxScore).toBe(31);
  });

  it("discovers files in extension order before package.json and accepts explicit paths", async () => {
    await writeManifest({
      type: "module",
      dependencies: { effect: "^3" },
      crapload: { thresholds: { maxScore: 1 } },
    });
    const candidates = [
      ["crapload.config.ts", "export default { thresholds: { maxScore: 5 } }", 5],
      ["crapload.config.js", "export default { thresholds: { maxScore: 4 } }", 4],
      ["crapload.config.mjs", "export default { thresholds: { maxScore: 3 } }", 3],
      ["crapload.config.json", '{"thresholds":{"maxScore":2}}', 2],
    ] as const;
    for (const [file, contents] of candidates) {
      await write(file, contents);
    }
    await write("custom.json", '{"thresholds":{"maxScore":10}}');

    expect(await loadConfig(root, "custom.json")).toMatchObject({
      thresholds: { maxScore: 10 },
      presets: ["effect"],
    });
    expect((await loadConfig(root, join(root, "custom.json"))).thresholds.maxScore).toBe(10);
    for (const [file, , expected] of candidates) {
      expect((await loadConfig(root)).thresholds.maxScore).toBe(expected);
      await rm(join(root, file));
    }
    expect((await loadConfig(root)).thresholds.maxScore).toBe(1);
  });

  it("reports the source path and field for a rejected file and does not fall back", async () => {
    await writeManifest({ crapload: { thresholds: { maxScore: 31 } } });
    await write("crapload.config.json", '{"weights":{"flatOperation":-0.5}}');
    await expect(loadConfig(root)).rejects.toThrow(/crapload\.config\.json: weights\.flatOperation/);
  });

  it("reports malformed JSON and unsupported or missing explicit configs", async () => {
    await write("crapload.config.json", "{");
    await expect(loadConfig(root)).rejects.toThrow(/crapload\.config\.json:/);
    await expect(loadConfig(root, "missing.json")).rejects.toThrow(/missing\.json:.*ENOENT/);
    await expect(loadConfig(root, "custom.yml")).rejects.toThrow(/custom\.yml: unsupported extension/);
  });

  it("reports JavaScript config errors and missing default exports", async () => {
    await write("throws.mjs", 'throw new Error("invalid local setting");');
    await write("named.mjs", "export const config = {};");
    await expect(loadConfig(root, "throws.mjs")).rejects.toThrow(/throws\.mjs: invalid local setting/);
    await expect(loadConfig(root, "named.mjs")).rejects.toThrow(/named\.mjs: expected a default export/);
  });

  it("identifies invalid package.json and package.json#crapload separately", async () => {
    await write("package.json", "{");
    await expect(loadConfig(root)).rejects.toThrow(/package\.json:/);
    await writeManifest({ crapload: null });
    await expect(loadConfig(root)).rejects.toThrow(/package\.json#crapload: config must be an object/);
  });
});
