import type { ParsedCliCommand } from "./args.js";

type HelpTopic = Extract<ParsedCliCommand, { command: "help" }>["topic"];

const projectOptions = {
  "--config <file>": "Read configuration from this file",
  "--root <dir>": "Set the repository root (default: current directory)",
};

const scoringOptions = {
  "--coverage <file>": "Read Istanbul or LCOV coverage; repeat to merge files",
  "--no-coverage": "Use static complexity scoring",
  "--max-score <n>": "Set the coverage score limit",
  "--max-complexity <n>": "Set the static complexity score limit",
  ...projectOptions,
};

const help = {
  analyze: {
    usage: "crapload [paths...] [options]",
    options: {
      ...scoringOptions,
      "--changed [ref]": "Check changed units (default ref: origin/main)",
      "--format <format>": "Choose text, agent, json, or sarif",
      "--top <n>": "Limit units printed in text or agent output",
      "--causes <n>": "Limit causes shown per unit",
      "--min-score <n>": "Set the minimum score to display",
      "--baseline <file>": "Check for regressions against a baseline",
      "--strict-baseline": "Fail on stale entries or scores that can be tightened",
      "--quiet": "Suppress passing text summaries or status-only agent reports",
    },
  },
  baseline: {
    usage: "crapload baseline [paths...] [options]",
    options: {
      ...scoringOptions,
      "--out <file>": "Write the baseline here",
      "--quiet": "Suppress the baseline write confirmation",
    },
  },
  calibrate: {
    usage: "crapload calibrate <sample|analyze> [options]",
    options: {},
  },
  "calibrate sample": {
    usage: "crapload calibrate sample [paths...] [options]",
    options: {
      "--min-lines <n>": "Set the smallest sampled unit",
      "--max-lines <n>": "Set the largest sampled unit",
      "--count <n>": "Set the number of samples",
      "--seed <n>": "Set the sampling seed",
      "--out-dir <dir>": "Write the sample and quiz here",
      "--compare <file>": "Compare against scores from a prior report",
      "--exclude-sample <file>": "Exclude units from a prior sample; repeat for multiple samples",
      "--bucket <name>": "Target a sampling bucket; repeat for multiple buckets",
      ...projectOptions,
    },
  },
  "calibrate analyze": {
    usage: "crapload calibrate analyze --sample <file> --ratings <file> [options]",
    options: {
      "--sample <file>": "Read a sample; repeat for multiple rounds",
      "--ratings <file>": "Read ratings; repeat after the corresponding sample",
      "--compare <file>": "Compare against a prior report; repeat for multiple reports",
      "--top <n>": "Set the number of disagreements to show",
      "--format <format>": "Choose text or json",
    },
  },
};

export function cliHelp(topic: HelpTopic): string {
  const { usage, options } = help[topic];
  const lines = [`Usage: ${usage}`];
  if (topic === "analyze") {
    lines.push("", "Commands:", "  baseline            Write a non-regression baseline", "  calibrate           Sample units and analyze ratings");
  }
  lines.push("", "Options:");
  for (const [flag, description] of Object.entries({
    ...options,
    "-h, --help": "Show help",
    "-v, --version": "Print the version",
  })) {
    lines.push(`  ${flag.padEnd(24)}${description}`);
  }
  return lines.join("\n");
}
