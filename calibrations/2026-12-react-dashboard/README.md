# React dashboard calibration, December 2026

A blind round of `crapload calibrate` on a private React and TypeScript dashboard monorepo (about 8,500 scored units). Two engineers rated the same 24 sampled snippets from 1 (easy) to 5 (hard). Crapload 0.1.0 at `82ac62f`.

## Selected config

[crapload.config.json](crapload.config.json) changes three weights from the defaults:

| Weight | Default | Calibrated |
|---|---:|---:|
| `flatOperation` | 0.5 | 1.5 |
| `ordering` | 1 | 0.1 |
| `conditionNegation` | 1 | 2 |

## Round 1 results

The fit targets the mean of both ratings and minimizes the mean absolute rank gap, with ties at average rank. Inter-rater Spearman was 0.706.

| Candidate | Mean rank gap | Spearman |
|---|---:|---:|
| Line count | 5.208 | 0.567 |
| Cyclomatic | 4.375 | 0.649 |
| Default weights | 3.417 | 0.811 |
| Ordering 0.1 only | 2.917 | 0.837 |
| Best tested (adds `useCallback` as a transparent wrapper) | 2.708 | 0.848 |
| **Selected** | **2.750** | **0.848** |

These are in-sample numbers. No held-out round was rated.

## Decisions

- **Low ordering weight.** The quiz shows each unit without its file, so raters could not see file ordering. Keep the default ordering weight where readers navigate whole files.
- **No transparent hook wrappers.** Treating `useCallback` as transparent gained one rank position in total but also discounted callbacks that do substantial work across the corpus.
- **No engine change.** A prototype that recognizes mutually exclusive string-comparison branches fixed a real path overcount in four units. Only one of them was rated, and refitting gave the same mean gap with +0.0036 Spearman. More independent examples are needed before changing path accumulation.
- **Threshold impact.** At `maxComplexity: 15` the selected config flags 253 units against 194 with default weights. Review that before using it in CI.
