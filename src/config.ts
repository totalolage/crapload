import { readFile, stat } from "node:fs/promises";
import { createRequire, register } from "node:module";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { CraploadConfig, PresetName, ResolvedConfig } from "./types.js";

export const DEFAULT_CONFIG = {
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
  presets: "auto",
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
} as const satisfies Required<CraploadConfig>;

type PresetList = "transparentWrappers" | "flatChainMethods" | "ignoredDeclarations";

const PRESETS = {
  effect: {
    packageName: "effect",
    transparentWrappers: ["Effect.gen", "Effect.fn", "Effect.fnUntraced"],
    flatChainMethods: ["pipe"],
    ignoredDeclarations: [],
  },
  drizzle: {
    packageName: "drizzle-orm",
    transparentWrappers: [],
    flatChainMethods: [],
    ignoredDeclarations: ["pgTable", "*.table"],
  },
} satisfies Record<PresetName, { packageName: string } & Record<PresetList, string[]>>;

const PRESET_ORDER: readonly PresetName[] = ["effect", "drizzle"];
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const CONFIG_EXTENSIONS = [".ts", ".js", ".mjs", ".json"];

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function objectValue(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  return value;
}

function configObject(value: unknown, fields: object, field: string): Record<string, unknown> {
  if (value === undefined) return {};
  const record = objectValue(value, field || "config");
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(fields, key)) {
      throw new Error(`unknown option ${field ? `${field}.` : ""}${key}`);
    }
  }
  return record;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function textValue(value: unknown, fallback: string, field: string): string {
  if (value === undefined) return fallback;
  if (!isNonBlankString(value)) throw new Error(`${field} must be a non-empty string`);
  return value;
}

function arrayValue<T>(
  value: unknown,
  isItem: (item: unknown) => item is T,
  field: string,
  itemDescription: string,
): T[] {
  if (Array.isArray(value)) {
    const items: unknown[] = [...value];
    if (items.every(isItem)) return items;
  }
  throw new Error(`${field} must be an array of ${itemDescription}`);
}

function stringList(value: unknown, fallback: readonly string[], field: string): string[] {
  if (value === undefined) return [...fallback];
  return arrayValue(value, isNonBlankString, field, "non-empty strings");
}

function numberValue(value: unknown, fallback: number, field: string, positive = false): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (positive && value === 0)) {
    throw new Error(`${field} must be a finite ${positive ? "positive" : "non-negative"} number`);
  }
  return value;
}

function numberOptions<Options extends Record<string, number>>(
  value: unknown,
  defaults: Options,
  field: string,
): { [Key in keyof Options]: number } {
  const record = configObject(value, defaults, field);
  const options: { [Key in keyof Options]: number } = { ...defaults };
  for (const key in defaults) {
    options[key] = numberValue(record[key], defaults[key], `${field}.${key}`);
  }
  return options;
}

function isPreset(value: unknown): value is PresetName {
  return value === "effect" || value === "drizzle";
}

function resolvePresets(value: unknown, manifest: Record<string, unknown>): PresetName[] {
  if (value !== undefined && value !== "auto") {
    return [...new Set(arrayValue(value, isPreset, "presets", '"effect" or "drizzle"'))];
  }
  return PRESET_ORDER.filter((preset) => DEPENDENCY_FIELDS.some((field) => {
    const dependencies = manifest[field];
    return isRecord(dependencies) && Object.hasOwn(dependencies, PRESETS[preset].packageName);
  }));
}

/** Validate user input and apply the defaults and the selected presets. */
export function resolveConfig(value: unknown = {}, manifest: Record<string, unknown> = {}): ResolvedConfig {
  const config = configObject(value, DEFAULT_CONFIG, "");
  const presets = resolvePresets(config.presets, manifest);
  const baseline = configObject(config.baseline, DEFAULT_CONFIG.baseline, "baseline");
  function presetList(field: PresetList): string[] {
    const custom = stringList(config[field], DEFAULT_CONFIG[field], field);
    return [...new Set([...presets.flatMap((preset) => PRESETS[preset][field]), ...custom])];
  }

  return {
    include: stringList(config.include, DEFAULT_CONFIG.include, "include"),
    exclude: stringList(config.exclude, DEFAULT_CONFIG.exclude, "exclude"),
    presets,
    calibrationFactor: numberValue(config.calibrationFactor, DEFAULT_CONFIG.calibrationFactor, "calibrationFactor", true),
    weights: numberOptions(config.weights, DEFAULT_CONFIG.weights, "weights"),
    thresholds: numberOptions(config.thresholds, DEFAULT_CONFIG.thresholds, "thresholds"),
    baseline: {
      file: textValue(baseline.file, DEFAULT_CONFIG.baseline.file, "baseline.file"),
      tolerance: numberValue(baseline.tolerance, DEFAULT_CONFIG.baseline.tolerance, "baseline.tolerance"),
    },
    transparentWrappers: presetList("transparentWrappers"),
    flatChainMethods: presetList("flatChainMethods"),
    ignoredDeclarations: presetList("ignoredDeclarations"),
  };
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function configError(file: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`Invalid crapload config at ${file}: ${message}`, { cause: error });
}

async function loadManifest(file: string): Promise<Record<string, unknown>> {
  try {
    return objectValue(JSON.parse(await readFile(file, "utf8")), "package.json");
  } catch (error) {
    if (isMissing(error)) return {};
    throw configError(file, error);
  }
}

async function discoverConfig(root: string): Promise<string | undefined> {
  for (const extension of CONFIG_EXTENSIONS) {
    const file = resolve(root, `crapload.config${extension}`);
    try {
      await stat(file);
      return file;
    } catch (error) {
      if (!isMissing(error)) throw configError(file, error);
    }
  }
}

const TS_CONFIG_MARKER = "crapload-typescript-config";
let typeScriptHookRegistered = false;

// Node 22.0 has module hooks but cannot import TypeScript itself. Mark config
// URLs so the hook leaves normal application modules to Node's own loader.
function registerTypeScriptHook(): void {
  if (typeScriptHookRegistered) return;
  const typescriptUrl = pathToFileURL(createRequire(import.meta.url).resolve("typescript"));
  const hook = `
    import { readFile } from "node:fs/promises";
    import ts from ${JSON.stringify(typescriptUrl.href)};

    const marker = ${JSON.stringify(TS_CONFIG_MARKER)};

    export async function resolve(specifier, context, next) {
      const result = await next(specifier, context);
      if (context.parentURL && new URL(context.parentURL).searchParams.has(marker)) {
        const url = new URL(result.url);
        if (url.protocol === "file:" && /\\.m?ts$/.test(url.pathname)) {
          url.searchParams.set(marker, "");
          return { ...result, url: url.href };
        }
      }
      return result;
    }

    export async function load(href, context, next) {
      const url = new URL(href);
      if (url.protocol !== "file:" || !url.searchParams.has(marker)) return next(href, context);
      const source = await readFile(url, "utf8");
      const result = ts.transpileModule(source, {
        fileName: decodeURIComponent(url.pathname),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        reportDiagnostics: true,
      });
      const error = result.diagnostics.find((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
      if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\\n"));
      return { format: "module", shortCircuit: true, source: result.outputText };
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(hook)}`, import.meta.url);
  typeScriptHookRegistered = true;
}

async function readConfig(file: string): Promise<unknown> {
  const extension = extname(file);
  if (extension === ".json") return JSON.parse(await readFile(file, "utf8"));
  if (!CONFIG_EXTENSIONS.includes(extension)) {
    throw new Error(`unsupported extension ${JSON.stringify(extension)} (expected ${CONFIG_EXTENSIONS.join(", ")})`);
  }
  const url = pathToFileURL(file);
  if (extension === ".ts" && !process.versions.bun) {
    registerTypeScriptHook();
    url.searchParams.set(TS_CONFIG_MARKER, "");
  }
  const module: { default?: unknown } = await import(/* @vite-ignore */ url.href);
  if (module.default === undefined) throw new Error("expected a default export");
  return module.default;
}

/** Load an explicit config relative to root, or discover a config at root. */
export async function loadConfig(root = process.cwd(), configFile?: string): Promise<ResolvedConfig> {
  const packageFile = resolve(root, "package.json");
  const manifest = await loadManifest(packageFile);
  const file = configFile === undefined ? await discoverConfig(root) : resolve(root, configFile);
  try {
    const config = file === undefined ? manifest.crapload : await readConfig(file);
    return resolveConfig(config, manifest);
  } catch (error) {
    throw configError(file ?? `${packageFile}#crapload`, error);
  }
}
