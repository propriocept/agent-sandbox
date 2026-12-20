// The checkout's Git layout and its other worktrees, found from its own Git data rather than named
// by the caller, so a worktree the caller forgot cannot stay readable. Read with the file system
// only: no Git process, and nothing is written.
//
// A checkout is either plain, with a `.git` folder of its own, or a linked worktree (`git worktree
// add`), whose `.git` is a file `gitdir: <common>/worktrees/<name>`: its admin folder, which names
// the common Git folder in its `commondir` file and links back to the worktree's `.git` file in its
// `gitdir` file. The common Git folder is `<main>/.git`, where `<main>` is the main working tree.

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/** A worktree record that cannot be read; the launcher refuses rather than leave a worktree open. */
export class WorktreeError extends Error {}

/** What a linked worktree as checkout reads beyond its own folder, and what it must not. */
export type Linked = {
  /** The common Git folder, `<main>/.git`, which the checkout reads and never writes. */
  commonDir: string;
  /** The main working tree, the folder holding the common Git folder, which the checkout never reads but for that folder. */
  mainWorktree: string;
  /** The checkout's own admin folder, `<common>/worktrees/<name>`. */
  adminDir: string;
  /** The other linked worktrees' admin folders, sorted. */
  otherAdminDirs: readonly string[];
};

/** The checkout's Git layout: its other worktrees, and for a linked worktree what it reads beyond itself. */
export type GitLayout = { otherWorktrees: string[]; linked?: Linked };

/** A worktree record: its admin folder and the worktree it names, links resolved. */
type WorktreeRecord = { admin: string; worktree: string };

/**
 * Every record in `<gitDir>/worktrees`, sorted by name. Each `<gitDir>/worktrees/<name>/gitdir`
 * names the worktree's `.git` file, absolute or relative to that record's folder
 * (`worktree.useRelativePaths`); the worktree is its folder. A worktree whose folder is gone is
 * still listed, as written, so it is denied if it comes back.
 */
function records(gitDir: string): WorktreeRecord[] {
  const folder = path.join(gitDir, "worktrees");
  let names: string[];
  try {
    if (!lstatSync(folder).isDirectory()) throw new WorktreeError(`${folder} is not a folder`);
    names = readdirSync(folder).sort();
  } catch (error) {
    if (error instanceof WorktreeError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new WorktreeError(`cannot list ${folder}: ${message(error)}`);
  }
  const found: WorktreeRecord[] = [];
  for (const name of names) {
    const record = path.join(folder, name);
    let isFolder: boolean;
    try {
      isFolder = lstatSync(record).isDirectory();
    } catch (error) {
      throw new WorktreeError(`cannot read ${record}: ${message(error)}`);
    }
    if (!isFolder) continue;
    const written = readRecord(path.join(record, "gitdir"));
    found.push({ admin: record, worktree: real(path.dirname(path.resolve(record, written))) });
  }
  return found;
}

/** The folders a list of records names, without `except`, each once, sorted. */
function worktreesOf(found: readonly WorktreeRecord[], except?: string): string[] {
  return [...new Set(found.map((record) => record.worktree))].filter((worktree) => worktree !== except).sort();
}

/** Every linked worktree of a plain checkout, found in `<checkout>/.git/worktrees`: absolute, links resolved, sorted. */
export function otherWorktrees(checkout: string): string[] {
  return worktreesOf(records(path.join(checkout, ".git")));
}

/**
 * The checkout's Git layout. `checkout` is absolute with links resolved. A plain checkout's other
 * worktrees are those its `.git/worktrees` records. A linked worktree's are every other linked
 * worktree its common Git folder records; the main working tree is not among them, but in
 * `linked.mainWorktree`. Each record is checked against the others, and anything that cannot be
 * read or does not agree is refused (`WorktreeError`).
 */
export function gitLayout(checkout: string): GitLayout {
  const gitFile = path.join(checkout, ".git");
  if (isDirectory(gitFile)) return { otherWorktrees: otherWorktrees(checkout) };
  let isFile: boolean;
  try {
    isFile = lstatSync(gitFile).isFile();
  } catch (error) {
    throw new WorktreeError(`cannot read ${gitFile}: ${message(error)}`);
  }
  if (!isFile) throw new WorktreeError(`${gitFile} is neither a folder nor a file`);
  const pointer = /^gitdir: (.+)$/.exec(readRecord(gitFile));
  if (pointer?.[1] === undefined) throw new WorktreeError(`${gitFile} is not "gitdir: <folder>"`);
  const adminDir = realFolder(path.resolve(checkout, pointer[1]), `the admin folder ${gitFile} names`);
  const commonDir = realFolder(path.resolve(adminDir, readRecord(path.join(adminDir, "commondir"))), `the common Git folder ${adminDir}/commondir names`);
  if (path.dirname(adminDir) !== path.join(commonDir, "worktrees")) {
    throw new WorktreeError(`${adminDir}, which ${gitFile} names, is not in ${path.join(commonDir, "worktrees")}`);
  }
  const back = path.resolve(adminDir, readRecord(path.join(adminDir, "gitdir")));
  if (real(back) !== gitFile) throw new WorktreeError(`${path.join(adminDir, "gitdir")} names ${back}, not ${gitFile}`);
  if (path.basename(commonDir) !== ".git") throw new WorktreeError(`${commonDir} is not a main working tree's .git; a worktree of a bare repository is not supported`);
  const mainWorktree = path.dirname(commonDir);
  if (!isDirectory(path.join(mainWorktree, ".git")) || real(path.join(mainWorktree, ".git")) !== commonDir) {
    throw new WorktreeError(`${path.join(mainWorktree, ".git")} is not the common Git folder ${commonDir}`);
  }
  const others = records(commonDir).filter((record) => record.admin !== adminDir);
  return {
    otherWorktrees: worktreesOf(others, checkout),
    linked: { commonDir, mainWorktree, adminDir, otherAdminDirs: others.map((record) => record.admin).sort() },
  };
}

/** A Git record file's text, trimmed; refused when it cannot be read or is empty. */
function readRecord(file: string): string {
  let written: string;
  try {
    written = readFileSync(file, "utf8").trim();
  } catch (error) {
    throw new WorktreeError(`cannot read ${file}: ${message(error)}`);
  }
  if (written === "") throw new WorktreeError(`${file} is empty`);
  return written;
}

/** `folder` with links resolved; refused when it is not there or not a folder. */
function realFolder(folder: string, what: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(folder);
  } catch (error) {
    throw new WorktreeError(`cannot read ${what}, ${folder}: ${message(error)}`);
  }
  if (!isDirectory(resolved)) throw new WorktreeError(`${what}, ${folder}, is not a folder`);
  return resolved;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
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
