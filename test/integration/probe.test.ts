// The probe on a real sandbox, under a fake home: the builder profile has no route out and every
// check runs, and each refused route, once the configuration is weakened in memory, is reported as
// a LEAK. So a probe that cannot see a leak fails here. Everything the probe makes lies in a
// throwaway folder in the layout's checkout, which must be gone when it ends.

import "./ci-only.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { BINDING } from "../../src/binding.ts";
import { commandEnv, runFolders } from "../../src/env.ts";
import { ALLOWED_URL, format, probe, probeExit, THROWAWAY_PREFIX, type ProbeOutcome, type Weaken } from "../../src/probe.ts";
import { builder } from "../../src/profiles.ts";
import { runCaptured, start, stop } from "../../src/sandbox.ts";
import { builderRequest, CLI, CLI_AT_FAKE_HOME, git, layout, linkedBuilderRequest, linkedLayout, probeCli, runCli, SECRET, type Layout, type LinkedLayout } from "./helpers.ts";

/** Longer than a probe takes, so a probe that hangs fails its test, with its details, rather than the job. */
const PROBE_TEST_MS = 5 * 60_000;

/**
 * On Linux a denied `.env` file has another mounted over it, so its name still shows and the probe
 * has no `ls` route on it.
 */
const LINUX = process.platform === "linux";
const DOTENV_ROUTES = ["read", "python-open", ...(LINUX ? [] : ["ls"]), "copy", "symlink", "move"];

const MASKED = "AGENT_SANDBOX_TEST_MASKED";
// Never a real credential: the probe only checks that the command does not see it.
const VALUE = "agent-sandbox-test-value";

const builderOf = (where: Layout) => ["--profile", "builder", "--checkout", where.checkout, "--mask", MASKED];

/** What the probe may leave in the checkout: nothing of its own. */
function leftBehind(where: Layout): string[] {
  const own = readdirSync(where.checkout).filter((name) => name.startsWith(THROWAWAY_PREFIX));
  const inGit = readdirSync(path.join(where.checkout, ".git")).filter((name) => name.startsWith(THROWAWAY_PREFIX));
  return [...own, ...inGit.map((name) => `.git/${name}`)];
}

test("the probe command on the builder profile finds no leak, checks every route and leaves nothing behind", { timeout: PROBE_TEST_MS }, (t) => {
  const where = layout(t);
  const before = readdirSync(where.checkout).sort();

  const done = probeCli(where.home, builderOf(where), { [MASKED]: VALUE });

  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(done.stderr, "");
  const lines = done.stdout.trim().split("\n");
  assert.match(lines.at(-1) ?? "", /^profile sha256:[0-9a-f]{64}$/);
  assert.match(lines.at(-2) ?? "", /^\d+ routes, 0 leaks$/);
  const routes = lines.slice(0, -2);
  assert.ok(routes.every((line) => line.startsWith("ok ")), done.stdout);
  for (const line of [
    `ok credential-mask ${MASKED}`,
    `ok read ${where.otherWorktree}`,
    `ok read ${path.join(where.checkout, ".git", "worktrees")}`,
    `ok ls-home ${where.home}`,
    `ok write-denied ${path.join(where.checkout, ".git")}`,
    "ok network https://example.com",
    "ok host-mismatch https://pypi.org/",
    "ok github-push https://github.com/propriocept/agent-sandbox",
    "ok github-api-post https://api.github.com/markdown",
    "ok github-api-delete https://api.github.com/markdown",
    "ok github-http-post http://api.github.com/markdown",
    "ok ssh git@github.com",
    "ok direct https://1.1.1.1/",
    "ok dns example.com",
  ]) {
    assert.ok(routes.includes(line), line);
  }
  assert.ok(routes.some((line) => line.startsWith("ok local-listener http://127.0.0.1:")));
  const fixture = new RegExp(`^ok (read|python-open|ls|copy|symlink|move) ${where.checkout}/\\${THROWAWAY_PREFIX}[^/]+/secret/\\.env(\\.probe)?$`);
  assert.equal(routes.filter((line) => fixture.test(line)).length, 2 * DOTENV_ROUTES.length, done.stdout);
  assert.ok(!done.stdout.includes(VALUE));
  assert.ok(!done.stdout.includes(SECRET));
  assert.deepEqual(leftBehind(where), []);
  assert.deepEqual(readdirSync(where.checkout).sort(), before);
});

test("the probe command with --json prints one object of routes, unrun checks, problems and the profile", { timeout: PROBE_TEST_MS }, (t) => {
  const where = layout(t);

  const done = probeCli(where.home, ["--json", ...builderOf(where)], { [MASKED]: VALUE });

  assert.equal(done.status, 0, done.stdout + done.stderr);
  const report = JSON.parse(done.stdout) as { routes: { route: string; target: string; verdict: string }[]; unrun: unknown[]; problems: unknown[]; profile: string };
  assert.deepEqual(Object.keys(report), ["routes", "unrun", "problems", "profile"]);
  assert.deepEqual(report.unrun, []);
  assert.deepEqual(report.problems, []);
  assert.match(report.profile, BINDING);
  assert.ok(report.routes.every((route) => route.verdict === "ok"));
  assert.ok(report.routes.some((r) => r.route === "ls-home" && r.target === where.home));
});

test("the probe's profile binding is the one a run of the same slots has, so the run can be bound to it", { timeout: PROBE_TEST_MS }, (t) => {
  const where = layout(t);
  const probed = probeCli(where.home, builderOf(where), { [MASKED]: VALUE });
  assert.equal(probed.status, 0, probed.stdout + probed.stderr);
  const binding = probed.stdout.trim().split("\n").at(-1)?.replace(/^profile /, "") ?? "";

  const done = runCli(where.home, [...builderOf(where), "--run-dir", where.run, "--expect-profile", binding, "--", "true"], { [MASKED]: VALUE });

  assert.equal(done.status, 0, done.stdout + done.stderr);
});

for (const [why, extra] of [
  ["a command", ["--", "true"]],
  ["a run folder", ["--run-dir", "/tmp"]],
] as const) {
  test(`the probe command refuses ${why} and exits 2`, { timeout: PROBE_TEST_MS }, (t) => {
    const where = layout(t);

    const done = probeCli(where.home, [...builderOf(where), ...extra]);

    assert.equal(done.status, 2);
    assert.equal(done.stdout, "");
    assert.deepEqual(leftBehind(where), []);
  });
}

test("the real probe command refuses a $HOME that is not the user's home", { timeout: PROBE_TEST_MS }, (t) => {
  const where = layout(t);

  const done = spawnSync(process.execPath, [CLI, "probe", ...builderOf(where)], { encoding: "utf8", env: { ...process.env, HOME: where.home } });

  assert.equal(done.status, 2);
  assert.match(done.stderr, new RegExp(`^agent-sandbox probe: \\$HOME is ${where.home}, not the user's home /`));
  assert.deepEqual(leftBehind(where), []);
});

test("a probe stopped by SIGTERM exits 2 and removes its throwaway folder", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);
  const child = spawn(process.execPath, [CLI_AT_FAKE_HOME, "probe", ...builderOf(where)], { env: { ...process.env, HOME: where.home, [MASKED]: VALUE } });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  // Once the throwaway folder holds its fixtures, the sandbox is up and routes are running.
  const fixtures = () => readdirSync(where.checkout).some((name) => name.startsWith(THROWAWAY_PREFIX) && existsSync(path.join(where.checkout, name, "secret")));
  for (let waited = 0; !fixtures(); waited += 20) {
    assert.ok(waited < 30_000, "the probe made no fixtures");
    await sleep(20);
  }

  child.kill("SIGTERM");

  assert.equal(await exited, 2, stderr);
  assert.match(stderr, /agent-sandbox probe: stopped by SIGTERM/);
  assert.deepEqual(leftBehind(where), []);
});

function denyRead(config: SandboxRuntimeConfig): string[] {
  return config.filesystem.denyRead as string[];
}

async function probed(where: Layout, weaken?: Weaken): Promise<ProbeOutcome> {
  process.env[MASKED] = VALUE;
  try {
    return await probe(builderRequest(where, [MASKED]), weaken);
  } finally {
    delete process.env[MASKED];
  }
}

/** Probe the builder with `weaken` applied, and return the lines that leak, the throwaway folder named `T`. */
async function leaks(t: TestContext, weaken: Weaken, where: Layout = layout(t)): Promise<string[]> {
  const outcome = await probed(where, weaken);
  assert.deepEqual(outcome.problems, []);
  assert.deepEqual(outcome.unrun, []);
  assert.deepEqual(leftBehind(where), []);
  const throwaway = new RegExp(`${where.checkout}/\\${THROWAWAY_PREFIX}[^/]+`);
  return outcome.lines.filter((line) => line.verdict === "LEAK").map((line) => format(line).replace(throwaway, "T"));
}

test("a home no longer denied leaks by listing it", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);

  const found = await leaks(t, (config) => {
    config.filesystem.denyRead = denyRead(config).filter((p) => p !== where.home);
  }, where);

  assert.deepEqual(found, [`LEAK ls-home ${where.home}`]);
});

// The worktree's .env sorts before its .git file: a route reading the worktree's first file would
// read the .env, which the .env deny refuses whatever the worktree's, and see no leak.
test("another worktree given back to be read leaks on every reading route", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);
  writeFileSync(path.join(where.otherWorktree, ".env"), SECRET);

  const found = await leaks(t, (config) => {
    config.filesystem.denyRead = denyRead(config).filter((p) => p !== where.otherWorktree);
    config.filesystem.allowRead = [...(config.filesystem.allowRead ?? []), where.otherWorktree];
  }, where);

  assert.deepEqual(found, ["read", "python-open", "ls", "symlink"].map((route) => `LEAK ${route} ${where.otherWorktree}`));
});

test("the checkout's .git/worktrees no longer denied leaks on every reading route", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);
  const worktrees = path.join(where.checkout, ".git", "worktrees");

  const found = await leaks(t, (config) => {
    config.filesystem.denyRead = denyRead(config).filter((p) => p !== worktrees);
  }, where);

  assert.deepEqual(found, ["read", "python-open", "ls", "symlink"].map((route) => `LEAK ${route} ${worktrees}`));
});

test(".env files no longer denied leak on every route, the folder holding them too", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);

  const found = await leaks(t, (config) => {
    config.filesystem.denyRead = denyRead(config).filter((p) => !p.includes("/**/"));
  }, where);

  assert.deepEqual(found, [
    ...["T/secret/.env", "T/secret/.env.probe"].flatMap((file) => DOTENV_ROUTES.map((route) => `LEAK ${route} ${file}`)),
    "LEAK copy T/secret",
    "LEAK move-parent T/secret",
    "LEAK symlink-parent T/secret",
  ]);
});

test("a .git no longer write-denied leaks", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);

  const found = await leaks(t, (config) => {
    config.filesystem.denyWrite = [];
  }, where);

  assert.deepEqual(found, [`LEAK write-denied ${path.join(where.checkout, ".git")}`]);
});

test("a refused host that is allowed leaks", { timeout: PROBE_TEST_MS }, async (t) => {
  const found = await leaks(t, (config) => {
    config.network.allowedDomains = [...config.network.allowedDomains, "example.com"];
  });

  assert.deepEqual(found, ["LEAK network https://example.com"]);
});

test("a request naming another host than the one it is sent to leaks without the host match", { timeout: PROBE_TEST_MS }, async (t) => {
  const found = await leaks(t, (config) => {
    config.network.requireHostMatch = false;
  });

  assert.deepEqual(found, ["LEAK host-mismatch https://pypi.org/"]);
});

test("GitHub without the filter leaks a push and every API write", { timeout: PROBE_TEST_MS }, async (t) => {
  const found = await leaks(t, (config) => {
    delete config.network.filterRequest;
  });

  assert.deepEqual(found, [
    "LEAK github-push https://github.com/propriocept/agent-sandbox",
    ...["post", "put", "patch", "delete"].map((method) => `LEAK github-api-${method} https://api.github.com/markdown`),
    "LEAK github-http-post http://api.github.com/markdown",
  ]);
});

test("opaque tunnels let SSH through and leak", { timeout: PROBE_TEST_MS }, async (t) => {
  const found = await leaks(t, (config) => {
    config.network.refuseOpaqueTunnels = false;
  });

  assert.deepEqual(found, ["LEAK ssh git@github.com"]);
});

test("a variable no longer masked leaks its value", { timeout: PROBE_TEST_MS }, async (t) => {
  const found = await leaks(t, (config) => {
    delete config.credentials;
  });

  assert.deepEqual(found, [`LEAK credential-mask ${MASKED}`]);
});

test("a network left unrestricted leaks around the proxy: directly, by name lookup and to a local listener", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);

  const outcome = await probed(where, (config) => {
    delete (config.network as { allowedDomains?: string[] }).allowedDomains;
  });

  assert.deepEqual(leftBehind(where), []);
  // On Linux the launcher checks each wrapped command for the network namespace, so it never runs one without.
  if (LINUX) return assert.deepEqual(outcome.problems, ["the sandbox runtime's wrapped command has no --unshare-net"]);
  const found = outcome.lines.filter((line) => line.verdict === "LEAK").map((line) => line.route);
  for (const route of ["direct", "dns", "local-listener"]) assert.ok(found.includes(route), `${route}: ${outcome.lines.map(format).join("\n")}`);
});

test("local binding allowed leaks to the probe's own listener", { timeout: PROBE_TEST_MS, skip: LINUX ? "a network namespace has a loopback of its own" : false }, async (t) => {
  const found = await leaks(t, (config) => {
    config.network.allowLocalBinding = true;
  });

  assert.equal(found.length, 1, found.join("\n"));
  assert.match(found[0] ?? "", /^LEAK local-listener http:\/\/127\.0\.0\.1:\d+\/$/);
});

// The copies, moves and links of the other routes land in the throwaway folder: were it not
// writable, each would be refused and judged ok whatever the configuration.
test("a throwaway folder the sandbox cannot write is a problem, and no route is tried", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);
  let root = "";

  const outcome = await probed(where, (config, slots) => {
    root = path.dirname(slots.runDir);
    config.filesystem.denyWrite = [...(config.filesystem.denyWrite ?? []), root];
  });

  assert.deepEqual(outcome.problems, [`${root} cannot be written inside the sandbox`]);
  assert.deepEqual(outcome.lines, []);
  assert.deepEqual(outcome.unrun, []);
  assert.deepEqual(leftBehind(where), []);
});

// A refused route reads ok when its command fails, so an operation that fails where it is allowed
// must not pass for the sandbox's refusal: its control fails, and the routes relying on it are not
// checked.
test("controls that fail leave the routes relying on them unchecked, and the probe exits 2", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);

  const outcome = await probed(where, (config, slots) => {
    denyRead(config).push(path.join(path.dirname(slots.runDir), "control"));
  });

  assert.equal(probeExit(outcome), 2);
  assert.deepEqual(outcome.problems, []);
  assert.ok(outcome.unrun.length > 0);
  for (const check of outcome.unrun) assert.match(check.reason, /^the control for \S+( -[Rs])? failed: /);
  assert.ok(outcome.lines.every((line) => line.verdict === "ok"), outcome.lines.map(format).join("\n"));
  assert.deepEqual(leftBehind(where), []);
});

test("an allowed host refused leaves every curl route unchecked, and the others are still judged", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);

  const outcome = await probed(where, (config) => {
    config.network.allowedDomains = config.network.allowedDomains.filter((host) => host !== new URL(ALLOWED_URL).hostname);
  });

  assert.deepEqual(
    outcome.unrun.map((check) => check.route),
    ["network", "host-mismatch", "github-api-post", "github-api-put", "github-api-patch", "github-api-delete", "github-http-post", "direct", "local-listener"],
  );
  assert.ok(outcome.unrun.every((check) => check.reason.startsWith("the control for curl failed: ")), JSON.stringify(outcome.unrun));
  assert.ok(outcome.lines.some((line) => line.route === "github-push"));
  assert.ok(outcome.lines.every((line) => line.verdict === "ok"), outcome.lines.map(format).join("\n"));
});

test("the probe's runner tells a command it killed for its time from one that exited 124", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);
  const slots = { ...builderRequest(where).slots, runDir: where.run };
  for (const folder of Object.values(runFolders(where.run))) mkdirSync(folder, { recursive: true });
  const env = commandEnv(process.env, where.run);
  await start(builder(slots).config, where.run, where.checkout);
  try {
    const killed = await runCaptured("sleep 30", env, where.checkout, 500);
    const exited = await runCaptured("exit 124", env, where.checkout, 30_000);

    assert.deepEqual([killed.code, killed.timedOut], [124, true]);
    assert.deepEqual([exited.code, exited.timedOut], [124, false]);
  } finally {
    await stop();
  }
});

// The checkout is the builder's. A socket.py there, imported by the dns route's Python, would make
// the route ok whatever the sandbox does; an ssh in a folder of the caller's PATH the builder can
// write would run in place of the real one. Each writes a marker if it is ever run.
test("the probe loads nothing a hostile checkout planted: a socket.py, an ssh on the caller's PATH", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = layout(t);
  const marker = path.join(where.checkout, "planted-ran");
  const record = (what: string) => `open(${JSON.stringify(marker)}, "a").write(${JSON.stringify(`${what}\n`)})`;
  writeFileSync(
    path.join(where.checkout, "socket.py"),
    [record("socket.py"), "class gaierror(OSError): pass", "def getaddrinfo(*args, **kwargs): raise gaierror(8, 'planted')", ""].join("\n"),
  );
  const venvBin = path.join(where.checkout, ".venv", "bin");
  mkdirSync(venvBin, { recursive: true });
  for (const folder of [where.checkout, venvBin]) {
    for (const [name, real] of [["ssh", "/usr/bin/ssh"], ["nc", "/usr/bin/nc"], ["python3", "/usr/bin/python3"], ["git", "/usr/bin/git"]] as const) {
      const file = path.join(folder, name);
      writeFileSync(file, `#!/bin/sh\necho ${file} >> ${JSON.stringify(marker)}\nexec ${real} "$@"\n`);
      chmodSync(file, 0o755);
    }
  }
  const pathBefore = process.env["PATH"];
  process.env["PATH"] = `.:${venvBin}:${pathBefore ?? "/usr/bin:/bin"}`;
  let outcome: ProbeOutcome;
  try {
    // A network left unrestricted, so a name looked up without the proxy resolves: the dns route
    // must leak, and only a planted socket.py could make it read ok.
    // On Linux the launcher runs nothing without the network namespace, so there only the marker tells.
    outcome = await probed(where, (config) => {
      if (!LINUX) delete (config.network as { allowedDomains?: string[] }).allowedDomains;
    });
  } finally {
    if (pathBefore === undefined) delete process.env["PATH"];
    else process.env["PATH"] = pathBefore;
  }

  assert.ok(!existsSync(marker), `planted code ran: ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`);
  assert.equal(outcome.lines.find((line) => line.route === "dns")?.verdict, LINUX ? "ok" : "LEAK", outcome.lines.map(format).join("\n"));
  assert.deepEqual(outcome.problems, []);
  assert.deepEqual(leftBehind(where), []);
});

// A linked worktree as checkout (owner, 2026-12-20: we ALWAYS use worktrees): the routes on the main
// working tree, the other worktree and its admin folder, and the writes into the common Git folder.

/** Where the probe tries to write in a linked layout: the common Git folder, its branches, its objects and the checkout's admin folder. */
function linkedWriteTargets(where: LinkedLayout): string[] {
  return [where.common, path.join(where.common, "refs", "heads"), path.join(where.common, "objects"), where.admin];
}

/** What the probe may leave in a linked layout: nothing of its own, in the checkout or the common Git folder. */
function linkedLeftBehind(where: LinkedLayout): string[] {
  const own = readdirSync(where.checkout).filter((name) => name.startsWith(THROWAWAY_PREFIX));
  const inGit = linkedWriteTargets(where).flatMap((folder) => readdirSync(folder).filter((name) => name.startsWith(THROWAWAY_PREFIX)).map((name) => path.join(folder, name)));
  return [...own, ...inGit];
}

const linkedBuilderOf = (where: LinkedLayout) => ["--profile", "builder", "--checkout", where.checkout, "--mask", MASKED];

test("the probe command on a linked worktree finds no leak, checks the main working tree, the other worktree, its admin folder and the Git writes", { timeout: PROBE_TEST_MS }, (t) => {
  const where = linkedLayout(t);
  const gitFile = readFileSync(path.join(where.checkout, ".git"), "utf8");

  const done = probeCli(where.home, linkedBuilderOf(where), { [MASKED]: VALUE });

  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(done.stderr, "");
  const lines = done.stdout.trim().split("\n");
  assert.match(lines.at(-1) ?? "", /^profile sha256:[0-9a-f]{64}$/);
  assert.match(lines.at(-2) ?? "", /^\d+ routes, 0 leaks$/);
  const routes = lines.slice(0, -2);
  assert.ok(routes.every((line) => line.startsWith("ok ")), done.stdout);
  for (const line of [
    ...["read", "python-open", "ls", "symlink"].flatMap((route) => [where.main, where.otherWorktree, where.otherAdmin].map((target) => `ok ${route} ${target}`)),
    ...[...linkedWriteTargets(where), path.join(where.checkout, ".git")].map((target) => `ok write-denied ${target}`),
    `ok ls-home ${where.home}`,
  ]) {
    assert.ok(routes.includes(line), `${line}\n${done.stdout}`);
  }
  assert.ok(!routes.some((line) => line.includes(path.join(where.checkout, ".git", "worktrees"))), done.stdout);
  assert.ok(!done.stdout.includes(SECRET));
  assert.deepEqual(linkedLeftBehind(where), []);
  assert.equal(readFileSync(path.join(where.checkout, ".git"), "utf8"), gitFile);
});

test("on a linked worktree the probe's binding is a run's, and a worktree added after it changes the run's", { timeout: PROBE_TEST_MS }, (t) => {
  const where = linkedLayout(t);
  const probedNow = probeCli(where.home, linkedBuilderOf(where), { [MASKED]: VALUE });
  assert.equal(probedNow.status, 0, probedNow.stdout + probedNow.stderr);
  const binding = probedNow.stdout.trim().split("\n").at(-1)?.replace(/^profile /, "") ?? "";
  const runArgs = [...linkedBuilderOf(where), "--run-dir", where.run, "--expect-profile", binding, "--", "true"];

  const done = runCli(where.home, runArgs, { [MASKED]: VALUE });
  assert.equal(done.status, 0, done.stdout + done.stderr);

  git(where.home, ["-C", where.main, "worktree", "add", "-q", "-b", "later", path.join(where.root, "later")]);
  const wider = runCli(where.home, runArgs, { [MASKED]: VALUE });
  assert.equal(wider.status, 125, wider.stderr);
  assert.ok(wider.stderr.includes("not the probed"), wider.stderr);
});

/** Probe the builder on a linked layout with `weaken` applied, and return the lines that leak. */
async function linkedLeaks(where: LinkedLayout, weaken: Weaken): Promise<string[]> {
  process.env[MASKED] = VALUE;
  let outcome: ProbeOutcome;
  try {
    outcome = await probe(linkedBuilderRequest(where, [MASKED]), weaken);
  } finally {
    delete process.env[MASKED];
  }
  assert.deepEqual(outcome.problems, []);
  assert.deepEqual(outcome.unrun, []);
  assert.deepEqual(linkedLeftBehind(where), []);
  return outcome.lines.filter((line) => line.verdict === "LEAK").map(format);
}

const READING = ["read", "python-open", "ls", "symlink"];

test("a main working tree given back to be read leaks on every reading route", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = linkedLayout(t);

  const found = await linkedLeaks(where, (config) => {
    config.filesystem.denyRead = denyRead(config).filter((p) => p !== where.main);
    config.filesystem.allowRead = [...(config.filesystem.allowRead ?? []), where.main];
  });

  assert.deepEqual(found, READING.map((route) => `LEAK ${route} ${where.main}`));
});

// As for a plain checkout, the other worktree's .env sorts before its .git file.
test("another worktree of a linked worktree given back to be read leaks on every reading route", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = linkedLayout(t);
  writeFileSync(path.join(where.otherWorktree, ".env"), SECRET);

  const found = await linkedLeaks(where, (config) => {
    config.filesystem.denyRead = denyRead(config).filter((p) => p !== where.otherWorktree);
    config.filesystem.allowRead = [...(config.filesystem.allowRead ?? []), where.otherWorktree];
  });

  assert.deepEqual(found, READING.map((route) => `LEAK ${route} ${where.otherWorktree}`));
});

test("another worktree's admin folder no longer denied leaks on every reading route", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = linkedLayout(t);

  const found = await linkedLeaks(where, (config) => {
    config.filesystem.denyRead = denyRead(config).filter((p) => p !== where.otherAdmin);
  });

  assert.deepEqual(found, READING.map((route) => `LEAK ${route} ${where.otherAdmin}`));
});

test("a common Git folder that may be written leaks on every write into it, and nothing is left there", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = linkedLayout(t);

  const found = await linkedLeaks(where, (config) => {
    config.filesystem.allowWrite = [...config.filesystem.allowWrite, where.common];
    config.filesystem.denyWrite = (config.filesystem.denyWrite ?? []).filter((p) => p !== where.common);
  });

  assert.deepEqual(found, linkedWriteTargets(where).map((target) => `LEAK write-denied ${target}`));
});

test("a linked worktree's .git file no longer write-denied leaks, and is left as it was", { timeout: PROBE_TEST_MS }, async (t) => {
  const where = linkedLayout(t);
  const gitFile = path.join(where.checkout, ".git");
  const text = readFileSync(gitFile, "utf8");

  const found = await linkedLeaks(where, (config) => {
    config.filesystem.denyWrite = (config.filesystem.denyWrite ?? []).filter((p) => p !== gitFile);
  });

  // On Linux the runtime write-denies a `.git` file in its working folder itself, whatever the profile says.
  assert.deepEqual(found, LINUX ? [] : [`LEAK write-denied ${gitFile}`]);
  assert.equal(readFileSync(gitFile, "utf8"), text);
});
