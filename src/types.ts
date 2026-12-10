export type PresetName = "effect" | "drizzle";

export interface ScoringWeights {
  flatOperation: number;
  variableDistance: number;
  ordering: number;
  conditionSwitch: number;
  conditionNegatedCompound: number;
  conditionNegationInOr: number;
  conditionNegation: number;
  nestedTernary: number;
  branchScope: number;
}

export interface Thresholds {
  maxScore: number;
  maxComplexity: number;
}

export interface BaselineConfig {
  file: string;
  tolerance: number;
}

export interface CraploadConfig {
  include?: readonly string[];
  exclude?: readonly string[];
  presets?: "auto" | readonly PresetName[];
  calibrationFactor?: number;
  weights?: Partial<ScoringWeights>;
  thresholds?: Partial<Thresholds>;
  baseline?: Partial<BaselineConfig>;
  transparentWrappers?: readonly string[];
  flatChainMethods?: readonly string[];
  ignoredDeclarations?: readonly string[];
}

export interface ResolvedConfig {
  include: string[];
  exclude: string[];
  presets: PresetName[];
  calibrationFactor: number;
  weights: ScoringWeights;
  thresholds: Thresholds;
  baseline: BaselineConfig;
  transparentWrappers: string[];
  flatChainMethods: string[];
  ignoredDeclarations: string[];
}

export type UnitKind = "function" | "variable" | "default-export" | "class-member";

export interface FunctionSpan {
  /** UTF-16 offsets, start inclusive and end exclusive. */
  start: number;
  end: number;
  /** One-based, inclusive lines. */
  startLine: number;
  endLine: number;
}

export interface StatementParts {
  operations: number;
  conditions: number;
  nesting: number;
  paths: number;
}

export interface ConditionCounts {
  and: number;
  or: number;
  nullish: number;
  not: number;
  neq: number;
  ternary: number;
}

export interface StatementMeasure {
  line: number;
  kind: string;
  text: string;
  counts: ConditionCounts;
  penalty: number;
  operations: number;
  nested: number;
  depth: number;
  paths: number;
  cost: number;
  parts: StatementParts;
}

export interface VariablePenalty {
  name: string;
  declarationLine: number;
  lastUseLine: number;
  distance: number;
  penalty: number;
}

export interface UpwardCallee {
  name: string;
  line: number;
}

export type CauseKind = keyof StatementParts | "untested" | "ordering" | "variables";

export interface CauseItem {
  source: CauseKind;
  points: number;
  line: number;
  code?: string;
  message: string;
  fix: string;
}

export interface ScoreSources extends StatementParts {
  untested?: number;
  ordering: number;
  variables: number;
  baseline: number;
}

export interface UnitResult {
  /** Repository-relative path and unit name, with a suffix for duplicate names. */
  id: string;
  name: string;
  path: string;
  line: number;
  endLine: number;
  lines: number;
  /** Includes the unit's own function bodies and nested functions. */
  functions: number;
  /** Percentage from 0 to 100, or null in static mode. */
  coverage: number | null;
  cyclomatic: number;
  rawComplexity: number;
  calibratedComplexity: number;
  ordering: number;
  score: number;
  sources: ScoreSources;
  causes: CauseItem[];
  upward: UpwardCallee[];
  statements: StatementMeasure[];
  variables: VariablePenalty[];
}

export interface SkippedItem {
  path: string;
  reason: string;
  line?: number;
}

export type ScoreMode = "crap" | "static";

export interface DistributionSummary {
  max: number;
  atLeast10: number;
  atLeast30: number;
  atLeast100: number;
}

export interface AnalyzeSummary {
  analyzed: number;
  skipped: number;
  passed: boolean;
  violations: number;
  thresholds: Thresholds;
  distribution: DistributionSummary;
}

export type ViolationReason =
  | "exceeds-max-score"
  | "exceeds-max-complexity"
  | "baseline-regression"
  | "new-unit-exceeds-max-score"
  | "baseline-tightenable"
  | "stale-baseline-entry";

type ScoredViolation<Reason extends ViolationReason> = {
  [Kind in Reason]: { id: string; reason: Kind; score: number; limit: number };
}[Reason];

export type BaselineViolation =
  | ScoredViolation<"baseline-regression" | "new-unit-exceeds-max-score" | "baseline-tightenable">
  | { id: string; reason: "stale-baseline-entry"; limit: number };

export type Violation =
  | ScoredViolation<"exceeds-max-score" | "exceeds-max-complexity">
  | BaselineViolation;

export interface AnalyzeReport {
  schemaVersion: 1;
  mode: ScoreMode;
  root: string;
  coverageFiles: string[];
  calibrationFactor: number;
  summary: AnalyzeSummary;
  violations: Violation[];
  results: UnitResult[];
  skipped: SkippedItem[];
  baseline?: BaselineCheckResult;
}

export interface AnalyzeOptions {
  root?: string;
  paths?: readonly string[];
  config?: ResolvedConfig;
  coverage?: LoadedCoverage;
  changed?: ChangedFilesMap;
  thresholds?: Partial<Thresholds>;
  baseline?: BaselineFile;
  baselineTolerance?: number;
  strictBaseline?: boolean;
}

export type CoverageFormat = "istanbul" | "lcov";

export interface StatementHit {
  /** One-based line, zero-based column. */
  line: number;
  column: number;
  hits: number;
}

export interface LineHit {
  line: number;
  hits: number;
}

export type FileCoverage =
  | { statements: StatementHit[]; lines?: LineHit[] }
  | { statements?: never; lines: LineHit[] };

/** Keyed by normalized repository-relative paths. */
export type CoverageData = Map<string, FileCoverage>;

export interface LoadedCoverage {
  files: string[];
  data: CoverageData;
}

export interface LineRange {
  /** One-based, inclusive lines. */
  startLine: number;
  endLine: number;
}

export type ChangedFilesMap = Map<string, LineRange[]>;

export interface BaselineEntry {
  score: number;
}

export interface BaselineFile {
  schemaVersion: 1;
  calibrationFactor: number;
  maxScore: number;
  entries: Record<string, BaselineEntry>;
}

export interface BaselineTightenable {
  id: string;
  score: number;
  baselineScore: number;
}

export interface BaselineCheckResult {
  violations: BaselineViolation[];
  tightenable: BaselineTightenable[];
  stale: string[];
}

export type OutputFormat = "text" | "agent" | "json" | "sarif";

export interface FormatOptions {
  top?: number;
  causes?: number;
  minScore?: number;
  quiet?: boolean;
  changed?: boolean;
}

export type CalibrateSampleItem = Pick<
  UnitResult,
  | "id"
  | "name"
  | "path"
  | "line"
  | "endLine"
  | "lines"
  | "score"
  | "rawComplexity"
  | "cyclomatic"
  | "sources"
  | "statements"
  | "variables"
> & { bucket: string };

export interface CalibrateSampleFile {
  schemaVersion: 1;
  root: string;
  seed: number;
  calibrationFactor: number;
  items: CalibrateSampleItem[];
}

export interface CalibrateRatingItem {
  id: string;
  rating: 1 | 2 | 3 | 4 | 5;
}

export interface CalibrateRatingsFile {
  schemaVersion: 1;
  rater?: string;
  ratings: CalibrateRatingItem[];
}

export interface CalibrateSampleOptions {
  root?: string;
  paths?: readonly string[];
  config?: ResolvedConfig;
  minLines?: number;
  maxLines?: number;
  count?: number;
  seed?: number;
  outDir?: string;
  compare?: string;
  excludeSamples?: readonly string[];
  buckets?: readonly string[];
}

export interface CalibrateAnalyzeOptions {
  rounds: readonly { sample: string; ratings: readonly string[] }[];
  compare?: readonly string[];
  top?: number;
}

export interface ComponentDiagnostic {
  component: keyof StatementParts | "variables";
  correlation: number | null;
  withoutComponent: number | null;
}

export interface BucketStats {
  bucket: string;
  count: number;
  meanRating: number;
  meanScore: number;
  meanRankGap: number;
}

export interface DisagreementItem {
  unit: CalibrateSampleItem;
  rating: number;
  scoreRank: number;
  ratingRank: number;
  rankGap: number;
}

interface CalibrationCorrelations {
  score: number | null;
  lines: number | null;
  cyclomatic: number | null;
  comparisons: Record<string, number | null>;
}

export interface CalibrateAnalysisResult {
  correlations: CalibrationCorrelations;
  rounds: {
    sample: string;
    correlations: CalibrationCorrelations;
    agreement: { raters: [string, string]; correlation: number | null }[];
  }[];
  components: ComponentDiagnostic[];
  buckets: BucketStats[];
  disagreements: DisagreementItem[];
}
