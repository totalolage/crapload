import { statSync } from "node:fs";
import { posix, resolve, win32 } from "node:path";

const portable = (path: string): string => posix.normalize(path.replaceAll("\\", "/"));
const isWindowsAbsolute = (path: string): boolean => win32.isAbsolute(path) && !posix.isAbsolute(path);
const outsideRoot = (path: string): boolean => path === ".." || path.startsWith("../");

function isFile(root: string, path: string): boolean {
  return statSync(resolve(root, path), { throwIfNoEntry: false })?.isFile() ?? false;
}

export function normalizeCoveragePath(rawPath: string, root: string): string {
  const path = portable(rawPath);
  const windowsPath = isWindowsAbsolute(path);
  const absolute = windowsPath || posix.isAbsolute(path);
  const repository = portable(win32.isAbsolute(root) ? root : resolve(root));
  let relative = path;

  if (absolute && windowsPath === isWindowsAbsolute(repository)) {
    relative = windowsPath
      ? portable(win32.relative(repository, path))
      : posix.relative(repository, path);
    if (!outsideRoot(relative) && !win32.isAbsolute(relative)) return relative;
  } else if (!absolute && (outsideRoot(path) || isFile(root, path))) {
    return path;
  }

  // Coverage from another checkout can carry a path prefix local to that runner.
  // Prefer the longest repository suffix that exists.
  const parts = path.split("/");
  const dependency = parts.indexOf("node_modules");
  const last = dependency === -1 ? parts.length - 1 : dependency;
  for (let index = 1; index <= last; index++) {
    const suffix = parts.slice(index).join("/");
    if (suffix && isFile(root, suffix)) {
      return suffix;
    }
  }

  return relative;
}
