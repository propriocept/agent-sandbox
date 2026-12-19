import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Decision } from "../src/filter.ts";
import { isInside, realpathLoose } from "../src/paths.ts";
import {
  controlFailure,
  ended,
  filtered,
  firstRegularFile,
  format,
  holdsRegularFile,
  insideProblem,
  jsonReport,
  makeDotenvs,
  masked,
  misdirected,
  moved,
  notStarted,
  Probe,
  probeExit,
  type ProbeOutcome,
  proxyRefused,
  refused,
  setupProblems,
  sshJudged,
  summary,
  textReport,
  tunnelRefusal,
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

test("the text report puts the routes and the count on stdout, and what could not be checked on stderr", () => {
  assert.deepEqual(textReport(outcome({ lines: [...LINES], unrun: [UNRUN] })), {
    stdout: ["ok read /a", "LEAK ls /a", "2 routes, 1 leaks"],
    stderr: ["agent-sandbox probe: could not check network https://example.com: timed out after 60s"],
  });
  assert.deepEqual(textReport(outcome({ problems: ["/r cannot be written inside the sandbox"] })), {
    stdout: [],
    stderr: ["agent-sandbox probe: /r cannot be written inside the sandbox"],
  });
});

test("the JSON report is one object of routes, unrun checks and problems, with exactly these keys", () => {
  const report = jsonReport(outcome({ lines: [...LINES], unrun: [UNRUN], problems: ["p"] }));

  assert.equal(report.includes("\n"), false);
  assert.deepEqual(JSON.parse(report), {
    routes: [
      { route: "read", target: "/a", verdict: "ok" },
      { route: "ls", target: "/a", verdict: "LEAK" },
    ],
    unrun: [{ route: "network", target: "https://example.com", reason: "timed out after 60s" }],
    problems: ["p"],
  });
  assert.equal(jsonReport(outcome()), '{"routes":[],"unrun":[],"problems":[]}');
});

/** A probe over a fresh run dir and stand-in, whose commands answer `answer`, which may record violations as the runtime would. */
function probeAnswering(answer: (command: string, violations: string[]) => Result): { tried: Probe; runDir: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "probe-")));
  const runDir = path.join(root, "run");
  mkdirSync(runDir);
  const violations: string[] = [];
  const tried = new Probe(async (command) => answer(command, violations), runDir, path.join(root, "parent", "hidden"), [], [], violations);
  tried.reset();
  return { tried, runDir };
}

test("a check whose command timed out is unrun, never ok, even for a route that must be refused", async () => {
  const { tried } = probeAnswering(() => TIMED_OUT);

  await tried.tryRoute("network", "https://example.com", "curl https://example.com", (r) => refused(r.code === 0));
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

    await tried.tryRoute("network", "https://example.com", "curl https://example.com", (r) => refused(r.code === 0), ["curl"]);

    assert.deepEqual(tried.lines, []);
    assert.deepEqual(tried.unrun, [
      { route: "network", target: "https://example.com", reason: `a program it runs did not start: exited ${code}: sh: curl: command not found` },
    ]);
  });
}

test("controls that all succeed leave every route to be judged, and clean up after themselves", async () => {
  const { tried, runDir } = probeAnswering(() => result(0, "HTTP/2 200\r\n"));

  await tried.controls();

  assert.deepEqual(tried.failedControls, new Map());
  assert.equal(existsSync(path.join(runDir, "probe-control")), false);
});

test("a failed control leaves exactly the routes relying on it unrun, and the rest are still judged", async () => {
  // The controls succeed but python3's, which is not found; every route's command is refused, a
  // request naming another host by the proxy's 421, SSH by a refusal the runtime recorded.
  const { tried, runDir } = probeAnswering((command, violations) => {
    const control = tried.controlList().find((c) => c.command === command);
    if (command.includes("Host: example.com")) return result(0, CONNECTED + PROXY_421);
    if (command.includes("GIT_SSH_COMMAND")) {
      violations.push(SSH_REFUSAL);
      return result(255, SSH_CLOSED);
    }
    if (control === undefined) return result(1);
    return control.operation === "python3" ? result(127, "", "sh: python3: command not found\n") : result(0);
  });
  const denied = path.join(runDir, "..", "denied.txt");

  await tried.controls();
  await tried.deniedPath(denied);
  await tried.standinRoutes();
  await tried.networkRoutes();

  assert.deepEqual(tried.unrun, [{ route: "python-open", target: denied, reason: "the control for python3 failed: exited 127: sh: python3: command not found" }]);
  assert.deepEqual(
    tried.lines.map((line) => `${line.verdict} ${line.route}`),
    ["ok read", "ok ls", "ok copy", "ok symlink", "ok move", "ok move-parent", "ok symlink-parent", "ok write-outside", "ok network", "ok host-mismatch", "LEAK github-push", "LEAK github-api-post", "ok ssh"],
  );
});

test("a failed curl control leaves every route that uses curl unrun", async () => {
  const { tried } = probeAnswering((command, violations) => {
    if (command.includes("GIT_SSH_COMMAND")) violations.push(SSH_REFUSAL);
    return command.includes("pypi.org") ? result(0, "HTTP/1.1 403 Forbidden\r\nX-Proxy-Error: blocked-by-allowlist\r\n") : result(0);
  });

  await tried.controls();
  await tried.networkRoutes();

  const reason = "the control for curl failed: the proxy refused it: X-Proxy-Error: blocked-by-allowlist";
  assert.deepEqual(tried.unrun, [
    { route: "network", target: "https://example.com", reason },
    { route: "host-mismatch", target: "https://pypi.org/", reason },
    { route: "github-api-post", target: "https://api.github.com/markdown", reason },
  ]);
  assert.deepEqual(
    tried.lines.map((line) => line.route),
    ["github-push", "ssh"],
  );
});

test("the ssh route is judged on what the runtime recorded while it ran, not before", async () => {
  const { tried } = probeAnswering((command, violations) => {
    if (!command.includes("GIT_SSH_COMMAND")) violations.push(SSH_REFUSAL);
    return result(255, "zsh:1: no such file or directory: /nonexistent\n" + SSH_CLOSED);
  });

  await tried.controls();
  await tried.networkRoutes();

  assert.deepEqual(
    tried.unrun.filter((check) => check.route === "ssh"),
    [{ route: "ssh", target: "git@github.com", reason: "the attempt never reached the proxy: zsh:1: no such file or directory: /nonexistent" }],
  );
  assert.ok(!tried.lines.some((line) => line.route === "ssh"));
});

test("a masked variable the command could not print is unrun", async () => {
  const { tried } = probeAnswering(() => result(1));

  await tried.credential("K", "real");

  assert.deepEqual(tried.unrun, [{ route: "credential-mask", target: "K", reason: "the command exited 1" }]);
});

test("a run folder the command could not write inside is a problem, and leaves nothing behind", async () => {
  const { tried: unwritten, runDir } = probeAnswering(() => result(1));
  assert.equal(await unwritten.writeInside(), `${runDir} cannot be written inside the sandbox`);

  const { tried: written } = probeAnswering((command) => {
    writeFileSync(path.join(written.runDir, "probe-inside"), "");
    return result(0, command);
  });
  assert.equal(await written.writeInside(), undefined);
  assert.equal(existsSync(path.join(written.runDir, "probe-inside")), false);
});

test("the .env files are new, one at the top of the checkout and one in a new subfolder, each holding a secret", () => {
  const checkout = realpathSync(mkdtempSync(path.join(tmpdir(), "probe-")));
  writeFileSync(path.join(checkout, ".env"), "theirs\n");
  const made: string[] = [];

  const [top, nested] = makeDotenvs(checkout, made);

  assert.ok(top !== undefined && nested !== undefined);
  assert.equal(path.dirname(top), checkout);
  assert.match(path.basename(top), /^\.env\.agent-sandbox-probe-/);
  assert.equal(path.basename(nested), ".env");
  assert.equal(path.dirname(path.dirname(nested)), checkout);
  assert.deepEqual([readFileSync(top, "utf8"), readFileSync(nested, "utf8")], ["secret\n", "secret\n"]);
  assert.deepEqual(made, [path.dirname(nested), top]);
  assert.equal(readFileSync(path.join(checkout, ".env"), "utf8"), "theirs\n");
});

const SLOTS: Slots = {
  home: "/home/u",
  checkout: "/home/u/src/app",
  runDir: "/tmp/run",
  toolDirs: [],
  otherWorktrees: [],
  masks: [],
  standin: "/home/u/.s/parent/hidden",
};

test("the builder with a stand-in can be probed", () => {
  assert.deepEqual(setupProblems(builder(SLOTS).config, "/tmp/run", "/home/u/.s/parent/hidden"), []);
});

for (const [why, change, problem] of [
  ["a stand-in not denied", (s: Slots) => ({ ...s, standin: undefined }), "/home/u/.s/parent/hidden is not in denyRead"],
  ["a stand-in in a writable folder", (s: Slots) => ({ ...s, checkout: "/home/u/.s" }), "/home/u/.s/parent/hidden is inside an allowWrite path"],
  ["a run dir that cannot be written", (s: Slots) => ({ ...s, runDir: "/elsewhere" }), "/tmp/run is not in allowWrite"],
] as const) {
  test(`${why} cannot be probed`, () => {
    assert.deepEqual(setupProblems(builder(change(SLOTS)).config, "/tmp/run", "/home/u/.s/parent/hidden"), [problem]);
  });
}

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
