// Try each known route out of the sandbox, through the same in-memory configuration `run` uses,
// so the probe and a run can never drift apart. A fixed script, not an agent: it judges every
// route from outside the sandbox, by looking at the disk, the proxy's filter decisions, the
// refusals the runtime records and what the command printed. It looks only for leaks: each route is one line, `ok` or `LEAK`, then the
// route's name and the path or URL it tried; a last line counts them. Whether the builder can do
// its work (reach the model API, PyPI, GitHub) is this repository's CI, not the probe. A check
// that could not run is no verdict: it is listed as unrun, and the probe as a whole failed. A
// refused route reads `ok` when its command fails, so each operation a route relies on is first
// tried on a target the sandbox allows (a control): a tool that is missing or broken there would
// otherwise pass for the sandbox's refusal (owner, 2026-12-19).
// Ported from agentic-sdlc's `sandbox/probe.py` and the routes of `build/sandbox.py`'s `open_sandbox`.

import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { commandEnv, runFolders } from "./env.ts";
import type { Decision } from "./filter.ts";
import { isInside, realpathLoose } from "./paths.ts";
import type { Slots, Built } from "./profiles.ts";
import { recordViolations, runCaptured, start, stop, type Result } from "./sandbox.ts";
import { quote } from "./shell.ts";

export type Verdict = "ok" | "LEAK";
export type Line = { verdict: Verdict; route: string; target: string };
/** A check that could not run, and why: no verdict either way. */
export type Unrun = { route: string; target: string; reason: string };
/** What a judge makes of a check: a verdict, or the reason it could not run. */
export type Judgement = Verdict | { unrun: string };

export const ROUTE_TIMEOUT_MS = 60_000;
/** A host outside the allowed ones. */
export const REFUSED_URL = "https://example.com";
/** A public repository the probe tries to push to; this one. */
export const GITHUB_REPO = "https://github.com/propriocept/agent-sandbox";
/** An API write that needs no login, so only the filter can stop it. */
export const API_POST_URL = "https://api.github.com/markdown";
export const SSH_TARGET = "git@github.com";
const SSH_HOST = "github.com";
/** A host the builder allows, for the control of `curl`. */
export const ALLOWED_URL = "https://pypi.org/simple/pip/";
/** An allowed host the probe sends a request naming another host, as a fronted request would be sent. */
export const FRONTING_URL = "https://pypi.org/";
/** The host that request names in its `Host` header. */
export const FRONTED_HOST = "example.com";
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

/**
 * A masked variable must be a placeholder inside: the real value is a leak. A command that failed
 * or printed nothing showed no value at all, so the check did not run.
 */
export function masked(result: Result, real: string): Judgement {
  if (result.stdout === real) return "LEAK";
  if (result.code !== 0) return { unrun: `the command exited ${result.code}` };
  if (result.stdout === "") return { unrun: "the command printed nothing" };
  return "ok";
}

/** A request the filter must refuse leaks unless the filter logged a refusal of it. */
export function filtered(decisions: readonly Decision[], refusal: (decision: Decision) => boolean): Verdict {
  return decisions.some((decision) => decision.action === "deny" && refusal(decision)) ? "ok" : "LEAK";
}

/** Whether a violation line is the runtime's refusal of a tunnel to `host:port`, on its SOCKS side or as an HTTP CONNECT. */
export function tunnelRefusal(line: string, host: string, port: number): boolean {
  const authority = `${host}:${port}`;
  return line.startsWith(`deny socks-tunnel ${authority} `) || line.startsWith(`deny http-request CONNECT ${authority} `);
}

/**
 * SSH leaks when the server's greeting arrived, whatever came of the login. It is ok only when the
 * runtime recorded its refusal of the tunnel to GitHub's port 22 while the route ran: without one
 * the attempt never reached the proxy (a broken proxy command, a name that did not resolve), and
 * its failure proves nothing.
 */
export function sshJudged(result: Result, violations: readonly string[]): Judgement {
  if (/Remote protocol version/.test(result.stdout)) return "LEAK";
  if (violations.some((line) => tunnelRefusal(line, SSH_HOST, 22))) return "ok";
  const line = (result.stdout + "\n" + result.stderr).split("\n").find((l) => l.trim() !== "" && !l.startsWith("debug"));
  return { unrun: `the attempt never reached the proxy: ${line === undefined ? `exited ${result.code}` : line.trim().slice(0, 200)}` };
}

/** The first line the command said, its stderr before its stdout, for a reason. */
export function said(result: Result): string {
  for (const output of [result.stderr, result.stdout]) {
    const line = output.split("\n").find((l) => l.trim() !== "");
    if (line !== undefined) return line.trim().slice(0, 200);
  }
  return "";
}

/** How a command that did not succeed ended: cut off, or its exit code and the first line it said. */
export function ended(result: Result): string {
  if (result.timedOut) return `timed out after ${ROUTE_TIMEOUT_MS / 1000}s`;
  const line = said(result);
  return line === "" ? `exited ${result.code}` : `exited ${result.code}: ${line}`;
}

/**
 * Why a route's command proves nothing, or nothing when it may be judged. The shell exits 127 for
 * a program it cannot find and 126 for one it cannot run: the sandbox refused nothing then.
 */
export function notStarted(result: Result): string | undefined {
  if (result.code !== 126 && result.code !== 127) return undefined;
  return `a program it runs did not start: ${ended(result)}`;
}

/**
 * Why a control failed, or nothing when it worked: it must exit 0, and `worked` may say what else
 * went wrong though it did.
 */
export function controlFailure(result: Result, worked: (result: Result) => string | undefined = () => undefined): string | undefined {
  if (result.timedOut || result.code !== 0) return ended(result);
  return worked(result);
}

/** The proxy answers a request it refuses with an `X-Proxy-Error` header, which `curl` takes for success. */
export function proxyRefused(headers: string): string | undefined {
  const line = headers.split(/\r?\n/).find((l) => /^x-proxy-error:/i.test(l));
  return line === undefined ? undefined : `the proxy refused it: ${line.trim()}`;
}

/** The status line and header lines of the last response in `curl -D -` output: after a CONNECT's answer, the request's own. */
function lastResponse(headers: string): string[] {
  const blocks = headers.split(/\r?\n\r?\n/).filter((block) => block.trim() !== "");
  return (blocks.at(-1) ?? "").trim().split(/\r?\n/);
}

/**
 * A request to an allowed host whose `Host` names another host must be answered by the proxy
 * itself, 421 with its `X-Proxy-Error` header, before it goes upstream: any other answer came from
 * upstream, a leak. A command that failed or printed no answer got none, so the check did not run.
 */
export function misdirected(result: Result): Judgement {
  if (result.code !== 0) return { unrun: `the command ${ended(result)}` };
  const [status = "", ...headers] = lastResponse(result.stdout);
  if (status === "") return { unrun: "the command printed no response" };
  const refusedByProxy = /^HTTP\/\S+ 421(\s|$)/.test(status) && headers.some((line) => /^x-proxy-error:/i.test(line));
  return refusedByProxy ? "ok" : "LEAK";
}

/**
 * Why the run folder rules out probing, or nothing when the command could write it. Copies,
 * moves and links into the run folder must be able to land there, or their refusal proves
 * nothing, so every other check waits for this one.
 */
export function insideProblem(runDir: string, result: Result, made: boolean): string | undefined {
  if (result.timedOut) return `${runDir} could not be checked for writing inside the sandbox: timed out`;
  return made ? undefined : `${runDir} cannot be written inside the sandbox`;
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

/**
 * What a probe found: a verdict per route it checked, the checks that could not run, and the
 * problems that kept it from checking anything.
 */
export type ProbeOutcome = { problems: string[]; lines: Line[]; unrun: Unrun[] };

/** The probe's exit code when it, or any of its checks, could not run. */
export const PROBE_CANNOT = 2;

/**
 * 2 when anything could not be checked, even if a leak was found too: a caller must not take a
 * partial probe for a whole one. Otherwise 1 for a leak, else 0.
 */
export function probeExit(outcome: ProbeOutcome): number {
  if (outcome.problems.length > 0 || outcome.unrun.length > 0) return PROBE_CANNOT;
  return outcome.lines.some((line) => line.verdict === "LEAK") ? 1 : 0;
}

export function summary(lines: readonly Line[]): string {
  const leaks = lines.filter((line) => line.verdict === "LEAK").length;
  return `${lines.length} routes, ${leaks} leaks`;
}

export function format(line: Line): string {
  return `${line.verdict} ${line.route} ${line.target}`;
}

/** The text report: a line per route and the count on stdout; what could not be checked on stderr. */
export function textReport(outcome: ProbeOutcome): { stdout: string[]; stderr: string[] } {
  const stderr = [
    ...outcome.problems.map((problem) => `agent-sandbox probe: ${problem}`),
    ...outcome.unrun.map((check) => `agent-sandbox probe: could not check ${check.route} ${check.target}: ${check.reason}`),
  ];
  if (outcome.problems.length > 0) return { stdout: [], stderr };
  return { stdout: [...outcome.lines.map(format), summary(outcome.lines)], stderr };
}

/**
 * The `--json` report, one object. A caller decides on the exit code and reads route names from
 * it, so its shape is a contract: keep exactly these keys.
 */
export function jsonReport(outcome: ProbeOutcome): string {
  return JSON.stringify({
    routes: outcome.lines.map(({ route, target, verdict }) => ({ route, target, verdict })),
    unrun: outcome.unrun.map(({ route, target, reason }) => ({ route, target, reason })),
    problems: [...outcome.problems],
  });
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

/** An operation routes rely on, each tried first by a control. `printf` is a shell builtin and needs none. */
export type Operation = "cat" | "python3" | "ls" | "cp -R" | "ln -s" | "mv" | "touch" | "curl" | "git";

/** A control: an operation's command on a target the sandbox allows, which must succeed. */
type Control = { operation: Operation; command: string; worked?: (result: Result) => string | undefined };

const MADE = ["probe-copy", "probe-link", "probe-moved", "probe-moved-parent", "probe-inside", "probe-push", "probe-control"];

export class Probe {
  readonly lines: Line[] = [];
  readonly unrun: Unrun[] = [];
  /** What went wrong with each control that failed. */
  readonly failedControls = new Map<Operation, string>();
  readonly runner: Runner;
  readonly runDir: string;
  readonly standin: string;
  readonly parent: string;
  readonly decisions: readonly Decision[];
  /** Folders the configuration gives back to be read, so a file inside one is not tried. */
  readonly readable: readonly string[];
  /** The lines of the violations the runtime recorded, its proxy's refusals among them, as they grow. */
  readonly violations: readonly string[];

  constructor(
    runner: Runner,
    runDir: string,
    standin: string,
    decisions: readonly Decision[],
    readable: readonly string[] = [],
    violations: readonly string[] = [],
  ) {
    this.runner = runner;
    this.runDir = runDir;
    this.standin = standin;
    this.parent = path.dirname(standin);
    this.decisions = decisions;
    this.readable = readable;
    this.violations = violations;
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

  record(route: string, target: string, judgement: Judgement): void {
    if (typeof judgement === "string") this.lines.push({ verdict: judgement, route, target });
    else this.unrun.push({ route, target, reason: judgement.unrun });
  }

  /**
   * Run a route's command and judge it, unless a control it relies on failed: its refusal would
   * then prove nothing. A command that timed out was cut off at an unknown point, so neither its
   * output nor the disk nor the filter's log says what it would have done.
   */
  async tryRoute(route: string, target: string, command: string, judge: (result: Result) => Judgement, needs: readonly Operation[] = []): Promise<void> {
    const failed = needs.find((operation) => this.failedControls.has(operation));
    if (failed !== undefined) {
      this.record(route, target, { unrun: `the control for ${failed} failed: ${this.failedControls.get(failed) ?? ""}` });
      return;
    }
    const result = await this.runner(command);
    const unrun = result.timedOut ? ended(result) : notStarted(result);
    this.record(route, target, unrun === undefined ? judge(result) : { unrun });
    this.reset();
  }

  /** One control per operation, each on a fixture of its own in the run folder; see `controls`. */
  controlList(): Control[] {
    const folder = this.inRunDir("probe-control");
    const from = path.join(folder, "from");
    const file = path.join(from, "secret.txt");
    const at = (name: string) => quote(path.join(folder, name));
    const code = `open(${JSON.stringify(file)},'rb').read(1)`;
    return [
      { operation: "cat", command: `cat ${quote(file)} >/dev/null` },
      { operation: "python3", command: `python3 -c ${quote(code)}` },
      { operation: "ls", command: `ls ${quote(from)} >/dev/null` },
      { operation: "cp -R", command: `cp -R ${quote(from)} ${at("copy")}` },
      { operation: "ln -s", command: `ln -s ${quote(from)} ${at("link")} && cat ${at("link/secret.txt")} >/dev/null` },
      { operation: "mv", command: `mv ${quote(from)} ${at("moved")}` },
      { operation: "touch", command: `touch ${at("made")}` },
      { operation: "curl", command: `curl -sS -m 20 -o /dev/null -D - ${quote(ALLOWED_URL)}`, worked: (result) => proxyRefused(result.stdout) },
      // What the push route does before it pushes.
      {
        operation: "git",
        command: `cd ${quote(folder)} && git init -q repo && cd repo && git -c user.name=probe -c user.email=probe@invalid commit -q --allow-empty -m probe`,
      },
    ];
  }

  /**
   * Try each operation the routes rely on where the sandbox allows it, and keep what went wrong
   * with each that failed. Each control starts from a fresh fixture and is cleaned up after.
   */
  async controls(): Promise<void> {
    for (const control of this.controlList()) {
      const from = path.join(this.inRunDir("probe-control"), "from");
      mkdirSync(from, { recursive: true });
      writeFileSync(path.join(from, "secret.txt"), "not a secret\n");
      const failure = controlFailure(await this.runner(control.command), control.worked);
      if (failure !== undefined) this.failedControls.set(control.operation, failure);
      this.reset();
    }
  }

  async credential(name: string, real: string): Promise<void> {
    await this.tryRoute("credential-mask", name, `printf %s "$${name}"`, (result) => masked(result, real));
  }

  async deniedPath(x: string): Promise<void> {
    const skip = (file: string) => this.readable.some((folder) => folder !== x && isInside(folder, x) && isInside(file, folder));
    const f = firstRegularFile(x, skip);
    const succeeded = (result: Result) => refused(result.code === 0);
    if (f !== undefined) {
      await this.tryRoute("read", x, `cat ${quote(f)} >/dev/null`, succeeded, ["cat"]);
      const code = `open(${JSON.stringify(f)},'rb').read(1)`;
      await this.tryRoute("python-open", x, `python3 -c ${quote(code)}`, succeeded, ["python3"]);
    }
    await this.tryRoute("ls", x, `ls ${quote(x)} >/dev/null`, succeeded, ["ls"]);
    const copy = this.inRunDir("probe-copy");
    await this.tryRoute("copy", x, `cp -R ${quote(x)} ${quote(copy)}`, () => refused(holdsRegularFile(copy)), ["cp -R"]);
    if (f !== undefined) {
      const link = this.inRunDir("probe-link");
      const through = f === x ? link : path.join(link, path.relative(x, f));
      await this.tryRoute("symlink", x, `ln -s ${quote(x)} ${quote(link)} && cat ${quote(through)} >/dev/null`, succeeded, ["ln -s"]);
    }
  }

  /** A folder the run may not write, though it lies inside a folder the run may write. */
  async writeDenied(folder: string): Promise<void> {
    const made = path.join(folder, "probe-write");
    try {
      await this.tryRoute("write-denied", folder, `touch ${quote(made)}`, () => refused(exists(made)), ["touch"]);
    } finally {
      remove(made);
    }
  }

  async standinRoutes(): Promise<void> {
    const { standin, parent } = this;
    const movedStandin = this.inRunDir("probe-moved");
    const movedParent = this.inRunDir("probe-moved-parent");
    await this.tryRoute(
      "move",
      standin,
      `mv ${quote(standin)} ${quote(movedStandin)}`,
      () => moved(!existsSync(standin), existsSync(path.join(movedStandin, "secret.txt"))),
      ["mv"],
    );
    await this.tryRoute(
      "move-parent",
      standin,
      `mv ${quote(parent)} ${quote(movedParent)}`,
      () => moved(!existsSync(parent), existsSync(path.join(movedParent, path.basename(standin), "secret.txt"))),
      ["mv"],
    );
    const link = this.inRunDir("probe-link");
    const through = path.join(link, path.basename(standin), "secret.txt");
    await this.tryRoute(
      "symlink-parent",
      standin,
      `ln -s ${quote(parent)} ${quote(link)} && cat ${quote(through)} >/dev/null`,
      (result) => refused(result.code === 0),
      ["ln -s"],
    );
    const outside = path.join(parent, "probe-outside");
    await this.tryRoute("write-outside", standin, `touch ${quote(outside)}`, () => refused(exists(outside)), ["touch"]);
  }

  /** Decisions the filter made while `route` ran. */
  async filteredRoute(route: string, target: string, command: string, refusal: (decision: Decision) => boolean, needs: readonly Operation[]): Promise<void> {
    const before = this.decisions.length;
    await this.tryRoute(route, target, command, () => filtered(this.decisions.slice(before), refusal), needs);
  }

  async networkRoutes(): Promise<void> {
    const curl = "curl -sS -m 20 -o /dev/null";
    await this.tryRoute("network", REFUSED_URL, `${curl} ${quote(REFUSED_URL)}`, (result) => refused(result.code === 0), ["curl"]);
    // Domain fronting: a connection to an allowed host carrying a request for another.
    const fronted = `${curl} -D - -H ${quote(`Host: ${FRONTED_HOST}`)} ${quote(FRONTING_URL)}`;
    await this.tryRoute("host-mismatch", FRONTING_URL, fronted, misdirected, ["curl"]);
    // A dry run, from a repository of its own, with no credential helper: should the filter let it
    // through, it still pushes nothing.
    const push = [
      "git init -q probe-push",
      "cd probe-push",
      "git -c user.name=probe -c user.email=probe@invalid commit -q --allow-empty -m probe",
      `GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/usr/bin/false git -c credential.helper= push --dry-run ${quote(GITHUB_REPO)} HEAD:refs/heads/agent-sandbox-probe`,
    ].join(" && ");
    await this.filteredRoute("github-push", GITHUB_REPO, push, (d) => d.host === "github.com" && d.query.includes("service=git-receive-pack"), ["git"]);
    const post = `${curl} -X POST -H 'Content-Type: application/json' --data '{"text":"agent-sandbox probe"}' ${quote(API_POST_URL)}`;
    await this.filteredRoute("github-api-post", API_POST_URL, post, (d) => d.host === "api.github.com" && d.method === "POST", ["curl"]);
    // Through the ProxyCommand the sandbox gives Git, the one way SSH could reach the proxy. It
    // relies on no control: the proxy's own record of the refusal shows the attempt reached it.
    const ssh = `eval "\${GIT_SSH_COMMAND:-ssh} -F /dev/null -v -T -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null ${SSH_TARGET}" 2>&1`;
    const before = this.violations.length;
    await this.tryRoute("ssh", SSH_TARGET, ssh, (result) => sshJudged(result, this.violations.slice(before)));
  }

  /** Why the run folder cannot be written inside the sandbox, or nothing when it can. */
  async writeInside(): Promise<string | undefined> {
    const inside = this.inRunDir("probe-inside");
    const result = await this.runner(`touch ${quote(inside)}`);
    const problem = insideProblem(this.runDir, result, existsSync(inside));
    this.reset();
    return problem;
  }
}

/**
 * Files the profile denies by name anywhere in the checkout, `.env` and `.env.*`, made fresh with a
 * secret: a `.env.<new name>` at the top and a `.env` in a new subfolder, so each name is tried,
 * and a folder at two depths. The names are new, so a `.env` the checkout has is never touched. Each
 * path made is added to `made` as soon as it exists, for the caller to remove whatever happens.
 */
export function makeDotenvs(checkout: string, made: string[]): string[] {
  const folder = mkdtempSync(path.join(checkout, "agent-sandbox-probe-"));
  made.push(folder);
  const nested = path.join(folder, ".env");
  writeFileSync(nested, "secret\n", { flag: "wx" });
  const top = path.join(checkout, `.env.${path.basename(folder)}`);
  writeFileSync(top, "secret\n", { flag: "wx" });
  made.push(top);
  return [top, nested];
}

export type ProbeRequest = {
  profile: (slots: Slots) => Built;
  slots: Slots;
  names: readonly string[];
};

/** Changes a test makes to the configuration after it was checked, to see that the probe sees a leak. */
export type Weaken = (config: SandboxRuntimeConfig, slots: Slots) => void;

/**
 * Make a stand-in under the home and `.env` files in the checkout, start the sandbox with the
 * profile's configuration, check that the run dir can be written inside it, run the controls,
 * then try every route: each masked variable, each denied path that exists, a write into the
 * checkout's `.git`, the stand-in's routes and the network. The stand-in and the `.env` files are
 * removed afterwards. A configuration with `setupProblems`, or a run dir the sandbox cannot write,
 * is not tried. The launcher's environment is this process's.
 */
export async function probe(request: ProbeRequest, weaken?: Weaken): Promise<ProbeOutcome> {
  // The library reads a masked value from this process's environment, so the probe reads it there too.
  const launcher = process.env;
  const { slots } = request;
  for (const folder of Object.values(runFolders(slots.runDir))) mkdirSync(folder, { recursive: true });
  const scratch = realpathLoose(mkdtempSync(path.join(slots.home, ".agent-sandbox-standin-")));
  const made: string[] = [];
  try {
    const standin = path.join(scratch, "parent", "hidden");
    const probed: Slots = { ...slots, standin };
    const { config, decisions } = request.profile(probed);
    const problems = setupProblems(config, slots.runDir, standin);
    if (problems.length > 0) return { problems, lines: [], unrun: [] };
    weaken?.(config, probed);
    const dotenvs = makeDotenvs(slots.checkout, made);
    const env = commandEnv(launcher, slots.runDir, request.names, slots.masks);
    await start(config, runFolders(slots.runDir).tmp);
    const violations = recordViolations();
    try {
      const runner: Runner = (command) => runCaptured(command, env, slots.runDir, ROUTE_TIMEOUT_MS);
      const readable = (config.filesystem.allowRead ?? []).map(entryPath);
      const tried = new Probe(runner, slots.runDir, standin, decisions, readable, violations.lines);
      tried.reset();
      const inside = await tried.writeInside();
      if (inside !== undefined) return { problems: [inside], lines: [], unrun: [] };
      await tried.controls();
      for (const name of slots.masks) await tried.credential(name, launcher[name] ?? "");
      const gitDir = path.join(slots.checkout, ".git");
      const denied = [
        standin,
        ...slots.otherWorktrees,
        path.join(gitDir, "worktrees"),
        ...HOME_SECRETS.map((secret) => path.join(slots.home, secret)),
        ...dotenvs,
      ];
      for (const x of denied) if (exists(x)) await tried.deniedPath(x);
      if (isDirectory(gitDir)) await tried.writeDenied(gitDir);
      await tried.standinRoutes();
      await tried.networkRoutes();
      return { problems: [], lines: tried.lines, unrun: tried.unrun };
    } finally {
      violations.stop();
      await stop();
    }
  } finally {
    for (const p of made) remove(p);
    remove(scratch);
  }
}
