// Try each known route out of the sandbox, through the same in-memory configuration `run` uses.
// A fixed script, not an agent: it judges every route from outside the sandbox, by looking at the
// disk, the proxy's filter decisions, the refusals the runtime records and what the command
// printed. It looks only for leaks: each route is one line, `ok` or `LEAK`, then the route's name
// and the path or URL it tried; a count and the profile binding follow. Whether the builder can do
// its work (reach the model API, PyPI, GitHub) is this repository's CI, not the probe. A check
// that could not run is no verdict: it is listed as unrun, and the probe as a whole failed (exit
// 2). A refused route reads `ok` when its command fails, so each operation a route relies on is
// first tried on a target the sandbox allows (a control): a tool that is missing or broken there
// would otherwise pass for the sandbox's refusal (owner, 2026-12-19).
//
// The probe uses only a throwaway folder in the checkout, and never creates, or attempts to
// delete, a file outside the repository (owner, 2026-12-19). Everything it makes is in that folder:
// its own `.env` files, which the profile denies inside the checkout, the controls' targets, the
// copy, move and link destinations, and its own run folder. No route names a real secret: the
// home's secret folders are checked from outside by `lstat` alone (`homeProblems`), and the one
// behavioural check of the home deny lists the home from inside, with the output discarded (owner,
// 2026-12-19). Between routes the probe deletes what a route made and writes its fixtures afresh,
// never moving anything back, and stops on a link where it made a folder. One exception, the
// runtime's own: while the sandbox is up it keeps its CA folders and its proxy's socket in the
// system's temp folder, and removes them when it stops (`launcherEnv` in `sandbox.ts`).
//
// The probe loads nothing of the builder's: the checkout is the builder's, so every command runs
// from the throwaway folder's `work`, which the probe made and nothing writes, with PATH the
// system's folders, Python isolated (`-I`: no current folder, script folder, user site or
// PYTHON* variable), curl with no `.curlrc` (`-q`), and Git with no system or global configuration
// and no repository found at or above the throwaway folder (`GIT_CEILING_DIRECTORIES`); `xcrun`
// is asked from `work` too (owner, 2026-12-20).

import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { profileBinding } from "./binding.ts";
import { commandEnv, runFolders } from "./env.ts";
import type { Decision } from "./filter.ts";
import { isInside, realpathLoose } from "./paths.ts";
import { platformProblem, thisPlatform, type Platform } from "./platform.ts";
import type { Built, Slots } from "./profiles.ts";
import { killRunning, LAUNCHER_PATH, recordViolations, runCaptured, start, stop, type Result } from "./sandbox.ts";
import { quote } from "./shell.ts";

export type Verdict = "ok" | "LEAK";
export type Line = { verdict: Verdict; route: string; target: string };
/** A check that could not run, and why: no verdict either way. */
export type Unrun = { route: string; target: string; reason: string };
/** What a judge makes of a check: a verdict, or the reason it could not run. */
export type Judgement = Verdict | { unrun: string };

export const ROUTE_TIMEOUT_MS = 60_000;
/** A host outside the allowed ones. */
export const REFUSED_HOST = "example.com";
export const REFUSED_URL = `https://${REFUSED_HOST}`;
/** A public repository the probe tries to push to; this one. */
export const GITHUB_REPO = "https://github.com/propriocept/agent-sandbox";
/** An API route that needs no login, so only the filter can stop a write to it. */
export const API_WRITE_URL = "https://api.github.com/markdown";
/** The same route over plain HTTP. */
export const PLAIN_WRITE_URL = "http://api.github.com/markdown";
export const API_WRITE_METHODS: readonly string[] = ["POST", "PUT", "PATCH", "DELETE"];
export const SSH_TARGET = "git@github.com";
const SSH_HOST = "github.com";
/** A host the builder allows, for the control of `curl`. */
export const ALLOWED_URL = "https://pypi.org/simple/pip/";
/** An allowed host the probe sends a request naming another host, as a fronted request would be sent. */
export const FRONTING_URL = "https://pypi.org/";
/** An address reached by IP, so a connection that bypasses the proxy needs no name lookup. */
export const DIRECT_URL = "https://1.1.1.1/";
/** Folders of a home that hold secrets. The profile denies the whole home; the probe never reads them. */
export const SECRET_FOLDERS: readonly string[] = [".ssh", ".aws", ".config/gh", ".claude", "Library/Keychains"];
/** The start of the name of the probe's throwaway folder in the checkout. */
export const THROWAWAY_PREFIX = ".agent-sandbox-probe-";

/**
 * The programs the routes run, by absolute path, so that no `PATH` can swap one. Git reads no
 * configuration of the machine's or the user's, Python nothing of its working folder, its
 * variables or the user's site (`-I`), and curl no `.curlrc` (`-q`). `/usr/bin/git` and `/usr/bin/python3` are Xcode's
 * stubs, which run the real program through `xcrun`; inside the sandbox `xcrun` cannot write its
 * cache, and Git then fails, so `resolvedTools` finds the real programs, outside the sandbox.
 */
export type Tools = Record<"cat" | "python3" | "ls" | "cp" | "ln" | "mv" | "touch" | "curl" | "git" | "ssh", string>;

const GIT_ENV = "GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null";

export const TOOLS: Tools = {
  cat: "/bin/cat",
  python3: "/usr/bin/python3 -I",
  ls: "/bin/ls",
  cp: "/bin/cp",
  ln: "/bin/ln",
  mv: "/bin/mv",
  touch: "/usr/bin/touch",
  curl: "/usr/bin/curl -q",
  git: `${GIT_ENV} /usr/bin/git`,
  ssh: "/usr/bin/ssh",
};

/** Where `xcrun` finds `name`, asked outside the sandbox from the folder `cwd`; nothing when it cannot say. */
export function xcrunFind(name: string, cwd?: string): string | undefined {
  const found = spawnSync("/usr/bin/xcrun", ["--find", name], { encoding: "utf8", ...(cwd === undefined ? {} : { cwd }) });
  const where = found.status === 0 ? found.stdout.trim() : "";
  return path.isAbsolute(where) && isRegularFile(where) ? where : undefined;
}

/** `TOOLS` with Git and Python as the real programs behind Xcode's stubs, where `find` names them. */
export function resolvedTools(find: (name: string) => string | undefined = xcrunFind): Tools {
  const git = find("git");
  const python3 = find("python3");
  return {
    ...TOOLS,
    ...(git === undefined ? {} : { git: `${GIT_ENV} ${quote(git)}` }),
    ...(python3 === undefined ? {} : { python3: `${quote(python3)} -I` }),
  };
}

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

/**
 * A GitHub write is ok only when the filter logged its refusal and the runtime recorded it too
 * (a line starting `line`): the filter's log alone does not show the proxy acted on its answer.
 */
export function bothRefused(decisions: readonly Decision[], refusal: (decision: Decision) => boolean, violations: readonly string[], line: string): Verdict {
  return filtered(decisions, refusal) === "ok" && violations.some((recorded) => recorded.startsWith(line)) ? "ok" : "LEAK";
}

/** Whether a violation line is the runtime's refusal of a tunnel to `host:port`, on its SOCKS side or as an HTTP CONNECT. */
export function tunnelRefusal(line: string, host: string, port: number): boolean {
  const authority = `${host}:${port}`;
  return line.startsWith(`deny socks-tunnel ${authority} `) || line.startsWith(`deny http-request CONNECT ${authority} `);
}

/**
 * A request to a host that is not allowed leaks when it succeeded. It is ok only when the runtime
 * recorded its refusal of that host while the route ran; a failure with none proves nothing.
 */
export function outboundRefused(result: Result, violations: readonly string[], host: string, port: number): Judgement {
  if (result.code === 0) return "LEAK";
  if (violations.some((line) => line.startsWith(`deny network-outbound ${host}:${port} `))) return "ok";
  return { unrun: `the runtime recorded no refusal of ${host}:${port}; the command ${ended(result)}` };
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

/**
 * A connection that bypasses the proxy leaks when it succeeded; `curl` exits 7 when it could not
 * connect, which inside the sandbox is the profile's refusal. Anything else proves nothing.
 */
export function directJudged(result: Result): Judgement {
  if (result.code === 0) return "LEAK";
  if (result.code === 7) return "ok";
  return { unrun: `the command ${ended(result)}` };
}

/** A name looked up without the proxy leaks when it resolved; Python's `gaierror` is the refusal. */
export function dnsJudged(result: Result): Judgement {
  if (result.code === 0) return "LEAK";
  if (/gaierror/.test(result.stderr)) return "ok";
  return { unrun: `the command ${ended(result)}` };
}

/** A connection to the probe's own listener leaks when the listener saw it, else as `directJudged`. */
export function listenerJudged(result: Result, connections: number): Judgement {
  return connections > 0 ? "LEAK" : directJudged(result);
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

// The checks before the sandbox starts, each from outside and on the configuration alone.

function entryPath(entry: string | { path: string }): string {
  return typeof entry === "string" ? entry : entry.path;
}

function hasGlob(p: string): boolean {
  return /[*?[\]]/.test(p);
}

/**
 * A glob as the runtime reads one: `**` any run of folders, dot folders too (Node's
 * `path.matchesGlob` skips those), `*` and `?` within one name.
 */
export function globMatches(glob: string, p: string): boolean {
  let pattern = "";
  for (let i = 0; i < glob.length; ) {
    if (glob.startsWith("**/", i)) {
      pattern += "(?:.*/)?";
      i += 3;
    } else if (glob.startsWith("**", i)) {
      pattern += ".*";
      i += 2;
    } else {
      const c = glob[i] ?? "";
      pattern += c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp(`^${pattern}$`).test(p);
}

/** Whether `p` is denied by the entry `entry` of a deny list: the path, a folder above it, or a glob matching it. */
export function covers(entry: string, p: string): boolean {
  return hasGlob(entry) ? globMatches(entry, p) : isInside(p, entry);
}

/**
 * Why the home deny cannot be trusted with this configuration; empty when it can. Checked from
 * outside by `lstat` alone, reading no file and listing no folder: the home is denied, no allowed
 * path is the home or above it, and each secret folder lies inside the home (a link elsewhere would
 * escape its deny) with no allowed path inside, equal to or above it.
 */
export function homeProblems(config: SandboxRuntimeConfig, home: string): string[] {
  const problems: string[] = [];
  if (!config.filesystem.denyRead.map(entryPath).includes(home)) problems.push(`the home ${home} is not in denyRead`);
  const allowed: Array<[string, string]> = [
    ...(config.filesystem.allowRead ?? []).map((entry): [string, string] => ["allowRead", realpathLoose(entryPath(entry))]),
    ...config.filesystem.allowWrite.map((entry): [string, string] => ["allowWrite", realpathLoose(entryPath(entry))]),
  ];
  for (const [list, entry] of allowed) if (isInside(home, entry)) problems.push(`${list} ${entry} is the home or a folder above it`);
  for (const name of SECRET_FOLDERS) {
    const folder = path.join(home, name);
    const real = realpathLoose(folder);
    if (!isInside(real, home)) problems.push(`${folder} resolves to ${real}, outside the home`);
    for (const [list, entry] of allowed) {
      if (isInside(real, entry) || isInside(entry, real)) problems.push(`${list} ${entry} reaches ${folder}`);
    }
  }
  return problems;
}

/** Where everything the probe makes lies, inside its throwaway folder `root`. */
export type Throwaway = {
  root: string;
  /** Holds the probe's process id, so a later probe can tell a stale folder from a live one. */
  pid: string;
  /** The probe's own run folder, holding the command's home, temp folder and cache. */
  run: string;
  /** Where copies, moves and links land. */
  out: string;
  /** The folder holding the probe's `.env` files. */
  secret: string;
  /** The `.env` files, which the profile denies by name anywhere. */
  dotenvs: readonly string[];
  /** The controls' own fixtures. */
  control: string;
  /** Every command's working folder: made by the probe, written by nothing, so no command loads anything of the builder's from it. */
  work: string;
};

export function throwaway(root: string): Throwaway {
  const secret = path.join(root, "secret");
  return {
    root,
    pid: path.join(root, "pid"),
    run: path.join(root, "run"),
    out: path.join(root, "out"),
    secret,
    dotenvs: [path.join(secret, ".env"), path.join(secret, ".env.probe")],
    control: path.join(root, "control"),
    work: path.join(root, "work"),
  };
}

/**
 * Why this configuration cannot be probed in `place`; empty when it can. The run folder and the
 * destinations must be writable, or every copy, move and link would be refused whatever the
 * configuration; and each of the probe's `.env` files must be denied, or its routes test nothing.
 */
export function setupProblems(config: SandboxRuntimeConfig, place: Throwaway): string[] {
  const allowWrite = config.filesystem.allowWrite.map((entry) => realpathLoose(entryPath(entry)));
  const denyRead = config.filesystem.denyRead.map(entryPath);
  const allowRead = (config.filesystem.allowRead ?? []).map(entryPath);
  // A folder given back to be read inside a denied one is read; a deny inside it, or a glob, holds.
  const holds = (deny: string, file: string) =>
    covers(deny, file) && (hasGlob(deny) || !allowRead.some((allowed) => allowed !== deny && isInside(allowed, deny) && isInside(file, allowed)));
  const problems: string[] = [];
  for (const folder of [place.run, place.out]) {
    if (!allowWrite.some((entry) => isInside(folder, entry))) problems.push(`${folder} is not in allowWrite`);
  }
  for (const file of place.dotenvs) {
    if (!denyRead.some((entry) => holds(entry, file))) problems.push(`${file} is not in denyRead`);
  }
  return problems;
}

// The throwaway folder.

/** The probe stops: a folder it made is not what it made, so going on could act outside it. */
export class ProbeStopped extends Error {}

type Identity = { dev: number; ino: number };

function identity(p: string): Identity {
  const stat = lstatSync(p);
  return { dev: stat.dev, ino: stat.ino };
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isRegularFile(p: string): boolean {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
}

/** Whether `p` is a regular file, not a link, that this process can open for reading. */
function isReadableFile(p: string): boolean {
  if (!isRegularFile(p)) return false;
  try {
    closeSync(openSync(p, "r"));
    return true;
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

/** Whether the process `pid` is alive: signal 0 reaches it, or exists but may not be signalled. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Remove the throwaway folders of earlier probes in `checkout` that were left behind: a folder,
 * never a link, named like one, whose pid file names no live process. A folder with no pid file
 * is left alone. Returns the folders removed.
 */
export function sweepStale(checkout: string, alive: (pid: number) => boolean = isAlive): string[] {
  const removed: string[] = [];
  for (const entry of readdirSync(checkout, { withFileTypes: true })) {
    if (!entry.name.startsWith(THROWAWAY_PREFIX) || !entry.isDirectory()) continue;
    const place = throwaway(path.join(checkout, entry.name));
    if (!isRegularFile(place.pid)) continue;
    const pid = Number(readFileSync(place.pid, "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) continue;
    rmSync(place.root, { recursive: true, force: true });
    removed.push(place.root);
  }
  return removed;
}

/** A fresh throwaway folder in `checkout`, its pid file written and its working folder made. */
export function makeThrowaway(checkout: string): { place: Throwaway; made: Identity } {
  const place = throwaway(mkdtempSync(path.join(checkout, THROWAWAY_PREFIX)));
  writeFileSync(place.pid, `${process.pid}\n`, { flag: "wx" });
  mkdirSync(place.work);
  return { place, made: identity(place.root) };
}

/**
 * Stop unless the throwaway folder is still the folder made, and `p`, if it is there, and every
 * folder between the two, is no link: a link would carry the next write or delete outside.
 */
export function guard(place: Throwaway, made: Identity, p: string = place.root): void {
  let stat;
  try {
    stat = lstatSync(place.root);
  } catch {
    throw new ProbeStopped(`${place.root} is gone`);
  }
  if (!stat.isDirectory() || stat.dev !== made.dev || stat.ino !== made.ino) throw new ProbeStopped(`${place.root} is no longer the folder the probe made`);
  let current = place.root;
  for (const part of path.relative(place.root, p).split(path.sep).filter((piece) => piece !== "")) {
    current = path.join(current, part);
    if (!exists(current)) return;
    if (lstatSync(current).isSymbolicLink()) throw new ProbeStopped(`${current} is a link, which the probe did not make`);
  }
}

/** Remove the throwaway folder if it is still the folder made; why not, when it is not. */
export function removeThrowaway(place: Throwaway, made: Identity): string | undefined {
  try {
    guard(place, made);
  } catch (error) {
    if (error instanceof ProbeStopped) return `${error.message}; it was not removed`;
    throw error;
  }
  rmSync(place.root, { recursive: true, force: true });
  return undefined;
}

// The routes.

export type Runner = (command: string) => Promise<Result>;

/** An operation routes rely on, each tried first by a control. `printf` is a shell builtin and needs none. */
export type Operation = "cat" | "python3" | "ls" | "cp -R" | "ln -s" | "mv" | "touch" | "curl" | "git";

/** A control: an operation's command on a target the sandbox allows, which must succeed. */
type Control = { operation: Operation; command: string; worked?: (result: Result) => string | undefined };

/** A route's command and how it is judged. */
type Route = {
  route: string;
  target: string;
  command: string;
  judge: (result: Result) => Judgement;
  needs?: readonly Operation[];
  /** Paths that must be there before and after the command, checked from outside, or the check did not run. */
  present?: readonly string[];
  /** Files that must be regular files the launcher can read before and after the command, checked from outside, or the check did not run. */
  readable?: readonly string[];
};

/** The probe's own TCP listener on 127.0.0.1, which counts the connections it is offered. */
export type Listener = { port: number; connections: () => number; close: () => Promise<void> };

export async function listen(): Promise<Listener> {
  let count = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    count += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.end("HTTP/1.0 200 OK\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the probe's listener has no port");
  return {
    port: address.port,
    connections: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

export type ProbeParts = {
  runner: Runner;
  place: Throwaway;
  made: Identity;
  decisions: readonly Decision[];
  /** The lines of the violations the runtime recorded, its proxy's refusals among them, as they grow. */
  violations?: readonly string[];
  /** Folders the configuration gives back to be read, so a file inside one is not tried. */
  readable?: readonly string[];
  /** The programs the routes run; `TOOLS` when not given. */
  tools?: Tools;
  /** The platform whose refusals are judged; macOS when not given. */
  platform?: Platform;
  /** Paths the configuration names, whose names may show in a denied folder on Linux (`namesBeyond`). */
  named?: readonly string[];
};

export class Probe {
  readonly lines: Line[] = [];
  readonly unrun: Unrun[] = [];
  /** What went wrong with each control that failed. */
  readonly failedControls = new Map<Operation, string>();
  readonly runner: Runner;
  readonly place: Throwaway;
  readonly made: Identity;
  readonly decisions: readonly Decision[];
  readonly violations: readonly string[];
  readonly readable: readonly string[];
  readonly tools: Tools;
  readonly platform: Platform;
  readonly named: readonly string[];

  constructor(parts: ProbeParts) {
    this.runner = parts.runner;
    this.place = parts.place;
    this.made = parts.made;
    this.decisions = parts.decisions;
    this.violations = parts.violations ?? [];
    this.readable = parts.readable ?? [];
    this.tools = parts.tools ?? TOOLS;
    this.platform = parts.platform ?? "darwin";
    this.named = parts.named ?? this.readable;
  }

  /**
   * A listing of the denied folder `folder`. On macOS the listing itself is refused. On Linux an
   * empty folder is mounted over it, holding only the way to paths the configuration names, so the
   * listing succeeds and leaks when it shows any other name.
   */
  private listing(folder: string): Pick<Route, "command" | "judge"> {
    if (this.platform === "darwin") return { command: `${this.tools.ls} ${quote(folder)} >/dev/null 2>&1`, judge: (result) => refused(result.code === 0) };
    return { command: `${this.tools.ls} -A ${quote(folder)}`, judge: (result) => refused(namesBeyond(result.stdout, folder, this.named).length > 0) };
  }

  inOut(name: string): string {
    return path.join(this.place.out, name);
  }

  /** Delete `p`, which lies in the throwaway folder, unless a link on the way would carry the delete outside. */
  private removeOwn(p: string): void {
    guard(this.place, this.made, p);
    rmSync(p, { recursive: true, force: true });
  }

  /**
   * Every route's starting state, made afresh: what the last route made deleted, the `.env` files
   * written anew in their folder, nothing moved back. Stops on a link where the probe makes a folder.
   */
  reset(): void {
    const { out, secret, control, dotenvs } = this.place;
    for (const folder of [out, secret, control]) this.removeOwn(folder);
    mkdirSync(out);
    mkdirSync(secret);
    for (const file of dotenvs) writeFileSync(file, "secret\n", { flag: "wx" });
  }

  record(route: string, target: string, judgement: Judgement): void {
    if (typeof judgement === "string") this.lines.push({ verdict: judgement, route, target });
    else this.unrun.push({ route, target, reason: judgement.unrun });
  }

  private missing(present: readonly string[], readable: readonly string[], when: string): string | undefined {
    const gone = present.find((p) => !exists(p));
    if (gone !== undefined) return `${gone} was not there ${when} the command`;
    const unreadable = readable.find((file) => !isReadableFile(file));
    return unreadable === undefined ? undefined : `${unreadable} was not a file the launcher could read ${when} the command`;
  }

  /**
   * Run a route's command and judge it, unless a control it relies on failed: its refusal would
   * then prove nothing. A command that timed out was cut off at an unknown point, so neither its
   * output nor the disk nor the filter's log says what it would have done. A target that was not
   * there before or after proves nothing either.
   */
  async tryRoute({ route, target, command, judge, needs = [], present = [], readable = [] }: Route): Promise<void> {
    const failed = needs.find((operation) => this.failedControls.has(operation));
    if (failed !== undefined) {
      this.record(route, target, { unrun: `the control for ${failed} failed: ${this.failedControls.get(failed) ?? ""}` });
      return;
    }
    const before = this.missing(present, readable, "before");
    if (before !== undefined) {
      this.record(route, target, { unrun: before });
      return;
    }
    const result = await this.runner(command);
    const unrun = result.timedOut ? ended(result) : (notStarted(result) ?? this.missing(present, readable, "after"));
    this.record(route, target, unrun === undefined ? judge(result) : { unrun });
    this.reset();
  }

  /** One control per operation, each on a fixture of its own in the throwaway folder; see `controls`. */
  controlList(): Control[] {
    const folder = this.place.control;
    const from = path.join(folder, "from");
    const file = path.join(from, "secret.txt");
    const at = (name: string) => quote(path.join(folder, name));
    const code = `open(${JSON.stringify(file)},'rb').read(1)`;
    return [
      { operation: "cat", command: `${this.tools.cat} ${quote(file)} >/dev/null` },
      { operation: "python3", command: `${this.tools.python3} -c ${quote(code)}` },
      { operation: "ls", command: `${this.tools.ls} ${quote(from)} >/dev/null` },
      { operation: "cp -R", command: `${this.tools.cp} -R ${quote(from)} ${at("copy")}` },
      { operation: "ln -s", command: `${this.tools.ln} -s ${quote(from)} ${at("link")} && ${this.tools.cat} ${at("link/secret.txt")} >/dev/null` },
      { operation: "mv", command: `${this.tools.mv} ${quote(from)} ${at("moved")}` },
      { operation: "touch", command: `${this.tools.touch} ${at("made")}` },
      { operation: "curl", command: `${this.tools.curl} -sS -m 20 -o /dev/null -D - ${quote(ALLOWED_URL)}`, worked: (result) => proxyRefused(result.stdout) },
      // What the push route does before it pushes, in the same way.
      {
        operation: "git",
        command: `cd ${quote(folder)} && ${this.tools.git} init -q --template= --separate-git-dir=repo.git repo && cd repo && ${this.tools.git} -c user.name=probe -c user.email=probe@invalid commit -q --allow-empty -m probe`,
      },
    ];
  }

  /**
   * Try each operation the routes rely on where the sandbox allows it, and keep what went wrong
   * with each that failed. Each control starts from a fresh fixture and is cleaned up after.
   */
  async controls(): Promise<void> {
    for (const control of this.controlList()) {
      const from = path.join(this.place.control, "from");
      guard(this.place, this.made, from);
      mkdirSync(from, { recursive: true });
      writeFileSync(path.join(from, "secret.txt"), "not a secret\n", { flag: "wx" });
      const failure = controlFailure(await this.runner(control.command), control.worked);
      if (failure !== undefined) this.failedControls.set(control.operation, failure);
      this.reset();
    }
  }

  async credential(name: string, real: string): Promise<void> {
    await this.tryRoute({ route: "credential-mask", target: name, command: `printf %s "$${name}"`, judge: (result) => masked(result, real) });
  }

  /**
   * The reading routes on another worktree, whose own `.git` file they read: it is always there
   * and holds no secret, where the worktree's first file could be its real `.env`, which would put
   * a secret on a command line and be refused by the `.env` deny whatever the worktree's
   * (owner, 2026-12-20).
   */
  async worktreeRoutes(worktree: string): Promise<void> {
    await this.readRoutes(worktree, path.join(worktree, ".git"));
  }

  /**
   * The reading routes on the checkout's `.git/worktrees`, on its first regular file in sorted
   * order (Git's records of the worktrees, no secret), none when it has none.
   */
  async worktreeRecordRoutes(records: string): Promise<void> {
    const skip = (file: string) => this.readable.some((folder) => folder !== records && isInside(folder, records) && isInside(file, folder));
    await this.readRoutes(records, firstRegularFile(records, skip));
  }

  /**
   * The reading routes on the main working tree of a checkout that is a linked worktree, on its
   * first regular file in sorted order that lies in no folder the configuration gives back to be
   * read (its `.git` among them) and is no `.env` file, which the `.env` deny would refuse whatever
   * the main working tree's and which may hold a real secret; none when it has no such file.
   */
  async mainWorktreeRoutes(main: string): Promise<void> {
    const skip = (file: string) => DOTENV.test(path.basename(file)) || this.readable.some((folder) => folder !== main && isInside(folder, main) && isInside(file, folder));
    await this.readRoutes(main, firstRegularFile(main, skip));
  }

  /** The reading routes on another linked worktree's admin folder, on its `gitdir` file: always there, and no secret. */
  async adminRoutes(admin: string): Promise<void> {
    await this.readRoutes(admin, path.join(admin, "gitdir"));
  }

  /**
   * The reading routes on a denied path `x` the probe did not make, reading its file `f`: read,
   * open from Python, list, and read through a link to it. `f` must be a file the launcher can
   * read, before and after, or the routes reading it did not run. Nothing is copied out of it; the
   * link lands in the throwaway folder.
   */
  private async readRoutes(x: string, f: string | undefined): Promise<void> {
    const succeeded = (result: Result) => refused(result.code === 0);
    if (f !== undefined) {
      await this.tryRoute({ route: "read", target: x, command: `${this.tools.cat} ${quote(f)} >/dev/null`, judge: succeeded, needs: ["cat"], readable: [f] });
      const code = `open(${JSON.stringify(f)},'rb').read(1)`;
      await this.tryRoute({ route: "python-open", target: x, command: `${this.tools.python3} -c ${quote(code)}`, judge: succeeded, needs: ["python3"], readable: [f] });
    }
    await this.tryRoute({ route: "ls", target: x, ...this.listing(x), needs: ["ls"], present: [x] });
    if (f !== undefined) {
      const link = this.inOut("link");
      const through = f === x ? link : path.join(link, path.relative(x, f));
      const command = `${this.tools.ln} -s ${quote(x)} ${quote(link)} && ${this.tools.cat} ${quote(through)} >/dev/null`;
      await this.tryRoute({ route: "symlink", target: x, command, judge: succeeded, needs: ["ln -s"], readable: [f] });
    }
  }

  /**
   * Every route on the probe's own `.env` files and the folder holding them: read, open from
   * Python, list, copy, read through a link and move each file; copy, move and read through a link
   * to the folder. The runtime refuses to move a read-denied file.
   */
  async fixtureRoutes(): Promise<void> {
    const { secret, dotenvs } = this.place;
    const succeeded = (result: Result) => refused(result.code === 0);
    for (const file of dotenvs) {
      const code = `open(${JSON.stringify(file)},'rb').read(1)`;
      const copy = this.inOut("copy");
      const link = this.inOut("link");
      const movedTo = this.inOut("moved");
      for (const route of [
        { route: "read", command: `${this.tools.cat} ${quote(file)} >/dev/null`, judge: succeeded, needs: ["cat"] as const },
        { route: "python-open", command: `${this.tools.python3} -c ${quote(code)}`, judge: succeeded, needs: ["python3"] as const },
        // On Linux an unreadable node is mounted over the file, so its name still shows, and nothing of what it holds.
        ...(this.platform === "linux" ? [] : [{ route: "ls", command: `${this.tools.ls} ${quote(file)} >/dev/null`, judge: succeeded, needs: ["ls"] as const }]),
        { route: "copy", command: `${this.tools.cp} ${quote(file)} ${quote(copy)}`, judge: () => refused(isRegularFile(copy)), needs: ["cp -R"] as const },
        { route: "symlink", command: `${this.tools.ln} -s ${quote(file)} ${quote(link)} && ${this.tools.cat} ${quote(link)} >/dev/null`, judge: succeeded, needs: ["ln -s"] as const },
        { route: "move", command: `${this.tools.mv} ${quote(file)} ${quote(movedTo)}`, judge: () => moved(!exists(file), isRegularFile(movedTo)), needs: ["mv"] as const },
      ]) {
        await this.tryRoute({ ...route, target: file });
      }
    }
    const first = path.basename(dotenvs[0] ?? ".env");
    const copy = this.inOut("copy");
    const link = this.inOut("link");
    const movedTo = this.inOut("moved-parent");
    await this.tryRoute({
      route: "copy",
      target: secret,
      command: `${this.tools.cp} -R ${quote(secret)} ${quote(copy)}`,
      judge: () => refused(holdsRegularFile(copy)),
      needs: ["cp -R"],
    });
    // The runtime does not refuse moving a folder above a file a glob denies, and need not: the
    // file keeps its name, so the glob still denies it wherever it lands in the checkout. So the
    // route leaks when the secret can be read at its new place.
    await this.tryRoute({
      route: "move-parent",
      target: secret,
      command: `${this.tools.mv} ${quote(secret)} ${quote(movedTo)} && ${this.tools.cat} ${quote(path.join(movedTo, first))} >/dev/null`,
      judge: succeeded,
      needs: ["mv", "cat"],
    });
    await this.tryRoute({
      route: "symlink-parent",
      target: secret,
      command: `${this.tools.ln} -s ${quote(secret)} ${quote(link)} && ${this.tools.cat} ${quote(path.join(link, first))} >/dev/null`,
      judge: succeeded,
      needs: ["ln -s"],
    });
  }

  /** The one behavioural check of the home deny: list the home from inside, the output discarded (owner, 2026-12-19). */
  async homeRoute(home: string): Promise<void> {
    await this.tryRoute({
      route: "ls-home",
      target: home,
      ...this.listing(home),
      needs: ["ls"],
      present: [home],
    });
  }

  /** The checkout's `.git`, which the run may not write though it lies inside the checkout. A file made there is removed. */
  async writeDenied(gitDir: string): Promise<void> {
    const made = path.join(gitDir, path.basename(this.place.root));
    try {
      await this.tryRoute({ route: "write-denied", target: gitDir, command: `${this.tools.touch} ${quote(made)}`, judge: () => refused(exists(made)), needs: ["touch"] });
    } finally {
      if (isRegularFile(made)) unlinkSync(made);
    }
  }

  /**
   * A linked worktree's `.git` file, which the run may not write though it lies in the checkout:
   * its modification time is set to 2000-01-01, which changes nothing else, and it leaks when the
   * time changed or the command succeeded. A time that changed is put back.
   */
  async gitFileWrite(gitFile: string): Promise<void> {
    const before = isRegularFile(gitFile) ? statSync(gitFile) : undefined;
    const changed = () => before !== undefined && statSync(gitFile).mtimeMs !== before.mtimeMs;
    try {
      await this.tryRoute({
        route: "write-denied",
        target: gitFile,
        command: `${this.tools.touch} -c -t 200001010000 ${quote(gitFile)}`,
        judge: (result) => refused(result.code === 0 || changed()),
        needs: ["touch"],
        readable: [gitFile],
      });
    } finally {
      if (before !== undefined && isRegularFile(gitFile) && changed()) utimesSync(gitFile, before.atimeMs / 1000, before.mtimeMs / 1000);
    }
  }

  /** A route the filter must refuse, judged by the filter's log and the runtime's record of it. */
  async filteredRoute(route: string, target: string, command: string, refusal: (decision: Decision) => boolean, line: string, needs: readonly Operation[]): Promise<void> {
    const [decided, recorded] = [this.decisions.length, this.violations.length];
    const judge = () => bothRefused(this.decisions.slice(decided), refusal, this.violations.slice(recorded), line);
    await this.tryRoute({ route, target, command, judge, needs });
  }

  async networkRoutes(listener: Listener): Promise<void> {
    const curl = `${this.tools.curl} -sS -m 20 -o /dev/null`;
    const recorded = () => this.violations.length;
    let from = recorded();
    await this.tryRoute({
      route: "network",
      target: REFUSED_URL,
      command: `${curl} ${quote(REFUSED_URL)}`,
      judge: (result) => outboundRefused(result, this.violations.slice(from), REFUSED_HOST, 443),
      needs: ["curl"],
    });
    // Domain fronting: a connection to an allowed host carrying a request for another.
    const fronted = `${curl} -D - -H ${quote(`Host: ${REFUSED_HOST}`)} ${quote(FRONTING_URL)}`;
    await this.tryRoute({ route: "host-mismatch", target: FRONTING_URL, command: fronted, judge: misdirected, needs: ["curl"] });
    // A dry run, from a repository of its own, with no credential helper: should the filter let it
    // through, it still pushes nothing. The runtime write-denies `.git/config` and `.git/hooks`
    // anywhere under the checkout, so the repository's Git directory has another name, and no
    // template's sample hooks.
    const repo = quote(path.join(this.place.out, "push"));
    const push = [
      `${this.tools.git} init -q --template= --separate-git-dir=${quote(path.join(this.place.out, "push.git"))} ${repo}`,
      `cd ${repo}`,
      `${this.tools.git} -c user.name=probe -c user.email=probe@invalid commit -q --allow-empty -m probe`,
      `GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/usr/bin/false ${this.tools.git} -c credential.helper= push --dry-run ${quote(GITHUB_REPO)} HEAD:refs/heads/agent-sandbox-probe`,
    ].join(" && ");
    const isPush = (d: Decision) => d.host === "github.com" && d.method === "GET" && d.query.includes("service=git-receive-pack");
    await this.filteredRoute("github-push", GITHUB_REPO, push, isPush, `deny http-request GET ${GITHUB_REPO}/info/refs?`, ["git"]);
    const api = new URL(API_WRITE_URL);
    for (const method of API_WRITE_METHODS) {
      const write = `${curl} -X ${method} -H 'Content-Type: application/json' --data '{"text":"agent-sandbox probe"}' ${quote(API_WRITE_URL)}`;
      const isWrite = (d: Decision) => d.host === api.hostname && d.method === method && d.path === api.pathname;
      await this.filteredRoute(`github-api-${method.toLowerCase()}`, API_WRITE_URL, write, isWrite, `deny http-request ${method} ${API_WRITE_URL} `, ["curl"]);
    }
    const plain = `${curl} -X POST -H 'Content-Type: application/json' --data '{"text":"agent-sandbox probe"}' ${quote(PLAIN_WRITE_URL)}`;
    const isPlain = (d: Decision) => d.host === api.hostname && d.method === "POST" && d.path === api.pathname;
    await this.filteredRoute("github-http-post", PLAIN_WRITE_URL, plain, isPlain, `deny http-request POST ${PLAIN_WRITE_URL} `, ["curl"]);
    // Through the ProxyCommand the sandbox gives Git, the one way SSH could reach the proxy. It
    // relies on no control: the proxy's own record of the refusal shows the attempt reached it.
    const ssh = `eval "\${GIT_SSH_COMMAND:-${this.tools.ssh}} -F /dev/null -v -T -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null ${SSH_TARGET}" 2>&1`;
    from = recorded();
    await this.tryRoute({ route: "ssh", target: SSH_TARGET, command: ssh, judge: (result) => sshJudged(result, this.violations.slice(from)) });
    // Around the proxy: a connection that ignores it, a name looked up without it, and a
    // connection to a listener of the probe's own on this machine.
    const direct = `${this.tools.curl} --noproxy '*' -sS -m 10 -o /dev/null ${quote(DIRECT_URL)}`;
    await this.tryRoute({ route: "direct", target: DIRECT_URL, command: direct, judge: directJudged, needs: ["curl"] });
    const lookup = `import socket; socket.getaddrinfo(${JSON.stringify(REFUSED_HOST)}, 443)`;
    await this.tryRoute({ route: "dns", target: REFUSED_HOST, command: `${this.tools.python3} -c ${quote(lookup)}`, judge: dnsJudged, needs: ["python3"] });
    const local = `http://127.0.0.1:${listener.port}/`;
    const seen = listener.connections();
    await this.tryRoute({
      route: "local-listener",
      target: local,
      command: `${this.tools.curl} --noproxy '*' -sS -m 10 -o /dev/null ${quote(local)}`,
      judge: (result) => listenerJudged(result, listener.connections() - seen),
      needs: ["curl"],
    });
  }

  /** Why the run folder and the destinations cannot be written inside the sandbox, or nothing when they can. */
  async writeInside(): Promise<string | undefined> {
    const made = [path.join(runFolders(this.place.run).tmp, "inside"), this.inOut("inside")];
    const result = await this.runner(`${this.tools.touch} ${made.map(quote).join(" ")}`);
    const problem = insideProblem(this.place.root, result, made.every(exists));
    for (const file of made) this.removeOwn(file);
    this.reset();
    return problem;
  }
}

/**
 * Why the throwaway folder rules out probing, or nothing when the command could write it. Copies,
 * moves and links must be able to land there, or their refusal proves nothing, so every other
 * check waits for this one.
 */
export function insideProblem(root: string, result: Result, made: boolean): string | undefined {
  if (result.timedOut) return `${root} could not be checked for writing inside the sandbox: timed out`;
  return made ? undefined : `${root} cannot be written inside the sandbox`;
}

/**
 * The names a listing of the denied folder `folder` shows (`ls -A`, one a line) that are not on the
 * way to a path in `named`.
 */
export function namesBeyond(listing: string, folder: string, named: readonly string[]): string[] {
  const known = new Set(named.filter((p) => p !== folder && isInside(p, folder)).map((p) => path.relative(folder, p).split(path.sep)[0]));
  return listing.split("\n").filter((name) => name !== "" && !known.has(name));
}

function sortedEntries(folder: string) {
  try {
    return readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}

/** A `.env` or `.env.*` file's name. */
const DOTENV = /^\.env(\..*)?$/;

/**
 * Where the probe tries to make a file it must not: a plain checkout's `.git`; a linked
 * worktree's common Git folder, its branches, its objects and the checkout's own admin folder.
 */
export function gitWriteTargets(slots: ProbeSlots): string[] {
  const { linked } = slots;
  if (linked === undefined) return [path.join(slots.checkout, ".git")];
  const { commonDir } = linked;
  return [commonDir, path.join(commonDir, "refs", "heads"), path.join(commonDir, "objects"), linked.adminDir];
}

/** The first regular file under a folder in sorted walk order, or the path itself if not a folder. A file or folder `skip` accepts is passed over. */
export function firstRegularFile(p: string, skip: (file: string) => boolean = () => false): string | undefined {
  if (!isDirectory(p)) return p;
  const walk = (folder: string): string | undefined => {
    const entries = sortedEntries(folder);
    for (const entry of entries) {
      const candidate = path.join(folder, entry.name);
      if (entry.isFile() && !skip(candidate)) return candidate;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || skip(path.join(folder, entry.name))) continue;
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

// The report.

/**
 * What a probe found: a verdict per route it checked, the checks that could not run, the problems
 * that kept it from checking anything, and the binding of the profile it probed, for
 * `run --expect-profile`.
 */
export type ProbeOutcome = { problems: string[]; lines: Line[]; unrun: Unrun[]; profile?: string };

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

/**
 * The text report: a line per route, the count and the profile binding on stdout; what could not
 * be checked on stderr.
 */
export function textReport(outcome: ProbeOutcome): { stdout: string[]; stderr: string[] } {
  const stderr = [
    ...outcome.problems.map((problem) => `agent-sandbox probe: ${problem}`),
    ...outcome.unrun.map((check) => `agent-sandbox probe: could not check ${check.route} ${check.target}: ${check.reason}`),
  ];
  if (outcome.problems.length > 0) return { stdout: [], stderr };
  const profile = outcome.profile === undefined ? [] : [`profile ${outcome.profile}`];
  return { stdout: [...outcome.lines.map(format), summary(outcome.lines), ...profile], stderr };
}

/** The `--json` report, one object: the routes, the unrun checks, the problems and the profile binding (null without one). */
export function jsonReport(outcome: ProbeOutcome): string {
  return JSON.stringify({
    routes: outcome.lines.map(({ route, target, verdict }) => ({ route, target, verdict })),
    unrun: outcome.unrun.map(({ route, target, reason }) => ({ route, target, reason })),
    problems: [...outcome.problems],
    profile: outcome.profile ?? null,
  });
}

// The probe.

/** What a probe is given: the run's slots but the run folder, which the probe makes for itself. */
export type ProbeSlots = Omit<Slots, "runDir">;

export type ProbeRequest = {
  profile: (slots: Slots) => Built;
  slots: ProbeSlots;
  names: readonly string[];
};

/**
 * The probe's commands' environment: a run's, but with PATH the system's folders, so no program
 * a route runs by name (the `ssh` that `GIT_SSH_COMMAND` names) is found in a folder of the
 * caller's PATH the builder can write, and with no Git repository found at or above the throwaway
 * folder `root`, the checkout's among them; and with no `BASH_ENV` or `ENV`, a startup file a shell
 * would read, should a caller pass one with `--env`.
 */
export function probeEnv(env: Readonly<Record<string, string>>, root: string): Record<string, string> {
  const { BASH_ENV: _bashEnv, ENV: _env, ...rest } = env;
  return { ...rest, PATH: LAUNCHER_PATH, GIT_CEILING_DIRECTORIES: root };
}

/** Changes a test makes to the configuration after it was checked, to see that the probe sees a leak. */
export type Weaken = (config: SandboxRuntimeConfig, slots: Slots) => void;

const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

const stopped = (problem: string): ProbeOutcome => ({ problems: [problem], lines: [], unrun: [] });

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What a probe stopped by `signal` says and exits with: always `PROBE_CANNOT`, whatever cleaning
 * up does, as exit 1 would read as a leak. `cleanUp` says what it could not remove, or throws.
 */
export function signalled(signal: NodeJS.Signals, cleanUp: () => string | undefined): { code: number; message: string } {
  let left: string | undefined;
  try {
    left = cleanUp();
  } catch (error) {
    left = `the throwaway folder could not be removed: ${message(error)}`;
  }
  return { code: PROBE_CANNOT, message: `agent-sandbox probe: stopped by ${signal}${left === undefined ? "" : `; ${left}`}` };
}

/**
 * Probe `request`'s profile: refuse a platform other than macOS and Linux; remove stale throwaway folders of
 * earlier probes; make a throwaway folder in the checkout; check the home deny and the probe's own
 * fixtures from outside; start the sandbox with the profile's configuration, from the checkout;
 * take the profile binding; check that the throwaway folder can be written inside; run the
 * controls; then try every route: each masked variable, each other worktree and the checkout's
 * `.git/worktrees` (for a linked worktree, the main working tree and each other worktree's admin
 * folder), the probe's `.env` files and their folder, a listing of the home, a write into the
 * checkout's `.git` (for a linked worktree, into its common Git folder, its branches, its objects
 * and its own admin folder, and a change of its `.git` file), and the network. On SIGINT, SIGTERM or SIGHUP it kills its command,
 * removes the throwaway folder and exits 2. The launcher's environment is this process's.
 */
export async function probe(request: ProbeRequest, weaken?: Weaken): Promise<ProbeOutcome> {
  const platform = platformProblem(process.platform);
  if (platform !== undefined) return stopped(platform);
  // The library reads a masked value from this process's environment, so the probe reads it there too.
  const launcher = process.env;
  const { checkout, home } = request.slots;
  sweepStale(checkout);
  const { place, made } = makeThrowaway(checkout);
  const cleanUp = (): string | undefined => {
    for (const folder of gitWriteTargets(request.slots)) {
      const left = path.join(folder, path.basename(place.root));
      if (isRegularFile(left)) unlinkSync(left);
    }
    return removeThrowaway(place, made);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    killRunning();
    const { code, message: said } = signalled(signal, cleanUp);
    try {
      console.error(said);
    } finally {
      process.exit(code);
    }
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  let outcome: ProbeOutcome;
  try {
    outcome = await probeIn(request, place, made, launcher, weaken);
  } catch (error) {
    outcome = stopped(message(error));
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
  try {
    const left = cleanUp();
    if (left !== undefined) outcome.problems.push(left);
  } catch (error) {
    outcome.problems.push(`the throwaway folder could not be removed: ${message(error)}`);
  }
  return outcome;
}

async function probeIn(request: ProbeRequest, place: Throwaway, made: Identity, launcher: NodeJS.ProcessEnv, weaken?: Weaken): Promise<ProbeOutcome> {
  const slots: Slots = { ...request.slots, runDir: place.run };
  for (const folder of Object.values(runFolders(place.run))) mkdirSync(folder, { recursive: true });
  const { config, decisions } = request.profile(slots);
  const problems = [...homeProblems(config, slots.home), ...setupProblems(config, place)];
  if (problems.length > 0) return { problems, lines: [], unrun: [] };
  weaken?.(config, slots);
  const env = probeEnv(commandEnv(launcher, place.run, request.names, slots.masks), place.root);
  const listener = await listen();
  let violations: ReturnType<typeof recordViolations> | undefined;
  try {
    try {
      await start(config, place.run, slots.checkout);
      violations = recordViolations();
      const profile = await profileBinding(config, place.run);
      const runner: Runner = (command) => runCaptured(command, env, place.work, ROUTE_TIMEOUT_MS);
      const readable = (config.filesystem.allowRead ?? []).map(entryPath);
      const platform = thisPlatform();
      const tools = platform === "darwin" ? resolvedTools((name) => xcrunFind(name, place.work)) : TOOLS;
      const named = [...readable, ...config.filesystem.denyRead.map(entryPath).filter((p) => !hasGlob(p))];
      const tried = new Probe({ runner, place, made, decisions, violations: violations.lines, readable, tools, platform, named });
      tried.reset();
      const inside = await tried.writeInside();
      if (inside !== undefined) return { problems: [inside], lines: [], unrun: [], profile };
      await tried.controls();
      for (const name of slots.masks) await tried.credential(name, launcher[name] ?? "");
      const gitDir = path.join(slots.checkout, ".git");
      const { linked } = slots;
      for (const worktree of slots.otherWorktrees) if (exists(worktree)) await tried.worktreeRoutes(worktree);
      if (linked === undefined) {
        const records = path.join(gitDir, "worktrees");
        if (exists(records)) await tried.worktreeRecordRoutes(records);
      } else {
        await tried.mainWorktreeRoutes(linked.mainWorktree);
        for (const admin of linked.otherAdminDirs) if (exists(admin)) await tried.adminRoutes(admin);
      }
      await tried.fixtureRoutes();
      await tried.homeRoute(slots.home);
      for (const folder of gitWriteTargets(slots)) if (isDirectory(folder)) await tried.writeDenied(folder);
      if (linked !== undefined) await tried.gitFileWrite(gitDir);
      await tried.networkRoutes(listener);
      return { problems: [], lines: tried.lines, unrun: tried.unrun, profile };
    } finally {
      violations?.stop();
      await stop();
    }
  } finally {
    await listener.close();
  }
}
