import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gitLayout, otherWorktrees, WorktreeError } from "../src/worktrees.ts";

/** A checkout with a `.git` folder in a fresh temp folder, which is returned as `root`. */
function checkoutIn(): { root: string; checkout: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "worktrees-")));
  const checkout = path.join(root, "app");
  mkdirSync(path.join(checkout, ".git"), { recursive: true });
  return { root, checkout };
}

/** Record a worktree named `name` in the checkout, its `gitdir` holding `written`. */
function record(checkout: string, name: string, written: string): void {
  const folder = path.join(checkout, ".git", "worktrees", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "gitdir"), `${written}\n`);
}

test("a checkout with no worktrees has no other worktree", () => {
  const { checkout } = checkoutIn();

  assert.deepEqual(otherWorktrees(checkout), []);
});

test("each recorded worktree is found, absolute or relative to its record, sorted", () => {
  const { root, checkout } = checkoutIn();
  for (const name of ["b", "a"]) mkdirSync(path.join(root, name));
  record(checkout, "b", path.join(root, "b", ".git"));
  record(checkout, "a", "../../../../a/.git");

  assert.deepEqual(otherWorktrees(checkout), [path.join(root, "a"), path.join(root, "b")]);
});

test("a worktree reached through a link is found where it really is", () => {
  const { root, checkout } = checkoutIn();
  mkdirSync(path.join(root, "real"));
  symlinkSync(path.join(root, "real"), path.join(root, "link"));
  record(checkout, "w", path.join(root, "link", ".git"));

  assert.deepEqual(otherWorktrees(checkout), [path.join(root, "real")]);
});

test("a worktree whose folder is gone is still found, under its parent's real path", () => {
  const { root, checkout } = checkoutIn();
  mkdirSync(path.join(root, "real"));
  symlinkSync(path.join(root, "real"), path.join(root, "link"));
  record(checkout, "w", path.join(root, "link", "gone", ".git"));

  assert.deepEqual(otherWorktrees(checkout), [path.join(root, "real", "gone")]);
});

test("a record whose gitdir is missing or empty is refused, naming it", () => {
  const { checkout } = checkoutIn();
  mkdirSync(path.join(checkout, ".git", "worktrees", "w"), { recursive: true });
  const gitdir = path.join(checkout, ".git", "worktrees", "w", "gitdir");

  assert.throws(() => otherWorktrees(checkout), (error: Error) => error instanceof WorktreeError && error.message.startsWith(`cannot read ${gitdir}`));
  writeFileSync(gitdir, "\n");
  assert.throws(() => otherWorktrees(checkout), { name: "Error", message: `${gitdir} is empty` });
});

test("a .git/worktrees that is not a folder is refused", () => {
  const { root, checkout } = checkoutIn();
  mkdirSync(path.join(root, "elsewhere"));
  symlinkSync(path.join(root, "elsewhere"), path.join(checkout, ".git", "worktrees"));

  assert.throws(() => otherWorktrees(checkout), WorktreeError);
});

test("a record that cannot be looked at is refused, naming it", { skip: process.getuid?.() === 0 ? "root reads any folder" : false }, (t) => {
  const { root, checkout } = checkoutIn();
  mkdirSync(path.join(root, "w"));
  record(checkout, "w", path.join(root, "w", ".git"));
  const records = path.join(checkout, ".git", "worktrees");
  // Listable but not searchable: its names can be read, the records themselves cannot.
  chmodSync(records, 0o444);
  t.after(() => chmodSync(records, 0o755));

  assert.throws(() => otherWorktrees(checkout), (error: Error) => error instanceof WorktreeError && error.message.startsWith(`cannot read ${path.join(records, "w")}: `));
});

/**
 * A main working tree `main` with linked worktrees `w` and `o` beside it, made by hand as `git
 * worktree add` makes them, in a fresh temp folder; `w` is the checkout.
 */
function linkedIn(): { root: string; main: string; common: string; checkout: string; other: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "worktrees-")));
  const main = path.join(root, "main");
  const common = path.join(main, ".git");
  mkdirSync(path.join(common, "objects"), { recursive: true });
  writeFileSync(path.join(main, "README"), "");
  for (const name of ["w", "o"]) {
    const worktree = path.join(root, name);
    const admin = path.join(common, "worktrees", name);
    mkdirSync(worktree);
    mkdirSync(admin, { recursive: true });
    writeFileSync(path.join(worktree, ".git"), `gitdir: ${admin}\n`);
    writeFileSync(path.join(admin, "gitdir"), `${path.join(worktree, ".git")}\n`);
    writeFileSync(path.join(admin, "commondir"), "../..\n");
  }
  return { root, main, common, checkout: path.join(root, "w"), other: path.join(root, "o") };
}

test("a plain checkout's layout is its other worktrees alone", () => {
  const { root, checkout } = checkoutIn();
  mkdirSync(path.join(root, "a"));
  record(checkout, "a", path.join(root, "a", ".git"));

  assert.deepEqual(gitLayout(checkout), { otherWorktrees: [path.join(root, "a")] });
});

test("a linked worktree's layout is its common Git folder, main working tree, own admin folder and the other worktrees with theirs", () => {
  const { main, common, checkout, other } = linkedIn();

  assert.deepEqual(gitLayout(checkout), {
    otherWorktrees: [other],
    linked: { commonDir: common, mainWorktree: main, adminDir: path.join(common, "worktrees", "w"), otherAdminDirs: [path.join(common, "worktrees", "o")] },
  });
});

test("a linked worktree's .git file may name its admin folder relative to the worktree, and is found through links", () => {
  const { root, common, checkout } = linkedIn();
  symlinkSync(common, path.join(root, "common-link"));
  writeFileSync(path.join(checkout, ".git"), "gitdir: ../common-link/worktrees/w\n");

  assert.equal(gitLayout(checkout).linked?.adminDir, path.join(common, "worktrees", "w"));
});

for (const [why, spoil, expected] of [
  ["a .git file that names no folder", (l: ReturnType<typeof linkedIn>) => writeFileSync(path.join(l.checkout, ".git"), "elsewhere\n"), /is not "gitdir: <folder>"/],
  ["an admin folder that is not there", (l: ReturnType<typeof linkedIn>) => writeFileSync(path.join(l.checkout, ".git"), `gitdir: ${path.join(l.common, "worktrees", "gone")}\n`), /^cannot read the admin folder/],
  ["a missing commondir", (l: ReturnType<typeof linkedIn>) => rmSync(path.join(l.common, "worktrees", "w", "commondir")), /^cannot read .*commondir/],
  ["an empty commondir", (l: ReturnType<typeof linkedIn>) => writeFileSync(path.join(l.common, "worktrees", "w", "commondir"), "\n"), /commondir is empty$/],
  ["a commondir that names another folder", (l: ReturnType<typeof linkedIn>) => writeFileSync(path.join(l.common, "worktrees", "w", "commondir"), `${l.root}\n`), /is not in .*\/worktrees$/],
  ["a missing gitdir back-link", (l: ReturnType<typeof linkedIn>) => rmSync(path.join(l.common, "worktrees", "w", "gitdir")), /^cannot read .*gitdir/],
  ["a gitdir back-link naming another worktree", (l: ReturnType<typeof linkedIn>) => writeFileSync(path.join(l.common, "worktrees", "w", "gitdir"), `${path.join(l.other, ".git")}\n`), /gitdir names .*, not .*\/w\/\.git$/],
  ["an admin folder of a bare repository", (l: ReturnType<typeof linkedIn>) => {
    const bare = path.join(l.main, "repo.git");
    renameSync(l.common, bare);
    writeFileSync(path.join(l.checkout, ".git"), `gitdir: ${path.join(bare, "worktrees", "w")}\n`);
  }, /a worktree of a bare repository is not supported$/],
  ["another record whose gitdir is missing", (l: ReturnType<typeof linkedIn>) => rmSync(path.join(l.common, "worktrees", "o", "gitdir")), /^cannot read .*\/o\/gitdir/],
  ["a .git that is a link to a file", (l: ReturnType<typeof linkedIn>) => {
    const gitFile = path.join(l.checkout, ".git");
    renameSync(gitFile, path.join(l.root, "git-file"));
    symlinkSync(path.join(l.root, "git-file"), gitFile);
  }, /is neither a folder nor a file$/],
] as const) {
  test(`a linked worktree with ${why} is refused`, () => {
    const l = linkedIn();
    spoil(l);
    assert.throws(() => gitLayout(l.checkout), (error: Error) => error instanceof WorktreeError && expected.test(error.message), String(expected));
  });
}
