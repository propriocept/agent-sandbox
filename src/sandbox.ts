// Starting the sandbox runtime in this process and running commands through it. The library's
// `SandboxManager` is one per process: `start` once, run any number of commands, then `stop`.

import { spawn } from "node:child_process";
import { constants } from "node:os";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

export type Result = { code: number; stdout: string; stderr: string };

/** The working folder this process had before `start`, which `stop` goes back to. */
let startedFrom: string | undefined;

/**
 * The launcher's own PATH while the sandbox is up: the system's folders only. The library runs
 * programs unconfined by name (`which` on every wrap, `log` for its monitor), and the launcher
 * works from the checkout, so a relative PATH entry of the caller's (`.`, `.venv/bin`,
 * `node_modules/.bin`) would let a program one run planted in its checkout run unconfined in the
 * next, with the launcher's environment and its real masked values.
 */
export const LAUNCHER_PATH = "/usr/bin:/bin";

/** The PATH this process had before `start`, which `stop` puts back; `null` when it had none. */
let pathBefore: string | null | undefined;

/**
 * Give `env` the launcher's PATH and return the one it had, `null` for none. The command's own
 * environment keeps the caller's PATH: build it (`commandEnv`) before `start`.
 */
export function confinePath(env: Record<string, string | undefined>): string | null {
  const before = env["PATH"] ?? null;
  env["PATH"] = LAUNCHER_PATH;
  return before;
}

/** Put back in `env` the PATH `confinePath` returned. */
export function restorePath(env: Record<string, string | undefined>, before: string | null): void {
  if (before === null) delete env["PATH"];
  else env["PATH"] = before;
}

/** The shell the library runs the command with inside `sandbox-exec`, by path. */
export const COMMAND_SHELL = "/bin/bash";

/** The shell that runs the wrapped command, outside the sandbox, by path. */
const OUTER_SHELL = "/bin/sh";

/**
 * A command `wrapWithSandbox()` returned, with its leading `env` named by path. The outer shell
 * runs with the command's environment, whose PATH is the caller's, so a bare `env` would be
 * looked up there, and could be one the confined command planted, run unconfined.
 */
export function absoluteEnv(wrapped: string): string {
  if (!wrapped.startsWith("env ")) throw new Error("the sandbox runtime's wrapped command does not start with env");
  return `/usr/bin/env ${wrapped.slice("env ".length)}`;
}

/** `command` wrapped to run confined, with every program outside the sandbox named by path. */
async function wrap(command: string): Promise<string> {
  return absoluteEnv(await SandboxManager.wrapWithSandbox(command, COMMAND_SHELL));
}

/**
 * Start the runtime with `config`. `tmp` becomes the command's TMPDIR: the runtime sets TMPDIR
 * inside the sandbox from this process's CLAUDE_CODE_TMPDIR (or `/tmp/claude` without one). The
 * runtime derives some write denies from this process's working folder (Git hooks and
 * configuration, shell profiles, `.mcp.json`, `.vscode`, `.idea`, `.claude/commands`,
 * `.claude/agents`, there and beneath it), so this process works from `checkout` until `stop`:
 * the denies then cover the command's own tree, whoever started the launcher where, and a probe
 * and a run of the same checkout get the same profile. Its own PATH is `LAUNCHER_PATH` until
 * `stop`.
 */
export async function start(config: SandboxRuntimeConfig, tmp: string, checkout: string): Promise<void> {
  process.env["CLAUDE_CODE_TMPDIR"] = tmp;
  startedFrom ??= process.cwd();
  if (pathBefore === undefined) pathBefore = confinePath(process.env);
  process.chdir(checkout);
  await SandboxManager.initialize(config);
}

export async function stop(): Promise<void> {
  SandboxManager.cleanupAfterCommand();
  await SandboxManager.reset();
  if (startedFrom !== undefined) process.chdir(startedFrom);
  startedFrom = undefined;
  if (pathBefore !== undefined) restorePath(process.env, pathBefore);
  pathBefore = undefined;
}

function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0));
}

/** Run a shell command confined, with the launcher's own stdin, stdout and stderr. */
export async function runInherited(command: string, env: Record<string, string>, cwd: string): Promise<number> {
  const wrapped = await wrap(command);
  const child = spawn(wrapped, { shell: OUTER_SHELL, stdio: "inherit", env, cwd });
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
  process.on("SIGINT", forward("SIGINT"));
  process.on("SIGTERM", forward("SIGTERM"));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(exitCode(code, signal)));
  });
}

/** Run a shell command confined, with its output kept; killed after `timeoutMs` (exit 124). */
export async function runCaptured(command: string, env: Record<string, string>, cwd: string, timeoutMs: number): Promise<Result> {
  const wrapped = await wrap(command);
  const child = spawn(wrapped, { shell: OUTER_SHELL, stdio: ["ignore", "pipe", "pipe"], env, cwd, detached: true });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, timeoutMs);
  return new Promise((resolve) => {
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + String(error) });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : exitCode(code, signal), stdout, stderr });
    });
  });
}
