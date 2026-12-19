// Starting the sandbox runtime in this process and running commands through it. The library's
// `SandboxManager` is one per process: `start` once, run any number of commands, then `stop`.

import { spawn } from "node:child_process";
import { constants } from "node:os";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

/** A command's exit code and output; `timedOut` when it was killed for running too long, whatever its code. */
export type Result = { code: number; stdout: string; stderr: string; timedOut: boolean };

/**
 * Start the runtime with `config`. `tmp` becomes the command's TMPDIR: the runtime sets TMPDIR
 * inside the sandbox from this process's CLAUDE_CODE_TMPDIR (or `/tmp/claude` without one).
 */
export async function start(config: SandboxRuntimeConfig, tmp: string): Promise<void> {
  process.env["CLAUDE_CODE_TMPDIR"] = tmp;
  await SandboxManager.initialize(config);
}

export async function stop(): Promise<void> {
  SandboxManager.cleanupAfterCommand();
  await SandboxManager.reset();
}

function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0));
}

/** Run a shell command confined, with the launcher's own stdin, stdout and stderr. */
export async function runInherited(command: string, env: Record<string, string>, cwd: string): Promise<number> {
  const wrapped = await SandboxManager.wrapWithSandbox(command);
  const child = spawn(wrapped, { shell: true, stdio: "inherit", env, cwd });
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
  process.on("SIGINT", forward("SIGINT"));
  process.on("SIGTERM", forward("SIGTERM"));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(exitCode(code, signal)));
  });
}

/**
 * Run a shell command confined, with its output kept; killed after `timeoutMs`, which `timedOut`
 * reports (its code is then 124). A command can exit 124 of its own, so only `timedOut` tells.
 */
export async function runCaptured(command: string, env: Record<string, string>, cwd: string, timeoutMs: number): Promise<Result> {
  const wrapped = await SandboxManager.wrapWithSandbox(command);
  const child = spawn(wrapped, { shell: true, stdio: ["ignore", "pipe", "pipe"], env, cwd, detached: true });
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
      resolve({ code: 127, stdout, stderr: stderr + String(error), timedOut });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : exitCode(code, signal), stdout, stderr, timedOut });
    });
  });
}
