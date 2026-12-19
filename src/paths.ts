// Paths as Python's `os.path` reads them, which the probe and the scan were first written with.

import { lstatSync, readlinkSync } from "node:fs";
import path from "node:path";

/** Whether `p` is `folder` or lies inside it. */
export function isInside(p: string, folder: string): boolean {
  return p === folder || p.startsWith(folder.replace(/\/+$/, "") + path.sep);
}

/**
 * An absolute path with every symbolic link on it resolved, a component at a time, like Python's
 * `os.path.realpath`: what does not exist is kept as written, so a missing path still resolves.
 */
export function realpathLoose(p: string): string {
  // Not `path.resolve`, which drops `link/..` before the link is read.
  const absolute = path.isAbsolute(p) ? p : process.cwd() + path.sep + p;
  const parts = absolute.split(path.sep).filter((part) => part !== "");
  let current: string = path.sep;
  let links = 0;
  while (parts.length > 0) {
    const part = parts.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    let target: string | undefined;
    try {
      if (lstatSync(next).isSymbolicLink()) target = readlinkSync(next);
    } catch {
      target = undefined;
    }
    // A loop of links is left unresolved where it starts, as Python does.
    if (target === undefined || links >= 40) {
      current = next;
      continue;
    }
    links += 1;
    if (path.isAbsolute(target)) current = path.sep;
    parts.unshift(...target.split(path.sep).filter((piece) => piece !== ""));
  }
  return current;
}
