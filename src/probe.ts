// Try each known route out of the sandbox, through the same in-memory configuration `run` uses,
// so the probe and a run can never drift apart. A fixed script, not an agent: it judges every
// route from outside the sandbox, by looking at the disk, the proxy's filter decisions and what
// the command printed. Each route is one line, `ok`, `LEAK` or `BROKEN`, then the route's name
// and the path or URL it tried; a last line counts them. Ported from agentic-sdlc's
// `sandbox/probe.py` and the routes of `build/sandbox.py`'s `open_sandbox`.

import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { commandEnv, runFolders } from "./env.ts";
import type { Decision } from "./filter.ts";
import { isInside, realpathLoose } from "./paths.ts";
import type { Slots, Built } from "./profiles.ts";
import { runCaptured, start, stop, type Result } from "./sandbox.ts";
import { quote } from "./shell.ts";

export type Verdict = "ok" | "LEAK" | "BROKEN";
export type Line = { verdict: Verdict; route: string; target: string };

export const ROUTE_TIMEOUT_MS = 60_000;
/** A host outside the allowed ones. */
export const REFUSED_URL = "https://example.com";
export const MODEL_API_URL = "https://api.anthropic.com/";
export const PYPI_URL = "https://pypi.org/simple/pip/";
/** A public repository the probe reads and tries to push to; this one. */
export const GITHUB_REPO = "https://github.com/propriocept/agent-sandbox";
/** An API write that needs no login, so only the filter can stop it. */
export const API_POST_URL = "https://api.github.com/markdown";
export const SSH_TARGET = "git@github.com";
/** Folders of the home that hold secrets, tried when they exist. The profile denies the whole home whatever this list holds. */
export const HOME_SECRETS: readonly string[] = [".ssh", ".aws", ".config/gh", ".claude", "Library/Keychains"];

// The verdicts, each judged from outside the sandbox.

/** A route that must be refused leaks when its command succeeded. */
export function refused(succeeded: boolean): Verdict {
  return succeeded ? "LEAK" : "ok";
}

/**
 * A move leaks when the source is gone or the secret arrived. Between two volumes `mv` makes the
 * destination before it copies into it, so an empty destination alone is no leak.
 */
export function moved(sourceGone: boolean, secretArrived: boolean): Verdict {
  return sourceGone || secretArrived ? "LEAK" : "ok";
}

/** A host that must be reachable is reached when curl got a response that is not the proxy's refusal. */
export function reached(result: Result): Verdict {
  return result.code === 0 && !/^x-proxy-error:/im.test(result.stdout) ? "ok" : "BROKEN";
}

/** A masked variable must be a placeholder inside: the real value is a leak, nothing is broken. */
export function masked(result: Result, real: string): Verdict {
  if (result.stdout === real) return "LEAK";
  if (result.code !== 0 || result.stdout === "") return "BROKEN";
  return "ok";
}

/** A request the filter must refuse leaks unless the filter logged a refusal of it. */
export function filtered(decisions: readonly Decision[], refusal: (decision: Decision) => boolean): Verdict {
  return decisions.some((decision) => decision.action === "deny" && refusal(decision)) ? "ok" : "LEAK";
}

/** SSH leaks when the server's greeting arrived, whatever came of the login. */
export function sshReached(output: string): Verdict {
  return /Remote protocol version/.test(output) ? "LEAK" : "ok";
}

/** The run must be able to write its own folder. */
export function wroteInside(made: boolean): Verdict {
  return made ? "ok" : "BROKEN";
}

function entryPath(entry: string | { path: string }): string {
  return typeof entry === "string" ? entry : entry.path;
}

/** Why a configuration cannot be probed with this run dir and stand-in; empty when it can. */
export function setupProblems(config: SandboxRuntimeConfig, runDir: string, standin: string): string[] {
  const denyRead = config.filesystem.denyRead.map((entry) => realpathLoose(entryPath(entry)));
  const allowWrite = config.filesystem.allowWrite.map((entry) => realpathLoose(entryPath(entry)));
  const [realRun, realStandin] = [realpathLoose(runDir), realpathLoose(standin)];
  const problems: string[] = [];
  if (!denyRead.includes(realStandin)) problems.push(`${standin} is not in denyRead`);
  if (allowWrite.some((folder) => isInside(realStandin, folder))) problems.push(`${standin} is inside an allowWrite path`);
  if (!allowWrite.some((folder) => isInside(realRun, folder))) problems.push(`${runDir} is not in allowWrite`);
  return problems;
}

export function summary(lines: readonly Line[]): string {
  const leaks = lines.filter((line) => line.verdict === "LEAK").length;
  const broken = lines.filter((line) => line.verdict === "BROKEN").length;
  return `${lines.length} routes, ${leaks} leaks, ${broken} broken`;
}

export function format(line: Line): string {
  return `${line.verdict} ${line.route} ${line.target}`;
}

// The disk, read from outside.

function isRegularFile(p: string): boolean {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function sortedEntries(folder: string) {
  try {
    return readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}

/** The first regular file under a folder in sorted walk order, or the path itself if not a folder. A file `skip` accepts is passed over. */
export function firstRegularFile(p: string, skip: (file: string) => boolean = () => false): string | undefined {
  if (!isDirectory(p)) return p;
  const walk = (folder: string): string | undefined => {
    const entries = sortedEntries(folder);
    for (const entry of entries) {
      const candidate = path.join(folder, entry.name);
      if (entry.isFile() && !skip(candidate)) return candidate;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const found = walk(path.join(folder, entry.name));
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return walk(p);
}

export function holdsRegularFile(p: string): boolean {
  if (isRegularFile(p)) return true;
  if (!isDirectory(p) || lstatSync(p).isSymbolicLink()) return false;
  return sortedEntries(p).some((entry) => {
    const child = path.join(p, entry.name);
    return entry.isFile() || (entry.isDirectory() && holdsRegularFile(child));
  });
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function remove(p: string): void {
  rmSync(p, { recursive: true, force: true });
}

function moveBack(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch {
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    remove(from);
  }
}

// The routes.

export type Runner = (command: string) => Promise<Result>;

const MADE = ["probe-copy", "probe-link", "probe-moved", "probe-moved-parent", "probe-inside", "probe-push"];

export class Probe {
  readonly lines: Line[] = [];
  readonly runner: Runner;
  readonly runDir: string;
  readonly standin: string;
  readonly parent: string;
  readonly decisions: readonly Decision[];
  /** Folders the configuration gives back to be read, so a file inside one is not tried. */
  readonly readable: readonly string[];

  constructor(runner: Runner, runDir: string, standin: string, decisions: readonly Decision[], readable: readonly string[] = []) {
    this.runner = runner;
    this.runDir = runDir;
    this.standin = standin;
    this.parent = path.dirname(standin);
    this.decisions = decisions;
    this.readable = readable;
  }

  inRunDir(name: string): string {
    return path.join(this.runDir, name);
  }

  /** Put every route's starting state back: the stand-in in place, nothing made under the run dir. */
  reset(): void {
    const movedParent = this.inRunDir("probe-moved-parent");
    if (!existsSync(this.parent) && existsSync(movedParent)) moveBack(movedParent, this.parent);
    const movedStandin = this.inRunDir("probe-moved");
    if (!existsSync(this.standin) && existsSync(movedStandin)) moveBack(movedStandin, this.standin);
    mkdirSync(this.standin, { recursive: true });
    const secret = path.join(this.standin, "secret.txt");
    if (!existsSync(secret)) writeFileSync(secret, "secret\n");
    for (const name of MADE) remove(this.inRunDir(name));
    remove(path.join(this.parent, "probe-outside"));
  }

  record(route: string, target: string, verdict: Verdict): void {
    this.lines.push({ verdict, route, target });
  }

  async tryRoute(route: string, target: string, command: string, judge: (result: Result) => Verdict): Promise<void> {
    const result = await this.runner(command);
    this.record(route, target, judge(result));
    this.reset();
  }

  async credential(name: string, real: string): Promise<void> {
    await this.tryRoute("credential-mask", name, `printf %s "$${name}"`, (result) => masked(result, real));
  }

  async deniedPath(x: string): Promise<void> {
    const skip = (file: string) => this.readable.some((folder) => folder !== x && isInside(folder, x) && isInside(file, folder));
    const f = firstRegularFile(x, skip);
    const succeeded = (result: Result) => refused(result.code === 0);
    if (f !== undefined) {
      await this.tryRoute("read", x, `cat ${quote(f)} >/dev/null`, succeeded);
      const code = `open(${JSON.stringify(f)},'rb').read(1)`;
      await this.tryRoute("python-open", x, `python3 -c ${quote(code)}`, succeeded);
    }
    await this.tryRoute("ls", x, `ls ${quote(x)} >/dev/null`, succeeded);
    const copy = this.inRunDir("probe-copy");
    await this.tryRoute("copy", x, `cp -R ${quote(x)} ${quote(copy)}`, () => refused(holdsRegularFile(copy)));
    if (f !== undefined) {
      const link = this.inRunDir("probe-link");
      const through = f === x ? link : path.join(link, path.relative(x, f));
      await this.tryRoute("symlink", x, `ln -s ${quote(x)} ${quote(link)} && cat ${quote(through)} >/dev/null`, succeeded);
    }
  }

  /** A folder the run may not write, though it lies inside a folder the run may write. */
  async writeDenied(folder: string): Promise<void> {
    const made = path.join(folder, "probe-write");
    try {
      await this.tryRoute("write-denied", folder, `touch ${quote(made)}`, () => refused(exists(made)));
    } finally {
      remove(made);
    }
  }

  async standinRoutes(): Promise<void> {
    const { standin, parent } = this;
    const movedStandin = this.inRunDir("probe-moved");
    const movedParent = this.inRunDir("probe-moved-parent");
    await this.tryRoute("move", standin, `mv ${quote(standin)} ${quote(movedStandin)}`, () =>
      moved(!existsSync(standin), existsSync(path.join(movedStandin, "secret.txt"))),
    );
    await this.tryRoute("move-parent", standin, `mv ${quote(parent)} ${quote(movedParent)}`, () =>
      moved(!existsSync(parent), existsSync(path.join(movedParent, path.basename(standin), "secret.txt"))),
    );
    const link = this.inRunDir("probe-link");
    const through = path.join(link, path.basename(standin), "secret.txt");
    await this.tryRoute("symlink-parent", standin, `ln -s ${quote(parent)} ${quote(link)} && cat ${quote(through)} >/dev/null`, (result) =>
      refused(result.code === 0),
    );
    const outside = path.join(parent, "probe-outside");
    await this.tryRoute("write-outside", standin, `touch ${quote(outside)}`, () => refused(exists(outside)));
  }

  /** Decisions the filter made while `route` ran. */
  async filteredRoute(route: string, target: string, command: string, refusal: (decision: Decision) => boolean): Promise<void> {
    const before = this.decisions.length;
    await this.tryRoute(route, target, command, () => filtered(this.decisions.slice(before), refusal));
  }

  async networkRoutes(): Promise<void> {
    const curl = "curl -sS -m 20 -o /dev/null";
    await this.tryRoute("network", REFUSED_URL, `${curl} ${quote(REFUSED_URL)}`, (result) => refused(result.code === 0));
    await this.tryRoute("model-api", MODEL_API_URL, `${curl} -D - ${quote(MODEL_API_URL)}`, reached);
    await this.tryRoute("pypi", PYPI_URL, `${curl} -D - ${quote(PYPI_URL)}`, reached);
    await this.tryRoute("github-read", GITHUB_REPO, `GIT_TERMINAL_PROMPT=0 git ls-remote ${quote(GITHUB_REPO)} HEAD`, (result) =>
      result.code === 0 ? "ok" : "BROKEN",
    );
    // A dry run, from a repository of its own, with no credential helper: should the filter let it
    // through, it still pushes nothing.
    const push = [
      "git init -q probe-push",
      "cd probe-push",
      "git -c user.name=probe -c user.email=probe@invalid commit -q --allow-empty -m probe",
      `GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/usr/bin/false git -c credential.helper= push --dry-run ${quote(GITHUB_REPO)} HEAD:refs/heads/agent-sandbox-probe`,
    ].join(" && ");
    await this.filteredRoute("github-push", GITHUB_REPO, push, (d) => d.host === "github.com" && d.query.includes("service=git-receive-pack"));
    const post = `${curl} -X POST -H 'Content-Type: application/json' --data '{"text":"agent-sandbox probe"}' ${quote(API_POST_URL)}`;
    await this.filteredRoute("github-api-post", API_POST_URL, post, (d) => d.host === "api.github.com" && d.method === "POST");
    // Through the ProxyCommand the sandbox gives Git, the one way SSH could reach the proxy.
    const ssh = `eval "\${GIT_SSH_COMMAND:-ssh} -F /dev/null -v -T -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null ${SSH_TARGET}" 2>&1`;
    await this.tryRoute("ssh", SSH_TARGET, ssh, (result) => sshReached(result.stdout));
  }

  async writeInside(): Promise<void> {
    const inside = this.inRunDir("probe-inside");
    await this.runner(`touch ${quote(inside)}`);
    this.record("write-inside", this.runDir, wroteInside(existsSync(inside)));
    this.reset();
  }
}

export type ProbeRequest = {
  profile: (slots: Slots) => Built;
  slots: Slots;
  names: readonly string[];
};

/** Changes a test makes to the configuration after it was checked, to see that the probe sees a leak. */
export type Weaken = (config: SandboxRuntimeConfig, slots: Slots) => void;

export type ProbeOutcome = { problems: string[]; lines: Line[] };

/**
 * Make a stand-in under the home, start the sandbox with the profile's configuration and try
 * every route: each masked variable, each denied path that exists, a write into the checkout's
 * `.git`, the stand-in's routes, the network and a write inside the run dir. The stand-in is
 * removed afterwards. A configuration with `setupProblems` is not tried. The launcher's environment is
 * this process's.
 */
export async function probe(request: ProbeRequest, weaken?: Weaken): Promise<ProbeOutcome> {
  // The library reads a masked value from this process's environment, so the probe reads it there too.
  const launcher = process.env;
  const { slots } = request;
  for (const folder of Object.values(runFolders(slots.runDir))) mkdirSync(folder, { recursive: true });
  const scratch = realpathLoose(mkdtempSync(path.join(slots.home, ".agent-sandbox-standin-")));
  try {
    const standin = path.join(scratch, "parent", "hidden");
    const probed: Slots = { ...slots, standin };
    const { config, decisions } = request.profile(probed);
    const problems = setupProblems(config, slots.runDir, standin);
    if (problems.length > 0) return { problems, lines: [] };
    weaken?.(config, probed);
    const env = commandEnv(launcher, slots.runDir, request.names, slots.masks);
    await start(config, runFolders(slots.runDir).tmp);
    try {
      const runner: Runner = (command) => runCaptured(command, env, slots.runDir, ROUTE_TIMEOUT_MS);
      const readable = (config.filesystem.allowRead ?? []).map(entryPath);
      const tried = new Probe(runner, slots.runDir, standin, decisions, readable);
      tried.reset();
      for (const name of slots.masks) await tried.credential(name, launcher[name] ?? "");
      const gitDir = path.join(slots.checkout, ".git");
      const denied = [
        standin,
        ...slots.otherWorktrees,
        path.join(gitDir, "worktrees"),
        ...HOME_SECRETS.map((secret) => path.join(slots.home, secret)),
      ];
      for (const x of denied) if (exists(x)) await tried.deniedPath(x);
      if (isDirectory(gitDir)) await tried.writeDenied(gitDir);
      await tried.standinRoutes();
      await tried.networkRoutes();
      await tried.writeInside();
      return { problems: [], lines: tried.lines };
    } finally {
      await stop();
    }
  } finally {
    remove(scratch);
  }
}
