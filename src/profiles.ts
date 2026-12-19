// Named profiles, each turning a few slots (the checkout, the run's own folder, the folders of
// the programs it runs, ...) into a sandbox-runtime configuration, built in memory. No settings
// file is ever written, so nothing the confined command writes can widen a later run. An option
// can only fill a slot a profile has: none adds a host, a write path or a read path of its own.

import { statSync } from "node:fs";
import path from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { GITHUB_READ_HOSTS, githubReadOnly, type Decision } from "./filter.ts";

/** The model's API: the one host a masked credential is sent to. */
export const MODEL_API = "api.anthropic.com";
export const PYPI_HOSTS: readonly string[] = ["pypi.org", "files.pythonhosted.org"];

/** What a run fills in. Every path is absolute with links resolved. */
export type Slots = {
  home: string;
  checkout: string;
  runDir: string;
  toolDirs: readonly string[];
  /** The checkout's linked worktrees, which the launcher finds in `<checkout>/.git/worktrees`. */
  otherWorktrees: readonly string[];
  /** Variables seen inside as a placeholder; the proxy puts the value back only for the model API. */
  masks: readonly string[];
};

export type Built = { config: SandboxRuntimeConfig; decisions: Decision[] };

/**
 * The builder: an agent that must not push or edit files outside its own domain. It reads and
 * writes its checkout and the run's folder, reads its programs' folders and nothing else of the
 * home, never writes the checkout's Git directory, and reaches the model API, PyPI and GitHub,
 * where it may only read.
 */
export function builder(slots: Slots): Built {
  const { checkout, runDir } = slots;
  const gitDir = path.join(checkout, ".git");
  const { filter, decisions } = githubReadOnly();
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
        path.join(gitDir, "worktrees"),
        // Anywhere, not only in the checkout: a folder of the checkout holding a .env can be moved
        // to any folder the command may write, and the file, keeping its name, must stay denied
        // there. A glob based at / also leaves the profile the same wherever the run folder is.
        "/**/.env",
        "/**/.env.*",
      ],
      allowRead: [checkout, runDir, ...slots.toolDirs],
      allowWrite: [checkout, runDir],
      denyWrite: [gitDir],
    },
  };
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
    // A linked worktree's `.git` is a file naming Git data elsewhere, which denyWrite would not cover.
    if (!isFolder(git)) problems.push(`--checkout ${slots.checkout} has no .git folder of its own`);
  }
  return problems;
}
