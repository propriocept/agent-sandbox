// Starting the sandbox runtime in this process and running commands through it. The library's
// `SandboxManager` is one per process: `start` once, run any number of commands, then `stop`.

import { spawn } from "node:child_process";
import { constants } from "node:os";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { runFolders } from "./env.ts";
import { isolation } from "./linux.ts";
import { thisPlatform, type Platform } from "./platform.ts";
import { LINUX_PROGRAMS } from "./profiles.ts";

/** A command's exit code and output; `timedOut` when it was killed for running too long, whatever its code. */
export type Result = { code: number; stdout: string; stderr: string; timedOut: boolean };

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

/** The launcher's variables before `start`, which `stop` puts back. */
let envBefore: SavedEnv | undefined;

/** The values `setEnv` replaced, to put back with `restoreEnv`; `null` for a variable that was unset. */
export type SavedEnv = Record<string, string | null>;

/** Set `values` in `env` and return what they replaced. */
export function setEnv(env: Record<string, string | undefined>, values: Readonly<Record<string, string>>): SavedEnv {
  const before: SavedEnv = {};
  for (const [name, value] of Object.entries(values)) {
    before[name] = env[name] ?? null;
    env[name] = value;
  }
  return before;
}

/** Put back in `env` what `setEnv` replaced. */
export function restoreEnv(env: Record<string, string | undefined>, before: SavedEnv): void {
  for (const [name, value] of Object.entries(before)) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
}

/**
 * The launcher's own variables while the sandbox is up, for the run folder `runDir`: its PATH is
 * `LAUNCHER_PATH`, and CLAUDE_CODE_TMPDIR, from which the library sets the command's TMPDIR, is
 * the run folder's `tmp`. The command's own environment keeps the caller's PATH: build it
 * (`commandEnv`) before `start`.
 *
 * Its own TMPDIR is left as it is, so the library makes the folders of its TLS-terminating CA
 * (`srt-ca-XXXXXX`) and its proxy's Unix socket (`srt-mux-<pid>-<n>.sock`) in the system's temp
 * folder, and removes them on `stop`: macOS limits a socket's path to 104 bytes, and a temp folder
 * in a run folder in a checkout is too long for it.
 */
export function launcherEnv(runDir: string): Record<string, string> {
  return { PATH: LAUNCHER_PATH, CLAUDE_CODE_TMPDIR: runFolders(runDir).tmp };
}

/** The shell the library runs the command with inside the sandbox, by path. */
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

/**
 * A command `wrapWithSandbox()` returned on Linux, checked rather than trusted: it runs bubblewrap
 * by path, directly or through the `/bin/sh` line the library writes for a long profile, and with
 * every isolation the profile relies on (`isolation`), which the library leaves out with no more
 * than a debug line when a part of it is missing.
 */
export function checkedBwrap(wrapped: string): string {
  if (!wrapped.startsWith(`${LINUX_PROGRAMS.bwrap} `) && !wrapped.startsWith("/bin/sh -c ")) {
    throw new Error(`the sandbox runtime's wrapped command does not run ${LINUX_PROGRAMS.bwrap}`);
  }
  isolation(wrapped);
  return wrapped;
}

/**
 * `command` wrapped to run confined, with every program outside the sandbox named by path. Each
 * wrap is followed by one `unwrapped`, once its command has ended or will not be run.
 */
export async function wrap(command: string, platform: Platform = thisPlatform()): Promise<string> {
  const wrapped = await SandboxManager.wrapWithSandbox(command, COMMAND_SHELL);
  if (platform === "darwin") return absoluteEnv(wrapped);
  try {
    return checkedBwrap(wrapped);
  } catch (error) {
    unwrapped();
    throw error;
  }
}

/**
 * Remove what the runtime made on the disk for a wrapped command: on Linux, the empty files and
 * folders it mounts its denies of missing paths on. Nothing on macOS.
 */
export function unwrapped(): void {
  SandboxManager.cleanupAfterCommand();
}

/**
 * Start the runtime with `config` for the run folder `runDir`, whose `tmp` becomes the command's
 * TMPDIR; this process's own variables are `launcherEnv(runDir)` until `stop`. The runtime derives
 * some write denies from this process's working folder (Git hooks and configuration, shell
 * profiles, `.mcp.json`, `.vscode`, `.idea`, `.claude/commands`, `.claude/agents`, there and
 * beneath it), so this process works from `checkout` until `stop`: the denies then cover the
 * command's own tree, whoever started the launcher where, and a probe and a run of the same
 * checkout get the same profile.
 *
 * On Linux it refuses to start when the runtime warns of anything it needs: a missing part only
 * weakens the sandbox there (no seccomp helper, so a command may open the machine's Unix sockets).
 */
export async function start(config: SandboxRuntimeConfig, runDir: string, checkout: string): Promise<void> {
  startedFrom ??= process.cwd();
  envBefore ??= setEnv(process.env, launcherEnv(runDir));
  process.chdir(checkout);
  await SandboxManager.initialize(config);
  if (thisPlatform() === "linux") {
    const { errors, warnings } = SandboxManager.checkDependencies();
    const missing = [...errors, ...warnings];
    if (missing.length > 0) throw new Error(missing.join("; "));
  }
}

/**
 * The lines of the violations the runtime records from now on, the proxy's refusals among them,
 * appended as they are recorded; `stop` ends the recording. The runtime records a refusal before
 * the proxy answers, so a refused command's lines are there by the time it exits.
 */
export function recordViolations(): { lines: string[]; stop: () => void } {
  const store = SandboxManager.getSandboxViolationStore();
  const lines: string[] = [];
  let seen = store.getTotalCount();
  const stop = store.subscribe((violations) => {
    const total = store.getTotalCount();
    const fresh = Math.min(total - seen, violations.length);
    if (fresh > 0) lines.push(...violations.slice(-fresh).map((violation) => violation.line));
    seen = total;
  });
  return { lines, stop };
}

/** Stop the runtime, which removes its CA folders, then put back the working folder and variables `start` changed. */
export async function stop(): Promise<void> {
  try {
    SandboxManager.cleanupAfterCommand();
    await SandboxManager.reset();
  } finally {
    if (startedFrom !== undefined) process.chdir(startedFrom);
    startedFrom = undefined;
    if (envBefore !== undefined) restoreEnv(process.env, envBefore);
    envBefore = undefined;
  }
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

/** How long a captured command killed for its time may keep its output open before it is given up on. */
const KILL_GRACE_MS = 5_000;

/** The process groups of the captured commands still running, which `killRunning` ends. */
const running = new Set<number>();

/** Kill every captured command still running, with its children: for a probe stopped by a signal. */
export function killRunning(): void {
  for (const pid of running) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  running.clear();
}

/**
 * Run a shell command confined, with its output kept; killed after `timeoutMs`, which `timedOut`
 * reports (its code is then 124). A command can exit 124 of its own, so only `timedOut` tells.
 */
export async function runCaptured(command: string, env: Record<string, string>, cwd: string, timeoutMs: number): Promise<Result> {
  const wrapped = await wrap(command);
  const child = spawn(wrapped, { shell: OUTER_SHELL, stdio: ["ignore", "pipe", "pipe"], env, cwd, detached: true });
  const pid = child.pid;
  if (pid !== undefined) running.add(pid);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  let timedOut = false;
  let grace: NodeJS.Timeout | undefined;
  return new Promise((resolve) => {
    const done = (result: Result) => {
      clearTimeout(timer);
      clearTimeout(grace);
      if (pid !== undefined) running.delete(pid);
      unwrapped();
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      // A process that left the group can hold the pipes open after the kill: stop waiting for them.
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        done({ code: 124, stdout, stderr, timedOut });
      }, KILL_GRACE_MS);
    }, timeoutMs);
    child.on("error", (error) => done({ code: 127, stdout, stderr: stderr + String(error), timedOut }));
    child.on("close", (code, signal) => done({ code: timedOut ? 124 : exitCode(code, signal), stdout, stderr, timedOut }));
  });
}
