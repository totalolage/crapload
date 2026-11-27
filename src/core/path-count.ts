// Keep the reference arithmetic up to the largest finite count. Beyond that,
// retain the logarithm used by statement costs without overflowing the count.
export type PathCount = number | { log2: number };

export function log2Paths(count: PathCount): number {
  return typeof count === "number" ? Math.log2(count) : count.log2;
}

export function addPaths(left: PathCount, right: PathCount): PathCount {
  if (typeof left === "number" && typeof right === "number") {
    const total = left + right;
    if (Number.isFinite(total)) return total;
  }
  if (left === 0) return right;
  if (right === 0) return left;
  const leftLog = log2Paths(left);
  const rightLog = log2Paths(right);
  return { log2: Math.max(leftLog, rightLog) + Math.log2(1 + 2 ** -Math.abs(leftLog - rightLog)) };
}

export function multiplyPaths(left: PathCount, right: PathCount): PathCount {
  if (typeof left === "number" && typeof right === "number") {
    const total = left * right;
    if (Number.isFinite(total)) return total;
  }
  if (left === 0 || right === 0) return 0;
  return { log2: log2Paths(left) + log2Paths(right) };
}

/** The report stores a finite lower bound when the true count exceeds its numeric range. */
export function reportedPaths(count: PathCount): number {
  return typeof count === "number" ? count : Number.MAX_VALUE;
}
