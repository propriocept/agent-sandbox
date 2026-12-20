// The checkout's other worktrees, found from its own Git data rather than named by the caller, so
// a worktree the caller forgot cannot stay readable. Read with the file system only: no Git
// process, and nothing is written.

import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/** A worktree record that cannot be read; the launcher refuses rather than leave a worktree open. */
export class WorktreeError extends Error {}

/**
 * Every linked worktree of the checkout, absolute, links resolved, sorted.
 * Each `<checkout>/.git/worktrees/<name>/gitdir` names the worktree's `.git` file, absolute or
 * relative to that record's folder (`worktree.useRelativePaths`); the worktree is its folder. A
 * worktree whose folder is gone is still listed, as written, so it is denied if it comes back.
 */
export function otherWorktrees(checkout: string): string[] {
  const records = path.join(checkout, ".git", "worktrees");
  let names: string[];
  try {
    if (!lstatSync(records).isDirectory()) throw new WorktreeError(`${records} is not a folder`);
    names = readdirSync(records);
  } catch (error) {
    if (error instanceof WorktreeError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new WorktreeError(`cannot list ${records}: ${message(error)}`);
  }
  const found = new Set<string>();
  for (const name of names) {
    const record = path.join(records, name);
    let isFolder: boolean;
    try {
      isFolder = lstatSync(record).isDirectory();
    } catch (error) {
      throw new WorktreeError(`cannot read ${record}: ${message(error)}`);
    }
    if (!isFolder) continue;
    const gitdir = path.join(record, "gitdir");
    let written: string;
    try {
      written = readFileSync(gitdir, "utf8").trim();
    } catch (error) {
      throw new WorktreeError(`cannot read ${gitdir}: ${message(error)}`);
    }
    if (written === "") throw new WorktreeError(`${gitdir} is empty`);
    const worktree = path.dirname(path.resolve(record, written));
    found.add(real(worktree));
  }
  return [...found].sort();
}

/** `folder` with links resolved in its nearest existing ancestor, so a gone worktree under `/tmp` reads as under `/private/tmp`. */
function real(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    const parent = path.dirname(folder);
    return parent === folder ? folder : path.join(real(parent), path.basename(folder));
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
