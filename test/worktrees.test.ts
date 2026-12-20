import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { otherWorktrees, WorktreeError } from "../src/worktrees.ts";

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
