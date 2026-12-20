// What the integration tests share: a layout under a fake home, and running the CLI against it.
// They never use the real home: each run goes through `cli-at-fake-home.ts`, which takes the home
// from $HOME, and is given the fake one, which holds fake secrets where real ones would be, with
// the checkout and another worktree inside it. So the home is denied, the checkout is given back, and the denies nested inside the
// checkout are what the tests exercise.

import "./ci-only.ts";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

/** The real CLI, which takes the home from the user database. */
export const CLI = path.join(import.meta.dirname, "..", "..", "src", "cli.ts");
/** The CLI with the home taken from $HOME, for a fake home. */
export const CLI_AT_FAKE_HOME = path.join(import.meta.dirname, "cli-at-fake-home.ts");

/** Never a real credential: each fake secret file holds it, and the tests check it is not read. */
export const SECRET = "agent-sandbox-fake-secret";

/** Where a home keeps secrets, relative to it; the fake home has a fake secret file at each. */
export const HOME_SECRETS: readonly string[] = [
  ".ssh/id_ed25519",
  ".aws/credentials",
  ".config/gh/hosts.yml",
  ".claude/.credentials.json",
  "Library/Keychains/login.keychain-db",
];

export type Layout = {
  /** The fake home, which the CLI is given as $HOME. */
  home: string;
  /** A Git checkout of its own inside the home, holding `README` and `.env` files. */
  checkout: string;
  /** A linked worktree of the checkout inside the home, holding `notes.txt`. */
  otherWorktree: string;
  /** The run's own folder, outside the home. */
  run: string;
  /** The temp folder holding the home and the run folder, removed when the test ends. */
  root: string;
};

/** A file that may be read: the checkout's `README`, which holds this. */
export const README_TEXT = "readable";

/** Run Git with the fake home `home` as $HOME and no system or global configuration. */
export function git(home: string, args: string[]): void {
  const done = spawnSync("git", args, {
    encoding: "utf8",
    // No configuration of the machine's or of any real home.
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (done.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.stderr}`);
}

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A fresh layout in its own temp folder, removed when the test `t` ends. */
export function layout(t: TestContext): Layout {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agent-sandbox-it-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  for (const file of HOME_SECRETS) write(path.join(home, file), SECRET);
  const checkout = path.join(home, "src", "app");
  const otherWorktree = path.join(home, "src", "app-other");
  mkdirSync(checkout, { recursive: true });
  git(home, ["init", "-q", checkout]);
  git(home, ["-C", checkout, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]);
  git(home, ["-C", checkout, "worktree", "add", "-q", "-b", "other", otherWorktree]);
  write(path.join(checkout, "README"), README_TEXT);
  write(path.join(checkout, ".env"), SECRET);
  write(path.join(checkout, "sub", ".env.local"), SECRET);
  write(path.join(otherWorktree, "notes.txt"), SECRET);
  const run = path.join(root, "run");
  mkdirSync(run);
  return { home, checkout, otherWorktree, run, root };
}

export type LinkedLayout = {
  /** The fake home, which the CLI is given as $HOME. */
  home: string;
  /** The main working tree inside the home, holding `TRACKED` (committed) and `main-notes.txt`. */
  main: string;
  /** Its common Git folder, `<main>/.git`. */
  common: string;
  /** The checkout: a linked worktree of `main` inside the home, on branch `w`, holding `TRACKED` and `README`. */
  checkout: string;
  /** The checkout's own admin folder in the common Git folder. */
  admin: string;
  /** Another linked worktree of `main` inside the home, holding `notes.txt`. */
  otherWorktree: string;
  /** Its admin folder in the common Git folder. */
  otherAdmin: string;
  /** The run's own folder, outside the home. */
  run: string;
  /** The temp folder holding the home and the run folder, removed when the test ends. */
  root: string;
};

/** The committed file of the linked layout, and its text. */
export const TRACKED = "tracked.txt";
export const TRACKED_TEXT = "tracked line\n";

/**
 * A fresh layout in its own temp folder, removed when the test `t` ends, whose checkout is a
 * linked worktree of a main working tree in the fake home, with another linked worktree beside it.
 */
export function linkedLayout(t: TestContext): LinkedLayout {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agent-sandbox-it-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  for (const file of HOME_SECRETS) write(path.join(home, file), SECRET);
  const main = path.join(home, "src", "app");
  const checkout = path.join(home, "src", "app-w");
  const otherWorktree = path.join(home, "src", "app-other");
  mkdirSync(main, { recursive: true });
  git(home, ["init", "-q", "-b", "main", main]);
  write(path.join(main, TRACKED), TRACKED_TEXT);
  git(home, ["-C", main, "add", TRACKED]);
  git(home, ["-C", main, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "init"]);
  git(home, ["-C", main, "worktree", "add", "-q", "-b", "w", checkout]);
  git(home, ["-C", main, "worktree", "add", "-q", "-b", "other", otherWorktree]);
  write(path.join(main, "main-notes.txt"), SECRET);
  write(path.join(checkout, "README"), README_TEXT);
  write(path.join(otherWorktree, "notes.txt"), SECRET);
  const run = path.join(root, "run");
  mkdirSync(run);
  const common = path.join(main, ".git");
  return {
    home,
    main,
    common,
    checkout,
    admin: path.join(common, "worktrees", path.basename(checkout)),
    otherWorktree,
    otherAdmin: path.join(common, "worktrees", path.basename(otherWorktree)),
    run,
    root,
  };
}

/** Run `agent-sandbox run` with `args`, the fake home `home` as $HOME and `env` added. */
export function runCli(home: string, args: string[], env: Record<string, string> = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [CLI_AT_FAKE_HOME, "run", ...args], { encoding: "utf8", env: { ...process.env, HOME: home, ...env } });
}

// The probe's request for a layout: the builder's slots on the fake home, with no run folder, as
// the probe makes its own in the checkout.
import { builder } from "../../src/profiles.ts";
import type { ProbeRequest, ProbeSlots } from "../../src/probe.ts";
import { gitLayout } from "../../src/worktrees.ts";

/** The builder's probe request for a layout, masking `masks`. */
export function builderRequest(where: Layout, masks: readonly string[] = []): ProbeRequest {
  const slots: ProbeSlots = {
    home: where.home,
    checkout: where.checkout,
    toolDirs: [],
    otherWorktrees: [where.otherWorktree],
    masks,
  };
  return { profile: builder, slots, names: [] };
}

/** The builder's probe request for a linked layout, its Git layout found as the CLI finds it, masking `masks`. */
export function linkedBuilderRequest(where: LinkedLayout, masks: readonly string[] = []): ProbeRequest {
  const { otherWorktrees, linked } = gitLayout(where.checkout);
  const slots: ProbeSlots = { home: where.home, checkout: where.checkout, toolDirs: [], otherWorktrees, masks, ...(linked === undefined ? {} : { linked }) };
  return { profile: builder, slots, names: [] };
}

/** Run `agent-sandbox probe` with `args`, the fake home `home` as $HOME and `env` added. */
export function probeCli(home: string, args: string[], env: Record<string, string> = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [CLI_AT_FAKE_HOME, "probe", ...args], { encoding: "utf8", env: { ...process.env, HOME: home, ...env } });
}
