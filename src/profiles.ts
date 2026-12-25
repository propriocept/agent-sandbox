// Named profiles, each turning a few slots (the checkout, the run's own folder, the folders of
// the programs it runs, ...) into a sandbox-runtime configuration, built in memory. No settings
// file is ever written, so nothing the confined command writes can widen a later run. An option
// can only fill a slot a profile has: none adds a host, a write path or a read path of its own.

import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { GITHUB_READ_HOSTS, githubReadOnly, type Decision } from "./filter.ts";
import { isInside } from "./paths.ts";
import { thisPlatform, type Platform } from "./platform.ts";
import type { Linked } from "./worktrees.ts";

/** The model's API: the one host a masked credential is sent to. */
export const MODEL_API = "api.anthropic.com";
export const PYPI_HOSTS: readonly string[] = ["pypi.org", "files.pythonhosted.org"];

/** What a run fills in. Every path is absolute with links resolved. */
export type Slots = {
  home: string;
  checkout: string;
  runDir: string;
  toolDirs: readonly string[];
  /**
   * The checkout's other worktrees, which the launcher finds in its Git data: a plain checkout's
   * in `<checkout>/.git/worktrees`, a linked worktree's in its common Git folder's.
   */
  otherWorktrees: readonly string[];
  /** For a checkout that is a linked worktree, its common Git folder, main working tree and admin folders; none for a plain one. */
  linked?: Linked;
  /** Variables seen inside as a placeholder; the proxy puts the value back only for the model API. */
  masks: readonly string[];
};

/**
 * The programs the runtime's Linux backend runs outside the sandbox, by path, so that no `PATH`
 * can swap one: bubblewrap itself, the relays to its proxy and the search for its own write denies.
 */
export const LINUX_PROGRAMS = { bwrap: "/usr/bin/bwrap", socat: "/usr/bin/socat", rg: "/usr/bin/rg" } as const;

/** The names of the files denied wherever they are. */
const DOTENV_GLOBS: readonly string[] = [".env", ".env.*"];

/**
 * The denies of `.env` files by name. On macOS anywhere, not only in the checkout: a folder of the
 * checkout holding a .env can be moved to any folder the command may write, and the file, keeping
 * its name, must stay denied there. A glob based at / also leaves the profile the same wherever the
 * run folder is.
 *
 * On Linux the runtime skips a glob with a wildcard in its first component, which would deny
 * nothing, and expands the others to the files that exist when the command is wrapped (its README,
 * "Linux"). So there is one per folder given back to be read. Each found file is a mount over that
 * file, which moves with a folder above it.
 */
function dotenvDenies(platform: Platform, folders: readonly string[]): string[] {
  const bases = platform === "linux" ? folders : [""];
  return bases.flatMap((base) => DOTENV_GLOBS.map((name) => `${base}/**/${name}`));
}

export type Built = { config: SandboxRuntimeConfig; decisions: Decision[] };

/**
 * The builder: an agent that must not push or edit files outside its own domain. It reads and
 * writes its checkout and the run's folder, reads its programs' folders and nothing else of the
 * home, never writes the checkout's Git data, and reaches the model API, PyPI and GitHub, where it
 * may only read.
 *
 * A linked worktree's Git data lies outside it, in the common Git folder `<main>/.git`: the
 * builder reads that folder and never writes it, and reads nothing else of the main working tree,
 * of another worktree or of another worktree's admin folder. The runtime emits the read denies,
 * then the read allows, then again each literal deny strictly inside a literal allow
 * (`generateReadRules`, `lateReadDenyFilters` in `dist/sandbox/macos-sandbox-utils.js`): so the
 * main working tree is denied, its `.git` given back, and the other admin folders inside it
 * denied again. `linkedProblems` refuses the layouts that order cannot express.
 */
export function builder(slots: Slots, platform: Platform = thisPlatform()): Built {
  const { checkout, runDir, linked } = slots;
  const gitDir = path.join(checkout, ".git");
  const { filter, decisions } = githubReadOnly();
  const readable = [checkout, runDir, ...slots.toolDirs, ...(linked === undefined ? [] : [linked.commonDir])];
  const config: SandboxRuntimeConfig = {
    network: {
      allowedDomains: [MODEL_API, ...PYPI_HOSTS, ...GITHUB_READ_HOSTS],
      deniedDomains: [],
      // No tunnel the filter cannot see into, so no SSH through the proxy.
      refuseOpaqueTunnels: true,
      // A request whose Host, TLS server name or authority names another host than the one it is
      // sent to gets 421, so an allowed host on a shared CDN cannot front for another site.
      requireHostMatch: true,
      // Needed for masking, and for the filter to see the paths of HTTPS requests.
      tlsTerminate: {},
      filterRequest: filter,
    },
    filesystem: {
      denyRead: [
        slots.home,
        ...slots.otherWorktrees,
        // A plain checkout's records of its worktrees; a linked one's main working tree and the
        // other worktrees' admin folders.
        ...(linked === undefined ? [path.join(gitDir, "worktrees")] : [linked.mainWorktree, ...linked.otherAdminDirs]),
        ...dotenvDenies(platform, readable),
      ],
      allowRead: readable,
      allowWrite: [checkout, runDir],
      // A linked worktree's `.git` file names its Git data: rewritten, it would point Git outside
      // the sandbox at hooks and configuration the command wrote.
      denyWrite: linked === undefined ? [gitDir] : [gitDir, linked.commonDir],
    },
  };
  if (platform === "linux") {
    config.bwrapPath = LINUX_PROGRAMS.bwrap;
    config.socatPath = LINUX_PROGRAMS.socat;
    config.ripgrep = { command: LINUX_PROGRAMS.rg };
  }
  config.credentials = {
    envVars: [
      // The runtime builds the command's JAVA_TOOL_OPTIONS (its proxy agent, so Java tools use the
      // proxy) on top of the launcher's own value. Denied, the launcher's value is left out and
      // only the runtime's settings go in, so nothing of the launcher's environment gets in by it.
      { name: "JAVA_TOOL_OPTIONS", mode: "deny" as const },
      ...slots.masks.map((name) => ({ name, mode: "mask" as const, injectHosts: [MODEL_API] })),
    ],
  };
  return { config, decisions };
}

export const PROFILES: Readonly<Record<string, (slots: Slots) => Built>> = { builder };

/** Whether `folder` is `/`, the home or a folder above it. */
export function homeOrAbove(folder: string, home: string): boolean {
  return folder === path.sep || folder === home || home.startsWith(folder.replace(/\/+$/, "") + path.sep);
}

/** Whether `file` is a folder, following links; false when it cannot be read. */
export function isFolder(file: string): boolean {
  try {
    return statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

/** Why these slots cannot be used; empty when they can. */
export function slotProblems(slots: Omit<Slots, "runDir"> & { runDir?: string }): string[] {
  const problems: string[] = [];
  const named: Array<[string, string]> = [
    ["--checkout", slots.checkout],
    ...(slots.runDir === undefined ? [] : [["--run-dir", slots.runDir] as [string, string]]),
    ...slots.toolDirs.map((dir): [string, string] => ["--tool-dir", dir]),
  ];
  for (const [option, folder] of named) {
    if (homeOrAbove(folder, slots.home)) problems.push(`${option} ${folder} is the home, a folder above it or /`);
    else if (!isFolder(folder)) problems.push(`${option} ${folder} is not a folder`);
  }
  if (!problems.some((p) => p.startsWith("--checkout"))) {
    const git = path.join(slots.checkout, ".git");
    // A linked worktree's `.git` is a file naming Git data elsewhere, which the launcher reads (`gitLayout`).
    if (!isFolder(git) && !isFile(git)) problems.push(`--checkout ${slots.checkout} has no .git folder or file`);
  }
  return problems;
}

/**
 * Why Linux cannot deny the `.env` files of these folders; empty when it can. There the denies are
 * globs that start with the folder's own path, so a `*`, `?`, `[` or `]` in it would be read as a pattern
 * and the deny would match other files, or none.
 */
export function linuxProblems(folders: readonly string[]): string[] {
  return folders.filter((folder) => /[*?[\]]/.test(folder)).map((folder) => `${folder} has a character of a glob in its path, so its .env files cannot be denied on Linux`);
}

/** Whether `file` is a regular file, not following a link; false when it cannot be read. */
function isFile(file: string): boolean {
  try {
    return lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

/** Whether `a` and `b` are the same folder or one lies inside the other. */
function overlap(a: string, b: string): boolean {
  return isInside(a, b) || isInside(b, a);
}

/**
 * Why a linked worktree's layout cannot be expressed by the builder's profile; empty when it can.
 * Every path is absolute with links resolved. The common Git folder is given back to be read, so
 * it must not be or lie above the home, or lie in, be or hold one of the home's secret folders.
 * The main working tree is denied, its `.git` given back after: the runtime re-emits a deny after
 * the allows only when it lies strictly inside an allowed folder, and that late deny would take
 * the common Git folder back too; an allowed folder equal to it would open it whole. So the
 * main working tree must not be the home or above it, and no folder the command reads (the
 * checkout, the run folder, a tool folder) may be it or lie above it. The checkout must not lie
 * in or hold the common Git folder, which it would then write.
 */
export function linkedProblems(slots: Omit<Slots, "runDir"> & { runDir?: string }, secretFolders: readonly string[]): string[] {
  const { linked, home, checkout } = slots;
  if (linked === undefined) return [];
  const { commonDir, mainWorktree } = linked;
  const problems: string[] = [];
  if (homeOrAbove(commonDir, home)) problems.push(`the common Git folder ${commonDir} is the home, a folder above it or /`);
  for (const secret of secretFolders) {
    if (overlap(commonDir, secret)) problems.push(`the common Git folder ${commonDir} reaches the home's secret folder ${secret}`);
  }
  if (homeOrAbove(mainWorktree, home)) problems.push(`the main working tree ${mainWorktree} is the home, a folder above it or /`);
  const reading: Array<[string, string]> = [
    ["--checkout", checkout],
    ...(slots.runDir === undefined ? [] : [["--run-dir", slots.runDir] as [string, string]]),
    ...slots.toolDirs.map((dir): [string, string] => ["--tool-dir", dir]),
  ];
  for (const [option, folder] of reading) {
    if (isInside(mainWorktree, folder)) problems.push(`${option} ${folder} is or holds the main working tree ${mainWorktree}`);
  }
  if (overlap(checkout, commonDir)) problems.push(`--checkout ${checkout} overlaps the common Git folder ${commonDir}`);
  return problems;
}
