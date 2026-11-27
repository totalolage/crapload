import { statSync } from "node:fs";
import { posix, resolve, win32 } from "node:path";

const portable = (path: string): string => posix.normalize(path.replaceAll("\\", "/"));

function isFile(root: string, path: string): boolean {
  return statSync(resolve(root, path), { throwIfNoEntry: false })?.isFile() ?? false;
}

export function normalizeCoveragePath(rawPath: string, root: string): string {
  const path = portable(rawPath);
  const windowsPath = win32.isAbsolute(path) && !posix.isAbsolute(path);
  const absolute = windowsPath || posix.isAbsolute(path);
  const repository = portable(win32.isAbsolute(root) ? root : resolve(root));

  if (absolute) {
    const relative = windowsPath
      ? portable(win32.relative(repository, path))
      : posix.relative(repository, path);
    if (relative !== ".." && !relative.startsWith("../") && !win32.isAbsolute(relative)) {
      return relative;
    }
  } else if (isFile(root, path)) {
    return path;
  }

  // Coverage from another checkout can carry a path prefix local to that runner.
  // Prefer the longest repository suffix that exists.
  const parts = path.split("/");
  for (let index = 1; index < parts.length; index++) {
    const suffix = parts.slice(index).join("/");
    if (suffix && !suffix.startsWith("../") && isFile(root, suffix)) {
      return suffix;
    }
  }

  if (!absolute) return path;
  return windowsPath ? path : posix.relative(repository, path);
}
