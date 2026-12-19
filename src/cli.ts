#!/usr/bin/env node
// agent-sandbox run --profile <name> --checkout <dir> --run-dir <dir>
//     [--tool-dir <dir>]... [--other-worktree <dir>]... [--mask <NAME>]... [--env <NAME>]...
//     -- <command...>
// agent-sandbox probe [--json] <the same options, no command>
// agent-sandbox scan --transcripts <dir> --allowed <dir>...
//
// `run` exits with the command's own code, or 125 with one line on stderr when the launcher
// itself fails: a bad option, or a sandbox that does not start. `probe` prints one line per route
// and a count, or with `--json` one JSON object, and exits 2 when it or any of its checks could
// not run (a bad option, a configuration it cannot trust, a sandbox that does not start, a run
// folder it cannot write, a check that timed out), else 1 when a route leaks, else 0. `scan`
// prints its report as JSON and exits 0 when it found nothing, 1 when it found a violation, and 2
// when it cannot scan (a bad option, a transcript folder that does not exist).

import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { commandEnv, envProblems, runFolders } from "./env.ts";
import { PROFILES, slotProblems, type Built, type Slots } from "./profiles.ts";
import { jsonReport, probe, PROBE_CANNOT, probeExit, textReport, type ProbeOutcome } from "./probe.ts";
import { runInherited, start, stop } from "./sandbox.ts";
import { scanTranscripts } from "./scan.ts";
import { quoteAll } from "./shell.ts";

export const LAUNCHER_FAILED = 125;

export class UsageError extends Error {}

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

/** `args` without `flag` where it is an option (before any `--`), and whether it was there. */
export function takeFlag(args: readonly string[], flag: string): { present: boolean; rest: string[] } {
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  const rest = options.filter((arg) => arg !== flag);
  return { present: rest.length < options.length, rest: end === -1 ? rest : [...rest, ...args.slice(end)] };
}

/** Make the run folder's home, temp folder and cache. */
export function makeRunFolders(runDir: string): void {
  for (const folder of Object.values(runFolders(runDir))) mkdirSync(folder, { recursive: true });
}

async function run(args: string[]): Promise<number> {
  let request: Request;
  try {
    request = parseRequest(args, process.env);
    if (request.command.length === 0) throw new UsageError("no command after --");
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`agent-sandbox run: ${error.message}`);
    return LAUNCHER_FAILED;
  }
  const { slots } = request;
  makeRunFolders(slots.runDir);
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

async function probeCommand(args: string[]): Promise<number> {
  const { present: json, rest } = takeFlag(args, "--json");
  let request: Request;
  try {
    request = parseRequest(rest, process.env);
    if (request.command.length > 0) throw new UsageError("probe takes no command");
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`agent-sandbox probe: ${error.message}`);
    return PROBE_CANNOT;
  }
  let outcome: ProbeOutcome;
  try {
    outcome = await probe(request);
  } catch (error) {
    // A sandbox that does not start, or a check that threw: nothing the probe found can be trusted.
    outcome = { problems: [error instanceof Error ? error.message : String(error)], lines: [], unrun: [] };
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

/** The scan's exit code and what it prints: the report on stdout, or a problem on stderr. */
export function scanCommand(args: string[]): { code: number; stdout: string; stderr: string } {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { transcripts: { type: "string" }, allowed: { type: "string", multiple: true } }, strict: true }));
  } catch (error) {
    return { code: PROBE_CANNOT, stdout: "", stderr: `agent-sandbox scan: ${error instanceof Error ? error.message : String(error)}` };
  }
  const folder = values.transcripts;
  if (folder === undefined) return { code: PROBE_CANNOT, stdout: "", stderr: "agent-sandbox scan: --transcripts is required" };
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    return { code: PROBE_CANNOT, stdout: "", stderr: `agent-sandbox scan: --transcripts ${folder} is not a folder` };
  }
  const report = scanTranscripts(folder, values.allowed ?? []);
  return { code: report.ok ? 0 : 1, stdout: JSON.stringify(report, null, 2), stderr: "" };
}

const USAGE = [
  "usage: agent-sandbox run --profile <name> --checkout <dir> --run-dir <dir> [options] -- <command...>",
  "       agent-sandbox probe [--json] --profile <name> --checkout <dir> --run-dir <dir> [options]",
  "       agent-sandbox scan --transcripts <dir> --allowed <dir>...",
].join("\n");

export async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv;
  if (verb === "run") return run(rest);
  if (verb === "probe") return probeCommand(rest);
  if (verb === "scan") {
    const { code, stdout, stderr } = scanCommand(rest);
    if (stdout !== "") console.log(stdout);
    if (stderr !== "") console.error(stderr);
    return code;
  }
  console.error(USAGE);
  return LAUNCHER_FAILED;
}

/** Wait until what was written to stdout and stderr is out: on macOS a pipe is written asynchronously. */
async function flushed(): Promise<void> {
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))));
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  await flushed();
  process.exit(code);
}
