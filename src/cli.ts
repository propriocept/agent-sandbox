#!/usr/bin/env node
// agent-sandbox run --profile <name> --checkout <dir> --run-dir <dir>
//     [--tool-dir <dir>]... [--other-worktree <dir>]... [--mask <NAME>]... [--env <NAME>]...
//     -- <command...>
//
// `run` exits with the command's own code, or 125 with one line on stderr when the launcher
// itself fails: a platform other than macOS, a bad option, a run folder it cannot make, or a
// sandbox that does not start.

import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { commandEnv, envProblems, runFolders } from "./env.ts";
import { platformProblem } from "./platform.ts";
import { PROFILES, slotProblems, type Built, type Slots } from "./profiles.ts";
import { runInherited, start, stop } from "./sandbox.ts";
import { quoteAll } from "./shell.ts";

export const LAUNCHER_FAILED = 125;

/** A failure of the launcher itself, before the sandbox starts. */
export class LauncherError extends Error {}

export class UsageError extends LauncherError {}

const SLOT_OPTIONS = {
  profile: { type: "string" },
  checkout: { type: "string" },
  "run-dir": { type: "string" },
  "tool-dir": { type: "string", multiple: true },
  "other-worktree": { type: "string", multiple: true },
  mask: { type: "string", multiple: true },
  env: { type: "string", multiple: true },
} as const;

/** A run's request: the profile, its slots, the variables to pass and the command, if any. */
export type Request = {
  profile: (slots: Slots) => Built;
  slots: Slots;
  names: string[];
  command: string[];
};

function resolved(folder: string, option: string): string {
  try {
    return realpathSync(folder);
  } catch {
    throw new UsageError(`${option} ${folder} does not exist`);
  }
}

/** The request `args` make, with every problem of it raised as a `UsageError`. */
export function parseRequest(args: string[], launcher: Readonly<Record<string, string | undefined>>): Request {
  let parsed;
  try {
    parsed = parseArgs({ args, options: SLOT_OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  const name = values.profile;
  if (name === undefined) throw new UsageError("--profile is required");
  const profile = PROFILES[name];
  if (profile === undefined) throw new UsageError(`no profile ${name}; there is ${Object.keys(PROFILES).join(", ")}`);
  if (values.checkout === undefined) throw new UsageError("--checkout is required");
  if (values["run-dir"] === undefined) throw new UsageError("--run-dir is required");
  const slots: Slots = {
    home: realpathSync(homedir()),
    checkout: resolved(values.checkout, "--checkout"),
    runDir: resolved(values["run-dir"], "--run-dir"),
    toolDirs: (values["tool-dir"] ?? []).map((dir) => resolved(dir, "--tool-dir")),
    otherWorktrees: (values["other-worktree"] ?? []).map((dir) => resolved(dir, "--other-worktree")),
    masks: values.mask ?? [],
  };
  const names = values.env ?? [];
  const problems = [...slotProblems(slots), ...envProblems(launcher, names, slots.masks)];
  if (problems.length > 0) throw new UsageError(problems.join("; "));
  return { profile, slots, names, command: positionals };
}

/** Make the run folder's home, temp folder and cache, raising a `LauncherError` when one cannot be made. */
export function makeRunFolders(runDir: string): void {
  for (const folder of Object.values(runFolders(runDir))) {
    try {
      mkdirSync(folder, { recursive: true });
    } catch (error) {
      throw new LauncherError(`cannot make ${folder}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Everything `run` does before the sandbox starts: check the platform, read the request and make
 * the run folder's own folders. Each failure is raised as a `LauncherError`.
 */
export function prepare(args: string[], launcher: Readonly<Record<string, string | undefined>>, platform: string): Request {
  const problem = platformProblem(platform);
  if (problem !== undefined) throw new LauncherError(problem);
  const request = parseRequest(args, launcher);
  if (request.command.length === 0) throw new UsageError("no command after --");
  makeRunFolders(request.slots.runDir);
  return request;
}

async function run(args: string[]): Promise<number> {
  let request: Request;
  try {
    request = prepare(args, process.env, process.platform);
  } catch (error) {
    if (!(error instanceof LauncherError)) throw error;
    console.error(`agent-sandbox run: ${error.message}`);
    return LAUNCHER_FAILED;
  }
  const { slots } = request;
  const env = commandEnv(process.env, slots.runDir, request.names, slots.masks);
  try {
    await start(request.profile(slots).config, runFolders(slots.runDir).tmp);
  } catch (error) {
    console.error(`agent-sandbox run: the sandbox did not start: ${error instanceof Error ? error.message : String(error)}`);
    return LAUNCHER_FAILED;
  }
  try {
    return await runInherited(quoteAll(request.command), env, slots.checkout);
  } catch (error) {
    console.error(`agent-sandbox run: ${error instanceof Error ? error.message : String(error)}`);
    return LAUNCHER_FAILED;
  } finally {
    await stop();
  }
}

const USAGE = "usage: agent-sandbox run --profile <name> --checkout <dir> --run-dir <dir> [options] -- <command...>";

export async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv;
  if (verb === "run") return run(rest);
  console.error(USAGE);
  return LAUNCHER_FAILED;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
