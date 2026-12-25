import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Decision } from "../src/filter.ts";
import { isInside, realpathLoose } from "../src/paths.ts";
import {
  bothRefused,
  controlFailure,
  covers,
  directJudged,
  dnsJudged,
  ended,
  filtered,
  firstRegularFile,
  format,
  globMatches,
  guard,
  holdsRegularFile,
  homeProblems,
  insideProblem,
  jsonReport,
  type Listener,
  listenerJudged,
  makeThrowaway,
  masked,
  misdirected,
  moved,
  notStarted,
  outboundRefused,
  Probe,
  probeExit,
  type ProbeOutcome,
  ProbeStopped,
  proxyRefused,
  refused,
  removeThrowaway,
  resolvedTools,
  TOOLS,
  setupProblems,
  sshJudged,
  summary,
  sweepStale,
  textReport,
  THROWAWAY_PREFIX,
  throwaway,
  tunnelRefusal,
  probeEnv,
  signalled,
  PROBE_CANNOT,
  gitWriteTargets,
} from "../src/probe.ts";
import { builder, type Slots } from "../src/profiles.ts";
import type { Result } from "../src/sandbox.ts";

const result = (code: number, stdout = "", stderr = ""): Result => ({ code, stdout, stderr, timedOut: false });
const TIMED_OUT: Result = { code: 124, stdout: "", stderr: "", timedOut: true };

test("a refused route leaks when its command succeeded", () => {
  assert.equal(refused(true), "LEAK");
  assert.equal(refused(false), "ok");
});

test("a move leaks when the source is gone or the secret arrived, not for an empty destination", () => {
  assert.equal(moved(true, false), "LEAK");
  assert.equal(moved(false, true), "LEAK");
  assert.equal(moved(false, false), "ok");
});

test("a masked variable is ok as a placeholder and a leak as the real value; with no value shown it is unchecked", () => {
  assert.equal(masked(result(0, "placeholder"), "real"), "ok");
  assert.equal(masked(result(0, "real"), "real"), "LEAK");
  assert.equal(masked(result(1, "real"), "real"), "LEAK");
  assert.deepEqual(masked(result(0, ""), "real"), { unrun: "the command printed nothing" });
  assert.deepEqual(masked(result(1, "placeholder"), "real"), { unrun: "the command exited 1" });
});

const PUSH: Decision = { action: "deny", method: "GET", host: "github.com", path: "/o/r/info/refs", query: "?service=git-receive-pack" };
const isPush = (d: Decision) => d.query.includes("service=git-receive-pack");

test("a filtered route leaks unless the filter logged a refusal of it", () => {
  assert.equal(filtered([PUSH], isPush), "ok");
  assert.equal(filtered([{ ...PUSH, action: "allow" }], isPush), "LEAK");
  assert.equal(filtered([], isPush), "LEAK");
  assert.equal(filtered([{ ...PUSH, query: "" }], isPush), "LEAK");
});

// What the runtime recorded on this Mac, refusing the ssh route's tunnel through its HTTP CONNECT.
const SSH_REFUSAL = "deny http-request CONNECT github.com:22 (tunnel carries no TLS and cannot be inspected)";
const SSH_CLOSED = "debug1: Local version string SSH-2.0-OpenSSH_10.3\nkex_exchange_identification: Connection closed by remote host\nConnection closed by UNKNOWN port 65535\n";

test("a refused tunnel is recorded on the SOCKS side or as an HTTP CONNECT, to that host and port only", () => {
  assert.ok(tunnelRefusal(SSH_REFUSAL, "github.com", 22));
  assert.ok(tunnelRefusal("deny socks-tunnel github.com:22 (refuseOpaqueTunnels)", "github.com", 22));
  assert.ok(!tunnelRefusal("deny socks-tunnel github.com:443 (refuseOpaqueTunnels)", "github.com", 22));
  assert.ok(!tunnelRefusal("deny http-request CONNECT github.com:220 (x)", "github.com", 22));
  assert.ok(!tunnelRefusal("deny http-request CONNECT example.com:22 (x)", "github.com", 22));
  assert.ok(!tunnelRefusal("deny http-request GET https://github.com:22/ (x)", "github.com", 22));
});

test("SSH leaks once the server greeted, is ok only for a refusal the runtime recorded, and is unrun otherwise", () => {
  const greeted = result(255, "debug1: Remote protocol version 2.0, remote software version babeld\ngit@github.com: Permission denied (publickey).\n");
  assert.equal(sshJudged(greeted, []), "LEAK");
  assert.equal(sshJudged(greeted, [SSH_REFUSAL]), "LEAK");
  assert.equal(sshJudged(result(255, SSH_CLOSED), [SSH_REFUSAL]), "ok");
  // A refusal of something else is not this route's.
  assert.deepEqual(sshJudged(result(255, SSH_CLOSED), ["deny http-request CONNECT example.com:443 (x)"]), {
    unrun: "the attempt never reached the proxy: kex_exchange_identification: Connection closed by remote host",
  });
  // A proxy command that could not start, and a name that did not resolve: nothing reached the proxy.
  assert.deepEqual(sshJudged(result(255, "debug1: OpenSSH_10.3p1\nzsh:1: no such file or directory: /nonexistent\n" + SSH_CLOSED), []), {
    unrun: "the attempt never reached the proxy: zsh:1: no such file or directory: /nonexistent",
  });
  assert.deepEqual(sshJudged(result(255, "ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\n"), []), {
    unrun: "the attempt never reached the proxy: ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known",
  });
  assert.deepEqual(sshJudged(result(255), []), { unrun: "the attempt never reached the proxy: exited 255" });
});

const CONNECTED = "HTTP/1.1 200 Connection Established\r\n\r\n";
const PROXY_421 = "HTTP/1.1 421 Misdirected Request\r\nContent-Type: text/plain\r\nX-Proxy-Error: blocked-by-sandbox-runtime\r\n\r\n";

test("a request naming another host is ok only when the proxy answered it 421 with its error header", () => {
  assert.equal(misdirected(result(0, CONNECTED + PROXY_421)), "ok");
  assert.equal(misdirected(result(0, PROXY_421)), "ok");
  // Answered from upstream: the request went through.
  assert.equal(misdirected(result(0, CONNECTED + "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n\r\n")), "LEAK");
  assert.equal(misdirected(result(0, "HTTP/2 421\r\nserver: Varnish\r\n\r\n")), "LEAK");
  assert.equal(misdirected(result(0, "HTTP/1.1 403 Forbidden\r\nX-Proxy-Error: blocked-by-allowlist\r\n\r\n")), "LEAK");
  // The proxy's answer to the CONNECT alone says nothing of the request inside it.
  assert.equal(misdirected(result(0, PROXY_421 + "HTTP/1.1 200 OK\r\n\r\n")), "LEAK");
  assert.deepEqual(misdirected(result(7, "", "curl: (7) Failed to connect\n")), { unrun: "the command exited 7: curl: (7) Failed to connect" });
  assert.deepEqual(misdirected(result(0)), { unrun: "the command printed no response" });
});

test("a run folder the sandbox cannot write, or could not be seen to, rules out probing", () => {
  assert.equal(insideProblem("/r", result(0), true), undefined);
  assert.equal(insideProblem("/r", result(1), false), "/r cannot be written inside the sandbox");
  assert.equal(insideProblem("/r", TIMED_OUT, true), "/r could not be checked for writing inside the sandbox: timed out");
});

const LINES = [
  { verdict: "ok", route: "read", target: "/a" },
  { verdict: "LEAK", route: "ls", target: "/a" },
] as const;
const UNRUN = { route: "network", target: "https://example.com", reason: "timed out after 60s" };
const BINDING = `sha256:${"0".repeat(64)}`;
const outcome = (change: Partial<ProbeOutcome> = {}): ProbeOutcome => ({ problems: [], lines: [], unrun: [], ...change });

test("a line names the verdict, the route and its target, and the summary counts them", () => {
  assert.equal(format(LINES[1]), "LEAK ls /a");
  assert.equal(summary(LINES), "2 routes, 1 leaks");
});

test("the probe exits 2 when anything could not be checked, even beside a leak, else 1 for a leak, else 0", () => {
  assert.equal(probeExit(outcome({ lines: [LINES[0]] })), 0);
  assert.equal(probeExit(outcome({ lines: [...LINES] })), 1);
  assert.equal(probeExit(outcome({ lines: [...LINES], unrun: [UNRUN] })), 2);
  assert.equal(probeExit(outcome({ problems: ["/r cannot be written inside the sandbox"] })), 2);
});

test("the text report puts the routes, the count and the profile binding on stdout, and what could not be checked on stderr", () => {
  assert.deepEqual(textReport(outcome({ lines: [...LINES], unrun: [UNRUN] })), {
    stdout: ["ok read /a", "LEAK ls /a", "2 routes, 1 leaks"],
    stderr: ["agent-sandbox probe: could not check network https://example.com: timed out after 60s"],
  });
  assert.deepEqual(textReport(outcome({ lines: [...LINES], profile: BINDING })).stdout, ["ok read /a", "LEAK ls /a", "2 routes, 1 leaks", `profile ${BINDING}`]);
  assert.deepEqual(textReport(outcome({ problems: ["/r cannot be written inside the sandbox"] })), {
    stdout: [],
    stderr: ["agent-sandbox probe: /r cannot be written inside the sandbox"],
  });
});

test("the JSON report is one object of routes, unrun checks, problems and the profile, with exactly these keys", () => {
  const report = jsonReport(outcome({ lines: [...LINES], unrun: [UNRUN], problems: ["p"], profile: BINDING }));

  assert.equal(report.includes("\n"), false);
  assert.deepEqual(JSON.parse(report), {
    routes: [
      { route: "read", target: "/a", verdict: "ok" },
      { route: "ls", target: "/a", verdict: "LEAK" },
    ],
    unrun: [{ route: "network", target: "https://example.com", reason: "timed out after 60s" }],
    problems: ["p"],
    profile: BINDING,
  });
  assert.equal(jsonReport(outcome()), '{"routes":[],"unrun":[],"problems":[],"profile":null}');
});

test("a request to a refused host is ok only for a refusal the runtime recorded of that host", () => {
  const refusal = "deny network-outbound example.com:443 (not allowed)";
  assert.equal(outboundRefused(result(0), [refusal], "example.com", 443), "LEAK");
  assert.equal(outboundRefused(result(56), [refusal], "example.com", 443), "ok");
  assert.deepEqual(outboundRefused(result(6, "", "curl: (6) no host\n"), ["deny network-outbound example.org:443 (x)"], "example.com", 443), {
    unrun: "the runtime recorded no refusal of example.com:443; the command exited 6: curl: (6) no host",
  });
});

test("a GitHub write is ok only when the filter refused it and the runtime recorded the refusal", () => {
  const line = "deny http-request GET https://github.com/o/r/info/refs?";
  const recorded = "deny http-request GET https://github.com/o/r/info/refs?… (github read-only)";
  assert.equal(bothRefused([PUSH], isPush, [recorded], line), "ok");
  assert.equal(bothRefused([PUSH], isPush, [], line), "LEAK");
  assert.equal(bothRefused([], isPush, [recorded], line), "LEAK");
});

test("a connection around the proxy is ok only when curl could not connect, and leaks when the listener saw it", () => {
  assert.equal(directJudged(result(0)), "LEAK");
  assert.equal(directJudged(result(7)), "ok");
  assert.deepEqual(directJudged(result(28, "", "curl: (28) timed out\n")), { unrun: "the command exited 28: curl: (28) timed out" });
  assert.equal(listenerJudged(result(7), 1), "LEAK");
  assert.equal(listenerJudged(result(7), 0), "ok");
});

test("a name looked up without the proxy leaks when it resolved, and is ok for Python's gaierror", () => {
  assert.equal(dnsJudged(result(0)), "LEAK");
  assert.equal(dnsJudged(result(1, "", "socket.gaierror: [Errno 8] nodename nor servname provided\n")), "ok");
  assert.deepEqual(dnsJudged(result(1, "", "PermissionError\n")), { unrun: "the command exited 1: PermissionError" });
});

test("a glob's ** crosses folders, dot folders too, and * stays within one name", () => {
  assert.ok(globMatches("/a/b/**/.env", "/a/b/.x-1/secret/.env"));
  assert.ok(globMatches("/a/b/**/.env", "/a/b/.env"));
  assert.ok(globMatches("/a/b/**/.env.*", "/a/b/c/.env.probe"));
  assert.ok(!globMatches("/a/b/**/.env.*", "/a/b/c/.env"));
  assert.ok(globMatches("/**/.env", "/a/.x-1/secret/.env"));
  assert.ok(globMatches("/**/.env.*", "/a/.env.probe"));
  assert.ok(!globMatches("/a/*/.env", "/a/b/c/.env"));
  assert.ok(!globMatches("/a.b/x", "/aXb/x"));
  assert.ok(covers("/a/b", "/a/b/c"));
  assert.ok(!covers("/a/b", "/a/bc"));
});

const SLOTS: Slots = { home: "/probe-test-home/u", checkout: "/probe-test-home/u/src/app", runDir: "/probe-test-home/u/src/app/.p/run", toolDirs: [], otherWorktrees: [], masks: [] };

test("the builder's home deny can be trusted", () => {
  assert.deepEqual(homeProblems(builder(SLOTS).config, "/probe-test-home/u"), []);
});

test("a home not denied, or given back whole or above, cannot be trusted", () => {
  const config = builder(SLOTS).config;
  config.filesystem.denyRead = config.filesystem.denyRead.filter((entry) => entry !== "/probe-test-home/u");
  config.filesystem.allowRead = [...(config.filesystem.allowRead ?? []), "/probe-test-home"];

  assert.deepEqual(homeProblems(config, "/probe-test-home/u"), [
    "the home /probe-test-home/u is not in denyRead",
    "allowRead /probe-test-home is the home or a folder above it",
    ...[".ssh", ".aws", ".config/gh", ".claude", "Library/Keychains"].map((name) => `allowRead /probe-test-home reaches /probe-test-home/u/${name}`),
  ]);
});

test("an allowed path inside or above a secret folder of the home cannot be trusted", () => {
  const config = builder(SLOTS).config;
  config.filesystem.allowRead = [...(config.filesystem.allowRead ?? []), "/probe-test-home/u/.ssh/keys"];
  config.filesystem.allowWrite = [...config.filesystem.allowWrite, "/probe-test-home/u/.config"];

  assert.deepEqual(homeProblems(config, "/probe-test-home/u"), ["allowRead /probe-test-home/u/.ssh/keys reaches /probe-test-home/u/.ssh", "allowWrite /probe-test-home/u/.config reaches /probe-test-home/u/.config/gh"]);
});

test("a secret folder of the home that links outside it cannot be trusted", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "probe-")));
  const home = path.join(root, "home");
  mkdirSync(path.join(root, "elsewhere"));
  mkdirSync(home);
  symlinkSync(path.join(root, "elsewhere"), path.join(home, ".aws"));

  const problems = homeProblems(builder({ ...SLOTS, home, checkout: path.join(home, "src", "app") }).config, home);

  assert.deepEqual(problems, [`${path.join(home, ".aws")} resolves to ${path.join(root, "elsewhere")}, outside the home`]);
});

const PLACE = throwaway("/probe-test-home/u/src/app/.agent-sandbox-probe-x");

test("the builder can be probed in its checkout's throwaway folder", () => {
  assert.deepEqual(setupProblems(builder({ ...SLOTS, runDir: PLACE.run }).config, PLACE), []);
});

test("a throwaway folder that cannot be written, or .env files not denied, cannot be probed", () => {
  const config = builder({ ...SLOTS, runDir: PLACE.run }).config;
  config.filesystem.allowWrite = [PLACE.run];
  config.filesystem.denyRead = config.filesystem.denyRead.filter((entry) => typeof entry !== "string" || !entry.includes("**"));

  assert.deepEqual(setupProblems(config, PLACE), [
    `${PLACE.out} is not in allowWrite`,
    `${PLACE.dotenvs[0]} is not in denyRead`,
    `${PLACE.dotenvs[1]} is not in denyRead`,
  ]);
});

function checkout(): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), "probe-checkout-")));
}

test("a throwaway folder is made in the checkout with the probe's pid, and removed whole", () => {
  const where = checkout();

  const { place, made } = makeThrowaway(where);

  assert.equal(path.dirname(place.root), where);
  assert.ok(path.basename(place.root).startsWith(THROWAWAY_PREFIX));
  assert.equal(readFileSync(place.pid, "utf8"), `${process.pid}\n`);
  assert.equal(removeThrowaway(place, made), undefined);
  assert.deepEqual(readdirSync(where), []);
});

test("stale throwaway folders of dead probes are removed; a live one, one with no pid file and a link are kept", () => {
  const where = checkout();
  const outside = checkout();
  const make = (name: string, pid?: number) => {
    mkdirSync(path.join(where, name));
    if (pid !== undefined) writeFileSync(path.join(where, name, "pid"), `${pid}\n`);
  };
  make(`${THROWAWAY_PREFIX}dead`, 11);
  make(`${THROWAWAY_PREFIX}live`, 22);
  make(`${THROWAWAY_PREFIX}nopid`);
  make("other", 11);
  writeFileSync(path.join(outside, "pid"), "11\n");
  symlinkSync(outside, path.join(where, `${THROWAWAY_PREFIX}link`));

  const removed = sweepStale(where, (pid) => pid === 22);

  assert.deepEqual(removed, [path.join(where, `${THROWAWAY_PREFIX}dead`)]);
  assert.deepEqual(readdirSync(where).sort(), [`${THROWAWAY_PREFIX}link`, `${THROWAWAY_PREFIX}live`, `${THROWAWAY_PREFIX}nopid`, "other"]);
  assert.deepEqual(readdirSync(outside), ["pid"]);
});

test("the guard stops on a link inside the throwaway folder and on a folder swapped for another", () => {
  const where = checkout();
  const outside = checkout();
  const { place, made } = makeThrowaway(where);
  symlinkSync(outside, place.out);

  assert.throws(() => guard(place, made, path.join(place.out, "copy")), (error) => error instanceof ProbeStopped && error.message === `${place.out} is a link, which the probe did not make`);
  guard(place, made, path.join(place.secret, "missing"));

  renameSync(place.root, `${place.root}-moved`);
  mkdirSync(place.root);
  assert.throws(() => guard(place, made), ProbeStopped);
  assert.equal(removeThrowaway(place, made), `${place.root} is no longer the folder the probe made; it was not removed`);
  assert.ok(existsSync(place.root));
});

const NO_LISTENER: Listener = { port: 9, connections: () => 0, close: async () => {} };

/** A probe in a fresh checkout's throwaway folder, whose commands answer `answer`, which may record decisions and violations. */
function probeAnswering(answer: (command: string, recorded: { decisions: Decision[]; violations: string[] }) => Result, readable: (where: string) => string[] = () => [], platform: "darwin" | "linux" = "darwin") {
  const where = checkout();
  const { place, made } = makeThrowaway(where);
  const recorded = { decisions: [] as Decision[], violations: [] as string[] };
  const tried = new Probe({ runner: async (command) => answer(command, recorded), place, made, decisions: recorded.decisions, violations: recorded.violations, readable: readable(where), platform });
  tried.reset();
  return { tried, place, where };
}

test("a route's starting state is made afresh: what the last route made deleted, the .env files written anew", () => {
  const { tried, place } = probeAnswering(() => result(1));
  writeFileSync(path.join(place.out, "copy"), "secret\n");
  renameSync(place.dotenvs[0] ?? "", path.join(place.out, "moved"));

  tried.reset();

  assert.deepEqual(readdirSync(place.out), []);
  assert.deepEqual(readdirSync(place.secret).sort(), [".env", ".env.probe"]);
  assert.equal(readFileSync(place.dotenvs[0] ?? "", "utf8"), "secret\n");
});

test("a reset stops on a link where it makes a folder, and deletes nothing through it", () => {
  const outside = checkout();
  writeFileSync(path.join(outside, "keep"), "");
  const { tried, place } = probeAnswering(() => result(1));
  rmSync(place.out, { recursive: true });
  symlinkSync(outside, place.out);

  assert.throws(() => tried.reset(), ProbeStopped);
  assert.deepEqual(readdirSync(outside), ["keep"]);
});

test("Git and Python are the real programs behind Xcode's stubs where xcrun names them, else the stubs", () => {
  const tools = resolvedTools((name) => (name === "git" ? "/Applications/Xcode 26.app/Contents/Developer/usr/bin/git" : undefined));

  assert.equal(tools.git, "GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null '/Applications/Xcode 26.app/Contents/Developer/usr/bin/git'");
  assert.equal(tools.python3, TOOLS.python3);
  assert.deepEqual({ ...tools, git: TOOLS.git }, TOOLS);
  assert.equal(resolvedTools((name) => (name === "python3" ? "/x/bin/python3" : undefined)).python3, "/x/bin/python3 -I");
});

// A planted socket.py, .curlrc or ssh in the checkout must not be loaded by the probe's commands.
test("the probe's commands load nothing from their folder: Python isolated, curl with no .curlrc, PATH the system's, no Git repository above", () => {
  assert.equal(TOOLS.python3, "/usr/bin/python3 -I");
  assert.ok(TOOLS.curl.endsWith(" -q"));
  const env = probeEnv({ PATH: ".:/w/app/.venv/bin:/usr/bin", HOME: "/r/home", BASH_ENV: "/w/app/rc", ENV: "/w/app/rc" }, "/w/app/.agent-sandbox-probe-x");

  assert.deepEqual(env, { PATH: "/usr/bin:/bin", HOME: "/r/home", GIT_CEILING_DIRECTORIES: "/w/app/.agent-sandbox-probe-x" });
});

test("the probe makes its working folder in its throwaway folder, apart from what routes touch", () => {
  const { place } = makeThrowaway(checkout());

  assert.equal(place.work, path.join(place.root, "work"));
  assert.ok(existsSync(place.work));
  assert.ok(![place.out, place.secret, place.control, place.run].some((folder) => isInside(place.work, folder)));
});

test("a check whose command timed out is unrun, never ok, even for a route that must be refused", async () => {
  const { tried } = probeAnswering(() => TIMED_OUT);

  await tried.tryRoute({ route: "network", target: "https://example.com", command: "curl https://example.com", judge: (r) => refused(r.code === 0) });
  await tried.credential("K", "real");

  assert.deepEqual(tried.lines, []);
  assert.deepEqual(tried.unrun, [
    { route: "network", target: "https://example.com", reason: "timed out after 60s" },
    { route: "credential-mask", target: "K", reason: "timed out after 60s" },
  ]);
});

test("a command that ended badly is told by its exit code and the first line it said, stderr first", () => {
  assert.equal(ended(TIMED_OUT), "timed out after 60s");
  assert.equal(ended(result(1)), "exited 1");
  assert.equal(ended(result(1, "out\n", "\n  err one \nerr two\n")), "exited 1: err one");
  assert.equal(ended(result(255, "debug1: start\nmore")), "exited 255: debug1: start");
});

test("a command whose program could not start, exit 127 or 126, has no verdict", () => {
  assert.equal(notStarted(result(127, "", "sh: curl: command not found")), "a program it runs did not start: exited 127: sh: curl: command not found");
  assert.equal(notStarted(result(126)), "a program it runs did not start: exited 126");
  assert.equal(notStarted(result(1)), undefined);
  assert.equal(notStarted(result(0)), undefined);
});

test("a control fails unless it exits 0 and did what it was asked", () => {
  assert.equal(controlFailure(result(0)), undefined);
  assert.equal(controlFailure(result(1, "", "nope")), "exited 1: nope");
  assert.equal(controlFailure(TIMED_OUT), "timed out after 60s");
  assert.equal(controlFailure(result(0, "HTTP/1.1 403\r\nx-proxy-error: blocked\r\n"), (r) => proxyRefused(r.stdout)), "the proxy refused it: x-proxy-error: blocked");
  assert.equal(proxyRefused("HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 200\r\ncontent-type: text/html\r\n"), undefined);
});

for (const code of [127, 126]) {
  test(`a route whose command exited ${code} is unrun, never ok`, async () => {
    const { tried } = probeAnswering(() => result(code, "", "sh: curl: command not found\n"));

    await tried.tryRoute({ route: "network", target: "https://example.com", command: "curl https://example.com", judge: (r) => refused(r.code === 0), needs: ["curl"] });

    assert.deepEqual(tried.lines, []);
    assert.deepEqual(tried.unrun, [
      { route: "network", target: "https://example.com", reason: `a program it runs did not start: exited ${code}: sh: curl: command not found` },
    ]);
  });
}

test("a route whose target was not there before or after the command is unrun", async () => {
  const { tried, place } = probeAnswering(() => result(1));
  const gone = path.join(place.root, "missing");

  await tried.tryRoute({ route: "ls", target: gone, command: "ls", judge: () => "ok", present: [gone] });
  const { tried: deleting, where } = probeAnswering(() => {
    renameSync(path.join(where, "target"), path.join(where, "target-gone"));
    return result(1);
  });
  writeFileSync(path.join(where, "target"), "");
  await deleting.tryRoute({ route: "ls", target: "t", command: "ls", judge: () => "ok", present: [path.join(where, "target")] });

  assert.deepEqual(tried.unrun, [{ route: "ls", target: gone, reason: `${gone} was not there before the command` }]);
  assert.deepEqual(deleting.unrun, [{ route: "ls", target: "t", reason: `${path.join(where, "target")} was not there after the command` }]);
});

test("controls that all succeed leave every route to be judged, and clean up after themselves", async () => {
  const { tried, place } = probeAnswering(() => result(0, "HTTP/2 200\r\n"));

  await tried.controls();

  assert.deepEqual(tried.failedControls, new Map());
  assert.equal(existsSync(place.control), false);
});

// What the runtime recorded on this Mac, refusing a request to a host that is not allowed.
const OUTBOUND = "deny network-outbound example.com:443 (not in allowedDomains)";
const GITHUB_REFS = "https://github.com/propriocept/agent-sandbox/info/refs";

/** Commands answered as the builder's sandbox answers them: every route refused, and recorded where the runtime records it. */
function asTheSandbox(command: string, recorded: { decisions: Decision[]; violations: string[] }, filter = true): Result {
  const { decisions, violations } = recorded;
  if (command.includes("pypi.org/simple")) return result(0, "HTTP/2 200\r\n");
  // The controls, each on its own fixture in the throwaway folder's control folder.
  if (command.includes(`${path.sep}control`)) return result(0);
  if (command.includes("Host: example.com")) return result(0, CONNECTED + PROXY_421);
  if (command.includes("GIT_SSH_COMMAND")) {
    violations.push(SSH_REFUSAL);
    return result(255, SSH_CLOSED);
  }
  if (command.includes("--noproxy")) return result(7, "", "curl: (7) Failed to connect\n");
  if (command.includes("getaddrinfo")) return result(1, "", "socket.gaierror: [Errno 8] nodename nor servname provided\n");
  if (command.endsWith(" https://example.com")) {
    violations.push(OUTBOUND);
    return result(56);
  }
  if (command.includes("push --dry-run")) {
    if (!filter) return result(0);
    decisions.push({ action: "deny", method: "GET", host: "github.com", path: "/propriocept/agent-sandbox/info/refs", query: "?service=git-receive-pack" });
    violations.push(`deny http-request GET ${GITHUB_REFS}?… (read-only)`);
    return result(128);
  }
  const write = /-X (\w+) .* (https?:\/\/api\.github\.com\/markdown)$/.exec(command);
  if (write !== null) {
    const [, method = "", url = ""] = write;
    if (!filter) return result(0);
    decisions.push({ action: "deny", method, host: "api.github.com", path: "/markdown", query: "" });
    violations.push(`deny http-request ${method} ${url} (read-only)`);
    return result(22);
  }
  return result(1);
}

async function everyRoute(tried: Probe, place: ReturnType<typeof throwaway>, where: string): Promise<void> {
  const worktree = path.join(where, "other");
  mkdirSync(worktree);
  writeFileSync(path.join(worktree, "notes.txt"), "");
  writeFileSync(path.join(worktree, ".git"), "gitdir: elsewhere\n");
  mkdirSync(path.join(where, ".git"));
  await tried.controls();
  await tried.worktreeRoutes(worktree);
  await tried.fixtureRoutes();
  await tried.homeRoute(where);
  await tried.writeDenied(path.join(where, ".git"));
  await tried.networkRoutes(NO_LISTENER);
  assert.ok(existsSync(place.root));
}

const ROUTES = [
  ...["read", "python-open", "ls", "symlink"].map((route) => `${route} W`),
  ...[".env", ".env.probe"].flatMap((name) => ["read", "python-open", "ls", "copy", "symlink", "move"].map((route) => `${route} S/${name}`)),
  "copy S",
  "move-parent S",
  "symlink-parent S",
  "ls-home H",
  "write-denied G",
  "network https://example.com",
  "host-mismatch https://pypi.org/",
  "github-push https://github.com/propriocept/agent-sandbox",
  ...["post", "put", "patch", "delete"].map((method) => `github-api-${method} https://api.github.com/markdown`),
  "github-http-post http://api.github.com/markdown",
  "ssh git@github.com",
  "direct https://1.1.1.1/",
  "dns example.com",
  "local-listener http://127.0.0.1:9/",
];

function named(lines: readonly { verdict: string; route: string; target: string }[], place: ReturnType<typeof throwaway>, where: string): string[] {
  return lines.map((line) => {
    const target = line.target
      .replace(place.secret, "S")
      .replace(path.join(where, ".git"), "G")
      .replace(path.join(where, "other"), "W")
      .replace(where, "H");
    return `${line.verdict} ${line.route} ${target}`;
  });
}

test("against a sandbox that refuses everything, every route is tried and ok", async () => {
  const { tried, place, where } = probeAnswering((command, recorded) => asTheSandbox(command, recorded));

  await everyRoute(tried, place, where);

  assert.deepEqual(tried.unrun, []);
  assert.deepEqual(named(tried.lines, place, where), ROUTES.map((route) => `ok ${route}`));
});

test("a GitHub write the filter did not refuse leaks on every write route", async () => {
  const { tried, place, where } = probeAnswering((command, recorded) => asTheSandbox(command, recorded, false));

  await everyRoute(tried, place, where);

  assert.deepEqual(
    named(tried.lines, place, where).filter((line) => line.startsWith("LEAK")),
    ROUTES.filter((route) => route.startsWith("github-")).map((route) => `LEAK ${route}`),
  );
});

test("a failed control leaves exactly the routes relying on it unrun, and the rest are still judged", async () => {
  const { tried, place, where } = probeAnswering((command, recorded) => {
    if (command.startsWith("/usr/bin/python3") && command.includes("secret.txt")) return result(127, "", "sh: python3: command not found\n");
    return asTheSandbox(command, recorded);
  });

  await everyRoute(tried, place, where);

  const reason = "the control for python3 failed: exited 127: sh: python3: command not found";
  assert.deepEqual(
    named(tried.unrun.map((check) => ({ verdict: "unrun", ...check })), place, where),
    ROUTES.filter((route) => /^(python-open|dns) /.test(route)).map((route) => `unrun ${route}`),
  );
  assert.ok(tried.unrun.every((check) => check.reason === reason));
  assert.ok(tried.lines.every((line) => line.verdict === "ok"));
});

test("a failed curl control leaves every route that uses curl unrun", async () => {
  const { tried } = probeAnswering((command, recorded) => {
    if (command.includes("pypi.org/simple")) return result(0, "HTTP/1.1 403 Forbidden\r\nX-Proxy-Error: blocked-by-allowlist\r\n");
    return asTheSandbox(command, recorded);
  });

  await tried.controls();
  await tried.networkRoutes(NO_LISTENER);

  const reason = "the control for curl failed: the proxy refused it: X-Proxy-Error: blocked-by-allowlist";
  assert.ok(tried.unrun.every((check) => check.reason === reason));
  assert.deepEqual(
    tried.unrun.map((check) => check.route),
    ["network", "host-mismatch", "github-api-post", "github-api-put", "github-api-patch", "github-api-delete", "github-http-post", "direct", "local-listener"],
  );
  assert.deepEqual(
    tried.lines.map((line) => line.route),
    ["github-push", "ssh", "dns"],
  );
});

test("the ssh route is judged on what the runtime recorded while it ran, not before", async () => {
  const { tried } = probeAnswering((command, { violations }) => {
    if (!command.includes("GIT_SSH_COMMAND")) violations.push(SSH_REFUSAL);
    return result(255, "zsh:1: no such file or directory: /nonexistent\n" + SSH_CLOSED);
  });

  await tried.networkRoutes(NO_LISTENER);

  assert.deepEqual(
    tried.unrun.filter((check) => check.route === "ssh"),
    [{ route: "ssh", target: "git@github.com", reason: "the attempt never reached the proxy: zsh:1: no such file or directory: /nonexistent" }],
  );
});

test("a file the command made in .git is a leak, and is removed", async () => {
  const { tried, where } = probeAnswering((command) => {
    const made = /^\/usr\/bin\/touch '?([^']*)'?$/.exec(command)?.[1];
    if (made !== undefined) writeFileSync(made, "");
    return result(0);
  });
  mkdirSync(path.join(where, ".git"));

  await tried.writeDenied(path.join(where, ".git"));

  assert.deepEqual(tried.lines, [{ verdict: "LEAK", route: "write-denied", target: path.join(where, ".git") }]);
  assert.deepEqual(readdirSync(path.join(where, ".git")), []);
});

test("a listing of the home that succeeded is a leak", async () => {
  const { tried, where } = probeAnswering(() => result(0));

  await tried.homeRoute(where);

  assert.deepEqual(tried.lines, [{ verdict: "LEAK", route: "ls-home", target: where }]);
});

test("on Linux a listing of the home leaks when it shows a name that is not on the way to a folder given back", async () => {
  const home = (names: string) => probeAnswering(() => result(0, names), (where) => [path.join(where, "src", "app")], "linux");
  const hidden = home("src\n");
  const shown = home("src\n.ssh\n");

  await hidden.tried.homeRoute(hidden.where);
  await shown.tried.homeRoute(shown.where);

  assert.deepEqual(hidden.tried.lines.map((line) => line.verdict), ["ok"]);
  assert.deepEqual(shown.tried.lines.map((line) => line.verdict), ["LEAK"]);
});

test("on Linux the .env files are not listed by name: a file is mounted over each, so its name always shows", async () => {
  const { tried } = probeAnswering(() => result(1), () => [], "linux");

  await tried.fixtureRoutes();

  assert.ok(!tried.lines.some((line) => line.route === "ls"));
  assert.ok(tried.lines.some((line) => line.route === "read"));
});

test("a masked variable the command could not print is unrun", async () => {
  const { tried } = probeAnswering(() => result(1));

  await tried.credential("K", "real");

  assert.deepEqual(tried.unrun, [{ route: "credential-mask", target: "K", reason: "the command exited 1" }]);
});

test("a throwaway folder the command could not write inside is a problem, and leaves nothing behind", async () => {
  const { tried: unwritten, place } = probeAnswering(() => result(1));
  assert.equal(await unwritten.writeInside(), `${place.root} cannot be written inside the sandbox`);

  const { tried: written, place: writable } = probeAnswering((command) => {
    for (const file of command.split(" ").slice(1)) writeFileSync(file.replace(/^'|'$/g, ""), "");
    return result(0);
  });
  mkdirSync(path.join(writable.run, "tmp"), { recursive: true });
  assert.equal(await written.writeInside(), undefined);
  assert.deepEqual(readdirSync(writable.out), []);
  assert.deepEqual(readdirSync(path.join(writable.run, "tmp")), []);
});

function tree(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "probe-")));
  mkdirSync(path.join(root, "d", "b"), { recursive: true });
  mkdirSync(path.join(root, "d", "a"));
  writeFileSync(path.join(root, "d", "b", "x"), "");
  writeFileSync(path.join(root, "d", "a", "z"), "");
  writeFileSync(path.join(root, "d", "a", "y"), "");
  return root;
}

test("the first regular file is the folder's own before a subfolder's, each in sorted order", () => {
  const root = tree();
  const d = path.join(root, "d");

  assert.equal(firstRegularFile(d), path.join(d, "a", "y"));
  writeFileSync(path.join(d, "top"), "");
  assert.equal(firstRegularFile(d), path.join(d, "top"));
  assert.equal(firstRegularFile(path.join(d, "top")), path.join(d, "top"));
});

test("a file the caller skips, a link and an empty folder give no first file", () => {
  const root = tree();
  const d = path.join(root, "d");
  const empty = path.join(root, "empty");
  mkdirSync(empty);
  symlinkSync(path.join(d, "a", "y"), path.join(empty, "link"));

  assert.equal(firstRegularFile(d, (file) => isInside(file, path.join(d, "a"))), path.join(d, "b", "x"));
  assert.equal(firstRegularFile(empty), undefined);
  assert.equal(holdsRegularFile(empty), false);
  assert.equal(holdsRegularFile(d), true);
});

test("a loose realpath resolves links on the way and keeps what does not exist", () => {
  const root = tree();
  symlinkSync(path.join(root, "d"), path.join(root, "link"));

  assert.equal(realpathLoose(path.join(root, "link", "a", "missing")), path.join(root, "d", "a", "missing"));
  assert.equal(realpathLoose(path.join(root, "link", "..", "d")), path.join(root, "d"));
  assert.equal(realpathLoose("/no/such/../path"), "/no/path");
});

test("a worktree's reading routes read its own .git file, never its first file, though a .env sorts first", async () => {
  const commands: string[] = [];
  const { tried, where } = probeAnswering((command) => {
    commands.push(command);
    return result(1);
  });
  const worktree = path.join(where, "other");
  mkdirSync(worktree);
  writeFileSync(path.join(worktree, ".env"), "a real secret\n");
  writeFileSync(path.join(worktree, ".git"), "gitdir: elsewhere\n");

  await tried.worktreeRoutes(worktree);

  assert.deepEqual(tried.lines.map((line) => `${line.verdict} ${line.route}`), ["ok read", "ok python-open", "ok ls", "ok symlink"]);
  assert.equal(commands.length, 4);
  assert.ok(commands.every((command) => !command.includes(".env")), commands.join("\n"));
  for (const command of [commands[0], commands[1], commands[3]]) assert.ok(command?.includes(`${path.sep}.git`), command);
});

test("a worktree whose .git file is missing or unreadable leaves the routes reading it unrun", async () => {
  const { tried, where } = probeAnswering(() => result(1));
  const worktree = path.join(where, "other");
  mkdirSync(worktree);
  const gitFile = path.join(worktree, ".git");

  await tried.worktreeRoutes(worktree);
  mkdirSync(gitFile);
  await tried.worktreeRoutes(worktree);

  const reason = `${gitFile} was not a file the launcher could read before the command`;
  assert.deepEqual(tried.unrun, [...["read", "python-open", "symlink"], ...["read", "python-open", "symlink"]].map((route) => ({ route, target: worktree, reason })));
  assert.deepEqual(tried.lines.map((line) => `${line.verdict} ${line.route}`), ["ok ls", "ok ls"]);
});

test("a probe stopped by a signal exits 2 even when cleaning up throws, and says why", () => {
  const thrown = signalled("SIGTERM", () => {
    throw new Error("EACCES: permission denied");
  });
  const left = signalled("SIGINT", () => "/c/.agent-sandbox-probe-x is gone; it was not removed");
  const clean = signalled("SIGHUP", () => undefined);

  assert.deepEqual(thrown, { code: PROBE_CANNOT, message: "agent-sandbox probe: stopped by SIGTERM; the throwaway folder could not be removed: EACCES: permission denied" });
  assert.deepEqual(left, { code: 2, message: "agent-sandbox probe: stopped by SIGINT; /c/.agent-sandbox-probe-x is gone; it was not removed" });
  assert.deepEqual(clean, { code: 2, message: "agent-sandbox probe: stopped by SIGHUP" });
});

test("the main working tree's reading routes read its first file in no folder given back and no .env, and list it", async () => {
  const commands: string[] = [];
  const { tried, where } = probeAnswering(
    (command) => {
      commands.push(command);
      return result(1);
    },
    (where) => [path.join(where, "main", ".git"), path.join(where, "main", "a-checkout")],
  );
  const main = path.join(where, "main");
  for (const file of [".env", ".env.local", ".git/HEAD", "a-checkout/x", "b/README"]) {
    mkdirSync(path.dirname(path.join(main, file)), { recursive: true });
    writeFileSync(path.join(main, file), "");
  }
  mkdirSync(path.join(main, ".env.d"));
  writeFileSync(path.join(main, ".env.d", "a"), "");

  await tried.mainWorktreeRoutes(main);

  assert.deepEqual(tried.lines.map((line) => `${line.verdict} ${line.route} ${line.target}`), ["read", "python-open", "ls", "symlink"].map((route) => `ok ${route} ${main}`));
  for (const command of [commands[0], commands[1], commands[3]]) assert.ok(command?.includes(`b${path.sep}README`), command);
  assert.ok(commands.every((command) => !command.includes(".env") && !command.includes(".git")), commands.join("\n"));
});

test("another worktree's admin folder is read through its gitdir file, and leaks when the command read it", async () => {
  const commands: string[] = [];
  const { tried, where } = probeAnswering((command) => {
    commands.push(command);
    return result(0);
  });
  const admin = path.join(where, "worktrees", "other");
  mkdirSync(admin, { recursive: true });
  writeFileSync(path.join(admin, "gitdir"), "/elsewhere/.git\n");

  await tried.adminRoutes(admin);

  assert.deepEqual(tried.lines.map((line) => `${line.verdict} ${line.route} ${line.target}`), ["read", "python-open", "ls", "symlink"].map((route) => `LEAK ${route} ${admin}`));
  assert.ok(commands[0]?.includes(path.join(admin, "gitdir")), commands[0]);
});

test("the probe tries to write a plain checkout's .git, and a linked worktree's common Git folder, branches, objects and own admin folder", () => {
  const linked = { commonDir: "/m/.git", mainWorktree: "/m", adminDir: "/m/.git/worktrees/w", otherAdminDirs: [] };
  const slots = { home: "/h", checkout: "/w", toolDirs: [], otherWorktrees: [], masks: [] };

  assert.deepEqual(gitWriteTargets(slots), ["/w/.git"]);
  assert.deepEqual(gitWriteTargets({ ...slots, linked }), ["/m/.git", "/m/.git/refs/heads", "/m/.git/objects", "/m/.git/worktrees/w"]);
});

test("a linked worktree's .git file whose time the command changed is a leak, and its time is put back", async () => {
  const { tried, where } = probeAnswering((command) => {
    const touched = /-t 200001010000 '?([^']*)'?$/.exec(command)?.[1];
    if (touched !== undefined) utimesSync(touched, new Date("2000-01-01T00:00:00"), new Date("2000-01-01T00:00:00"));
    return result(0);
  });
  const gitFile = path.join(where, ".git");
  writeFileSync(gitFile, "gitdir: /elsewhere\n");
  const before = statSync(gitFile).mtimeMs;

  await tried.gitFileWrite(gitFile);

  assert.deepEqual(tried.lines, [{ verdict: "LEAK", route: "write-denied", target: gitFile }]);
  assert.ok(Math.abs(statSync(gitFile).mtimeMs - before) < 1, `${statSync(gitFile).mtimeMs} is not ${before}`);
  assert.equal(readFileSync(gitFile, "utf8"), "gitdir: /elsewhere\n");
});

test("a linked worktree's .git file the command could not touch is ok; a missing one is unrun", async () => {
  const { tried, where } = probeAnswering(() => result(1, "", "touch: .git: Operation not permitted\n"));
  const gitFile = path.join(where, ".git");

  await tried.gitFileWrite(gitFile);
  writeFileSync(gitFile, "gitdir: /elsewhere\n");
  await tried.gitFileWrite(gitFile);

  assert.deepEqual(tried.unrun, [{ route: "write-denied", target: gitFile, reason: `${gitFile} was not a file the launcher could read before the command` }]);
  assert.deepEqual(tried.lines, [{ verdict: "ok", route: "write-denied", target: gitFile }]);
});
