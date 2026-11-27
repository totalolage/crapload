import type { CalibrateAnalyzeOptions, CalibrateSampleOptions, FormatOptions, OutputFormat, Thresholds } from "../types.js";

export class UsageError extends Error {
  override name = "UsageError";
}

type Command = "analyze" | "baseline" | "calibrate" | "calibrate sample" | "calibrate analyze";

interface ProjectArgs {
  paths: string[];
  root?: string;
  configFile?: string;
}

interface CoverageArgs {
  coverage: string[];
  noCoverage: boolean;
}

interface ScoringArgs extends ProjectArgs, CoverageArgs {
  thresholds: Partial<Thresholds>;
}

export type ParsedCliCommand =
  | { command: "help"; topic: Command }
  | { command: "version" }
  | (ScoringArgs & {
      command: "analyze";
      changed?: string;
      format: OutputFormat;
      baseline?: string;
      strictBaseline: boolean;
      options: FormatOptions;
    })
  | (ScoringArgs & { command: "baseline"; out?: string; quiet: boolean })
  | (ProjectArgs & Omit<CalibrateSampleOptions, "root" | "paths" | "config"> & { command: "calibrate sample" })
  | (CalibrateAnalyzeOptions & { command: "calibrate analyze"; format: "text" | "json" });

type OptionKind = "boolean" | "value" | "repeat" | "optionalRef";

const projectFlags = { "--config": "value", "--root": "value" } as const;
const scoringFlags = {
  ...projectFlags,
  "--coverage": "repeat",
  "--no-coverage": "boolean",
  "--max-score": "value",
  "--max-complexity": "value",
  "--quiet": "boolean",
} as const;
const flags = {
  analyze: {
    ...scoringFlags,
    "--changed": "optionalRef",
    "--format": "value",
    "--top": "value",
    "--causes": "value",
    "--min-score": "value",
    "--baseline": "value",
    "--strict-baseline": "boolean",
  },
  baseline: { ...scoringFlags, "--out": "value" },
  calibrate: {},
  "calibrate sample": {
    ...projectFlags,
    "--min-lines": "value",
    "--max-lines": "value",
    "--count": "value",
    "--seed": "value",
    "--out-dir": "value",
    "--compare": "value",
    "--exclude-sample": "repeat",
    "--bucket": "repeat",
  },
  "calibrate analyze": {
    "--sample": "repeat",
    "--ratings": "repeat",
    "--compare": "repeat",
    "--top": "value",
    "--format": "value",
  },
} satisfies Record<Command, Record<string, OptionKind>>;

interface Option {
  flag: string;
  value: string;
}

function readOptions(argv: readonly string[], command: Command) {
  const spec: Record<string, OptionKind> = flags[command];
  const paths: string[] = [];
  const options: Option[] = [];
  const present = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      paths.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      paths.push(arg);
      continue;
    }

    const equals = arg.indexOf("=");
    const name = equals < 0 ? arg : arg.slice(0, equals);
    const flag = name === "-h" ? "--help" : name === "-v" ? "--version" : name;
    const kind = flag === "--help" || flag === "--version" ? "boolean" : spec[flag];
    if (!kind) throw new UsageError(`Unknown option ${name}`);
    present.add(flag);
    if (kind === "boolean") {
      if (equals >= 0) throw new UsageError(`${flag} does not take a value`);
      continue;
    }

    const next = argv[index + 1];
    let value: string;
    if (equals >= 0) {
      value = arg.slice(equals + 1);
    } else if (kind === "optionalRef" && (next === undefined || next.startsWith("-"))) {
      value = "origin/main";
    } else {
      // Negative numbers reach numeric validation. Other dash-prefixed values require '='.
      if (next === undefined || (next.startsWith("-") && !/^-(?:\d|\.\d)/.test(next))) {
        throw new UsageError(`${flag} requires a value`);
      }
      value = next;
      index += 1;
    }
    if (!value.trim()) throw new UsageError(`${flag} requires a value`);
    options.push({ flag, value });
  }

  const values = (flag: string) => options.filter((option) => option.flag === flag).map((option) => option.value);
  return { paths, options, has: (flag: string) => present.has(flag), values, value: (flag: string) => values(flag).at(-1) };
}

function numeric(flag: string, value: string | undefined, kind: "score" | "count" | "positive" | "seed"): number | undefined {
  if (value === undefined) return;
  const number = Number(value);
  const valid = kind === "score" ? Number.isFinite(number) && number >= 0
    : Number.isSafeInteger(number) && (kind === "seed" || number >= (kind === "positive" ? 1 : 0));
  if (!valid) {
    const expected = {
      score: "a finite non-negative number",
      count: "a non-negative integer",
      positive: "a positive integer",
      seed: "an integer",
    };
    throw new UsageError(`${flag} must be ${expected[kind]}`);
  }
  return number;
}

function formatValue<T extends OutputFormat>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  const format = allowed.find((candidate) => candidate === value);
  if (format === undefined) throw new UsageError(`--format must be one of ${allowed.join(", ")}`);
  return format;
}

function calibrationRounds(options: readonly Option[]): CalibrateAnalyzeOptions["rounds"] {
  const samples = options.filter(({ flag }) => flag === "--sample").map(({ value }) => value);
  const ratings = options.filter(({ flag }) => flag === "--ratings").map(({ value }) => value);
  if (samples.length === 0 || ratings.length === 0) {
    throw new UsageError("calibrate analyze requires --sample and --ratings");
  }
  if (samples.length === 1) return [{ sample: samples[0], ratings }];
  if (samples.length === ratings.length) {
    return samples.map((sample, index) => ({ sample, ratings: [ratings[index]] }));
  }

  const rounds: { sample: string; ratings: string[] }[] = [];
  for (const { flag, value } of options) {
    if (flag === "--sample") rounds.push({ sample: value, ratings: [] });
    if (flag === "--ratings") {
      const round = rounds.at(-1);
      if (round === undefined) throw new UsageError("Put each --sample before its --ratings files");
      round.ratings.push(value);
    }
  }
  if (rounds.some((round) => round.ratings.length === 0)) {
    throw new UsageError("Each --sample requires at least one --ratings file");
  }
  return rounds;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliCommand {
  let command: Command = "analyze";
  let firstOption = 0;
  if (argv[0] === "baseline") {
    command = "baseline";
    firstOption = 1;
  }
  if (argv[0] === "calibrate") {
    const subcommand = argv[1];
    command = "calibrate";
    firstOption = 1;
    if (subcommand === "sample" || subcommand === "analyze") {
      command = `calibrate ${subcommand}`;
      firstOption = 2;
    } else if (subcommand !== undefined && !subcommand.startsWith("-")) {
      throw new UsageError(`Unknown calibrate command ${subcommand}`);
    }
  }

  const { paths, options, has, value, values } = readOptions(argv.slice(firstOption), command);
  if (has("--help")) return { command: "help", topic: command };
  if (has("--version")) return { command: "version" };
  if (command === "calibrate") throw new UsageError("calibrate requires a sample or analyze subcommand");

  const top = numeric("--top", value("--top"), "count");
  if (command === "calibrate analyze") {
    if (paths.length) throw new UsageError(`Unexpected argument ${paths[0]} for calibrate analyze`);
    return {
      command,
      rounds: calibrationRounds(options),
      compare: values("--compare"),
      top,
      format: formatValue(value("--format"), ["text", "json"], "text"),
    };
  }

  const project = { paths, root: value("--root"), configFile: value("--config") };
  if (command === "calibrate sample") {
    const minLines = numeric("--min-lines", value("--min-lines"), "positive");
    const maxLines = numeric("--max-lines", value("--max-lines"), "positive");
    if ((minLines ?? 4) > (maxLines ?? 120)) {
      throw new UsageError("--min-lines must be at most --max-lines");
    }
    return {
      command,
      ...project,
      minLines,
      maxLines,
      count: numeric("--count", value("--count"), "positive"),
      seed: numeric("--seed", value("--seed"), "seed"),
      outDir: value("--out-dir"),
      compare: value("--compare"),
      excludeSamples: values("--exclude-sample"),
      buckets: values("--bucket"),
    };
  }

  const thresholds: Partial<Thresholds> = {};
  const maxScore = numeric("--max-score", value("--max-score"), "score");
  const maxComplexity = numeric("--max-complexity", value("--max-complexity"), "score");
  if (maxScore !== undefined) thresholds.maxScore = maxScore;
  if (maxComplexity !== undefined) thresholds.maxComplexity = maxComplexity;
  const scoring = { ...project, coverage: values("--coverage"), noCoverage: has("--no-coverage"), thresholds };
  const quiet = has("--quiet");
  if (command === "baseline") return { command, ...scoring, out: value("--out"), quiet };

  const changed = value("--changed");
  return {
    command,
    ...scoring,
    changed,
    format: formatValue(value("--format"), ["text", "agent", "json", "sarif"], "text"),
    baseline: value("--baseline"),
    strictBaseline: has("--strict-baseline"),
    options: {
      top,
      causes: numeric("--causes", value("--causes"), "count"),
      minScore: numeric("--min-score", value("--min-score"), "score"),
      quiet,
      changed: changed !== undefined,
    },
  };
}
