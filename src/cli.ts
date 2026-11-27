#!/usr/bin/env node
import { createRequire } from "node:module";
import { applyBaselineToReport, createBaseline, readBaseline, writeBaseline } from "./baseline/index.js";
import { formatCalibrationAnalysis, runCalibrateAnalyze, runCalibrateSample } from "./calibrate/index.js";
import { runCli } from "./cli/index.js";
import { loadConfig } from "./config.js";
import { analyzeProject } from "./core/index.js";
import { discoverDefaultCoverageFile, loadCoverage } from "./coverage/index.js";
import { getChangedFiles } from "./git/index.js";

const require = createRequire(import.meta.url);
const { version }: { version: string } = require("../package.json");

process.exitCode = await runCli(process.argv.slice(2), {
  loadConfig,
  analyzeProject,
  loadCoverage,
  discoverDefaultCoverageFile,
  getChangedFiles,
  createBaseline,
  readBaseline,
  writeBaseline,
  applyBaselineToReport,
  runCalibrateSample,
  runCalibrateAnalyze,
  formatCalibrationAnalysis,
  version,
});
