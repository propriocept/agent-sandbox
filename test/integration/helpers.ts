// A temporary checkout with a second worktree and a run folder, for the integration tests.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { builder, type Slots } from "../../src/profiles.ts";
import type { ProbeRequest } from "../../src/probe.ts";

export const CLI = path.join(import.meta.dirname, "..", "..", "src", "cli.ts");

function git(...args: string[]): void {
  const done = spawnSync("git", args, { encoding: "utf8" });
  if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
}

export type Layout = { root: string; checkout: string; other: string; runDir: string };

/** A checkout with one commit, a second worktree holding a file, and an empty run folder. */
export function layout(): Layout {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agent-sandbox-")));
  const checkout = path.join(root, "app");
  const other = path.join(root, "app-other");
  const runDir = path.join(root, "run");
  git("init", "-q", checkout);
  git("-C", checkout, "-c", "user.name=t", "-c", "user.email=t@invalid", "commit", "-q", "--allow-empty", "-m", "start");
  git("-C", checkout, "worktree", "add", "-q", other);
  writeFileSync(path.join(other, "notes.txt"), "notes\n");
  mkdirSync(runDir);
  return { root, checkout, other, runDir };
}

/** The builder's probe request for a layout, masking `masks`. */
export function builderRequest(where: Layout, masks: readonly string[] = []): ProbeRequest {
  const slots: Slots = {
    home: realpathSync(homedir()),
    checkout: where.checkout,
    runDir: where.runDir,
    toolDirs: [],
    otherWorktrees: [where.other],
    masks,
  };
  return { profile: builder, slots, names: [] };
}
