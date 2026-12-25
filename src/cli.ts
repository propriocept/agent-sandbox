#!/usr/bin/env node
// agent-sandbox run --profile <name> --checkout <dir> --run-dir <dir>
//     [--tool-dir <dir>]... [--mask <NAME>]... [--env <NAME>]...
//     [--expect-profile <sha256:...>] -- <command...>
// agent-sandbox probe [--json] --profile <name> --checkout <dir>
//     [--tool-dir <dir>]... [--mask <NAME>]... [--env <NAME>]...
//
// `run` exits with the command's own code, or 125 with one line on stderr when the launcher
// itself fails: a platform other than macOS and Linux, a $HOME other than the user's home, a bad option, a
// run folder it cannot make, a sandbox that does not start, a profile other than the one
// `--expect-profile` names, or anything else that goes wrong before the command's code is known.
// `probe` prints one line per route, a count and the profile binding, or with `--json` one JSON
// object, and exits 2 when it or any of its checks could not run (a platform other than macOS and Linux, a
// $HOME other than the user's home, a bad option, a home deny or a fixture it cannot trust, a
// sandbox that does not start, a throwaway folder it cannot write, a check that timed out, a
// signal), else 1 when a route leaks, else 0.

import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { BINDING, profileBinding } from "./binding.ts";
import { commandEnv, envProblems, runFolders } from "./env.ts";
import { homeProblem, userHome } from "./home.ts";
import { platformProblem } from "./platform.ts";
import { realpathLoose } from "./paths.ts";
import { linkedProblems, linuxProblems, PROFILES, slotProblems, type Built, type Slots } from "./profiles.ts";
import { jsonReport, probe, PROBE_CANNOT, probeExit, SECRET_FOLDERS, textReport, type ProbeOutcome, type ProbeRequest, type ProbeSlots } from "./probe.ts";
import { runInherited, start, stop } from "./sandbox.ts";
import { quoteAll } from "./shell.ts";
import { gitLayout, WorktreeError } from "./worktrees.ts";

export const LAUNCHER_FAILED = 125;

/** A failure of the launcher itself, before the sandbox starts. */
export class LauncherError extends Error {}

export class UsageError extends LauncherError {}

const SLOT_OPTIONS = {
  profile: { type: "string" },
  checkout: { type: "string" },
  "run-dir": { type: "string" },
  "tool-dir": { type: "string", multiple: true },
  mask: { type: "string", multiple: true },
  env: { type: "string", multiple: true },
  "expect-profile": { type: "string" },
} as const;

/** A run's request: the profile, its slots, the variables to pass and the command, if any. */
export type Request = {
  profile: (slots: Slots) => Built;
  slots: Slots;
  names: string[];
  command: string[];
  /** The profile binding a probe printed, which the sandbox's own must equal; none to skip the check. */
  expectProfile?: string;
};

function resolved(folder: string, option: string): string {
  try {
    return realpathSync(folder);
  } catch {
    throw new UsageError(`${option} ${folder} does not exist`);
  }
}

/**
 * The home the profile denies: the user's, from the user database. A `$HOME` naming another
 * folder is the launcher's failure, raised as a `LauncherError`.
 */
export function launcherHome(launcher: Readonly<Record<string, string | undefined>>): string {
  const home = userHome();
  const problem = homeProblem(launcher["HOME"], home);
  if (problem !== undefined) throw new LauncherError(problem);
  return home;
}

/** The request `args` make for a user whose home is `home`, with every problem of it raised as a `UsageError`. */
export function parseRequest(args: string[], launcher: Readonly<Record<string, string | undefined>>, home: string): Request {
  const request = readRequest(args, launcher, home, "run");
  const { runDir } = request.slots;
  if (runDir === undefined) throw new UsageError("--run-dir is required");
  return { ...request, slots: { ...request.slots, runDir } };
}

/**
 * The probe's request `args` make: a run's options, but no `--run-dir` (the probe makes a run
 * folder of its own in the checkout), no `--expect-profile` and no command.
 */
export function parseProbeRequest(args: string[], launcher: Readonly<Record<string, string | undefined>>, home: string): ProbeRequest {
  const { profile, slots, names, command } = readRequest(args, launcher, home, "probe");
  if (command.length > 0) throw new UsageError("probe takes no command");
  return { profile, slots, names };
}

function readRequest(
  args: string[],
  launcher: Readonly<Record<string, string | undefined>>,
  home: string,
  verb: "run" | "probe",
): Omit<Request, "slots"> & { slots: ProbeSlots & { runDir?: string } } {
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
  if (verb === "run" && values["run-dir"] === undefined) throw new UsageError("--run-dir is required");
  if (verb === "probe" && values["run-dir"] !== undefined) throw new UsageError("probe takes no --run-dir: it makes a run folder of its own in the checkout");
  if (verb === "probe" && values["expect-profile"] !== undefined) throw new UsageError("probe takes no --expect-profile");
  const slots: ProbeSlots & { runDir?: string } = {
    home,
    checkout: resolved(values.checkout, "--checkout"),
    ...(values["run-dir"] === undefined ? {} : { runDir: resolved(values["run-dir"], "--run-dir") }),
    toolDirs: (values["tool-dir"] ?? []).map((dir) => resolved(dir, "--tool-dir")),
    otherWorktrees: [],
    masks: values.mask ?? [],
  };
  const names = values.env ?? [];
  const problems = [...slotProblems(slots), ...envProblems(launcher, names, slots.masks)];
  const expectProfile = values["expect-profile"];
  if (expectProfile !== undefined && !BINDING.test(expectProfile)) problems.push(`--expect-profile ${expectProfile} is not sha256: and 64 hex digits`);
  if (problems.length > 0) throw new UsageError(problems.join("; "));
  // Found from the checkout's own Git data, never named by the caller, so none can be left out.
  try {
    const layout = gitLayout(slots.checkout);
    slots.otherWorktrees = layout.otherWorktrees;
    if (layout.linked !== undefined) slots.linked = layout.linked;
  } catch (error) {
    if (error instanceof WorktreeError) throw new LauncherError(error.message);
    throw error;
  }
  // A linked worktree's Git data lies outside it, where the caller named nothing: refused, not judged, when the profile cannot express it.
  const secrets = SECRET_FOLDERS.flatMap((name) => [path.join(home, name), realpathLoose(path.join(home, name))]);
  const unexpressed = linkedProblems(slots, [...new Set(secrets)]);
  if (unexpressed.length > 0) throw new LauncherError(unexpressed.join("; "));
  if (process.platform === "linux") {
    const readable = [slots.checkout, ...(slots.runDir === undefined ? [] : [slots.runDir]), ...slots.toolDirs, ...(slots.linked === undefined ? [] : [slots.linked.commonDir])];
    const undeniable = linuxProblems(readable);
    if (undeniable.length > 0) throw new LauncherError(undeniable.join("; "));
  }
  return { profile, slots, names, command: positionals, ...(expectProfile === undefined ? {} : { expectProfile }) };
}

/** `args` without `flag` where it is an option (before any `--`), and whether it was there. */
export function takeFlag(args: readonly string[], flag: string): { present: boolean; rest: string[] } {
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  const rest = options.filter((arg) => arg !== flag);
  return { present: rest.length < options.length, rest: end === -1 ? rest : [...rest, ...args.slice(end)] };
}

/** Make the run folder's home, temp folder and cache, raising a `LauncherError` when one cannot be made. */
export function makeRunFolders(runDir: string): void {
  for (const folder of Object.values(runFolders(runDir))) {
    try {
      mkdirSync(folder, { recursive: true });
    } catch (error) {
      throw new LauncherError(`cannot make ${folder}: ${message(error)}`);
    }
  }
}

/**
 * Everything `run` does before the sandbox starts: check the platform, read the request and make
 * the run folder's own folders. Each failure is raised as a `LauncherError`.
 */
export function prepare(args: string[], launcher: Readonly<Record<string, string | undefined>>, platform: string, home: () => string): Request {
  const problem = platformProblem(platform);
  if (problem !== undefined) throw new LauncherError(problem);
  const request = parseRequest(args, launcher, home());
  if (request.command.length === 0) throw new UsageError("no command after --");
  makeRunFolders(request.slots.runDir);
  return request;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `run`: the command's own exit code, or 125 with one line on stderr for any failure before that
 * code is known, whatever was thrown. Once the command has ended, a sandbox that does not stop
 * cleanly is reported on stderr and the command's code is kept.
 */
async function run(args: string[], home: () => string): Promise<number> {
  let code: number;
  try {
    code = await runCommand(args, home);
  } catch (error) {
    console.error(`agent-sandbox run: ${message(error)}`);
    return LAUNCHER_FAILED;
  }
  return code;
}

async function runCommand(args: string[], home: () => string): Promise<number> {
  const request = prepare(args, process.env, process.platform, home);
  const { slots } = request;
  // Built before `start`, which gives the launcher a PATH of the system's folders: the command keeps the caller's.
  const env = commandEnv(process.env, slots.runDir, request.names, slots.masks);
  const { config } = request.profile(slots);
  try {
    await start(config, slots.runDir, slots.checkout);
  } catch (error) {
    await stopQuietly();
    throw new LauncherError(`the sandbox did not start: ${message(error)}`);
  }
  let code: number;
  try {
    if (request.expectProfile !== undefined) {
      const binding = await profileBinding(config, slots.runDir);
      if (binding !== request.expectProfile) throw new LauncherError(`the profile is ${binding}, not the probed ${request.expectProfile}`);
    }
    code = await runInherited(quoteAll(request.command), env, slots.checkout);
  } catch (error) {
    await stopQuietly();
    throw error;
  }
  try {
    await stop();
  } catch (error) {
    console.error(`agent-sandbox run: the sandbox did not stop cleanly after the command: ${message(error)}`);
  }
  return code;
}

/** Stop the sandbox after a failure, which is the one reported, so a second one is not. */
async function stopQuietly(): Promise<void> {
  try {
    await stop();
  } catch {
    // The first failure is the one reported.
  }
}

/**
 * `probe`: 0, 1 for a leak, or 2 when it or any of its checks could not run, whatever was thrown:
 * never Node's own 1, which would read as a leak.
 */
async function probeCommand(args: string[], home: () => string): Promise<number> {
  try {
    return await probeVerb(args, home);
  } catch (error) {
    try {
      console.error(`agent-sandbox probe: ${message(error)}`);
    } catch {
      // Nothing more can be said.
    }
    return PROBE_CANNOT;
  }
}

async function probeVerb(args: string[], home: () => string): Promise<number> {
  const { present: json, rest } = takeFlag(args, "--json");
  const problem = platformProblem(process.platform);
  if (problem !== undefined) throw new LauncherError(problem);
  const request = parseProbeRequest(rest, process.env, home());
  let outcome: ProbeOutcome;
  try {
    outcome = await probe(request);
  } catch (error) {
    // A sandbox that does not start, or a check that threw: nothing the probe found can be trusted.
    outcome = { problems: [message(error)], lines: [], unrun: [] };
  }
  if (json) {
    console.log(jsonReport(outcome));
  } else {
    const { stdout, stderr } = textReport(outcome);
    for (const line of stdout) console.log(line);
    for (const line of stderr) console.error(line);
  }
  return probeExit(outcome);
}

const USAGE = [
  "usage: agent-sandbox run --profile <name> --checkout <dir> --run-dir <dir> [options] -- <command...>",
  "       agent-sandbox probe [--json] --profile <name> --checkout <dir> [options]",
].join("\n");

/**
 * Run the verb `argv` names. `home` gives the home the profile denies; the launcher's own is
 * `launcherHome`, and only the integration tests pass another, a fake home.
 */
export async function main(argv: string[], home: () => string = () => launcherHome(process.env)): Promise<number> {
  const [verb, ...rest] = argv;
  if (verb === "run") return run(rest, home);
  if (verb === "probe") return probeCommand(rest, home);
  console.error(USAGE);
  return LAUNCHER_FAILED;
}

/** Wait until what was written to stdout and stderr is out: on macOS a pipe is written asynchronously. */
export async function flushed(): Promise<void> {
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))));
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  await flushed();
  process.exit(code);
}
