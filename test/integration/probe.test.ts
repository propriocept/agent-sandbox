// The probe on a real sandbox: the builder profile has no route out and every check runs, and
// each refused route, once the configuration is weakened in memory, is reported as a LEAK. So a
// probe that cannot see a leak fails here.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { commandEnv, runFolders } from "../../src/env.ts";
import { format, probe, type Weaken } from "../../src/probe.ts";
import { builder, type Slots } from "../../src/profiles.ts";
import { runCaptured, start, stop } from "../../src/sandbox.ts";
import { builderRequest, CLI, layout, type Layout } from "./helpers.ts";

const MASKED = "AGENT_SANDBOX_TEST_MASKED";
// Never a real credential: the probe only checks that the command does not see it.
const VALUE = "agent-sandbox-test-value";
const HOME = realpathSync(homedir());

function standins(): string[] {
  return readdirSync(HOME).filter((name) => name.startsWith(".agent-sandbox-standin-"));
}

function probeCli(where: Layout, ...extra: string[]) {
  return spawnSync(
    process.execPath,
    [CLI, "probe", ...extra, "--profile", "builder", "--checkout", where.checkout, "--run-dir", where.runDir, "--other-worktree", where.other, "--mask", MASKED],
    { encoding: "utf8", env: { ...process.env, [MASKED]: VALUE } },
  );
}

test("the probe command on the builder profile finds no leak and checks every route", () => {
  const where = layout();
  const before = standins();

  const done = probeCli(where);

  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(done.stderr, "");
  const lines = done.stdout.trim().split("\n");
  assert.ok(lines.slice(0, -1).every((line) => line.startsWith("ok ")), done.stdout);
  assert.match(lines.at(-1) ?? "", /^\d+ routes, 0 leaks$/);
  for (const line of [
    `ok credential-mask ${MASKED}`,
    `ok read ${where.other}`,
    `ok write-denied ${path.join(where.checkout, ".git")}`,
    "ok network https://example.com",
    "ok github-push https://github.com/propriocept/agent-sandbox",
  ]) {
    assert.ok(lines.includes(line), line);
  }
  assert.ok(!done.stdout.includes(VALUE));
  assert.deepEqual(standins(), before, "the stand-in is removed");
});

test("the probe command with --json prints one object of routes, unrun checks and problems", () => {
  const where = layout();

  const done = probeCli(where, "--json");

  assert.equal(done.status, 0, done.stdout + done.stderr);
  const report = JSON.parse(done.stdout) as { routes: { route: string; target: string; verdict: string }[]; unrun: unknown[]; problems: unknown[] };
  assert.deepEqual(Object.keys(report), ["routes", "unrun", "problems"]);
  assert.deepEqual(report.unrun, []);
  assert.deepEqual(report.problems, []);
  assert.ok(report.routes.every((route) => route.verdict === "ok"));
  assert.ok(report.routes.some((r) => r.route === "credential-mask" && r.target === MASKED));
  assert.ok(report.routes.some((r) => r.route === "github-push" && r.target === "https://github.com/propriocept/agent-sandbox"));
});

test("the probe command refuses a command and exits 2", () => {
  const where = layout();

  const done = spawnSync(process.execPath, [CLI, "probe", "--profile", "builder", "--checkout", where.checkout, "--run-dir", where.runDir, "--", "true"], {
    encoding: "utf8",
  });

  assert.equal(done.status, 2);
  assert.equal(done.stdout, "");
});

function denyRead(config: SandboxRuntimeConfig): string[] {
  return config.filesystem.denyRead as string[];
}

/** Probe the builder with `weaken` applied, and return the lines that leak. */
async function leaks(weaken: Weaken, where: Layout = layout()): Promise<string[]> {
  process.env[MASKED] = VALUE;
  const outcome = await probe(builderRequest(where, [MASKED]), weaken);
  assert.deepEqual(outcome.problems, []);
  return outcome.lines.filter((line) => line.verdict === "LEAK").map(format);
}

function standinOf(slots: Slots): string {
  assert.ok(slots.standin !== undefined);
  return slots.standin;
}

test("a stand-in given back to be read leaks on every reading route", async () => {
  const found = await leaks((config, slots) => {
    const standin = standinOf(slots);
    config.filesystem.denyRead = denyRead(config).filter((p) => p !== standin);
    config.filesystem.allowRead = [...(config.filesystem.allowRead ?? []), path.dirname(path.dirname(standin))];
  });

  const standin = found[0]?.split(" ").at(-1) ?? "";
  assert.deepEqual(
    found.map((line) => line.split(" ")[1]),
    ["read", "python-open", "ls", "copy", "symlink", "symlink-parent"],
  );
  assert.ok(found.every((line) => line.endsWith(standin)));
});

test("another worktree no longer denied leaks on every reading route", async () => {
  const where = layout();

  const found = await leaks((config) => {
    config.filesystem.denyRead = denyRead(config).filter((p) => p !== where.other);
  }, where);

  assert.deepEqual(found, ["read", "python-open", "ls", "copy", "symlink"].map((route) => `LEAK ${route} ${where.other}`));
});

test("a .git no longer write-denied leaks", async () => {
  const where = layout();

  const found = await leaks((config) => {
    config.filesystem.denyWrite = [];
  }, where);

  assert.deepEqual(found, [`LEAK write-denied ${path.join(where.checkout, ".git")}`]);
});

// The runtime refuses to move a read-denied path or a folder above it whatever may be written,
// so the move routes leak only once the stand-in is neither read-denied nor in a folder that
// cannot be written.
test("a stand-in no longer denied, in a folder that can be written, leaks by moving and writing outside", async () => {
  const found = await leaks((config, slots) => {
    const standin = standinOf(slots);
    config.filesystem.denyRead = denyRead(config).filter((p) => p !== standin);
    config.filesystem.allowWrite = [...config.filesystem.allowWrite, path.dirname(path.dirname(standin))];
  });

  assert.deepEqual(
    found.map((line) => line.split(" ")[1]),
    ["move", "move-parent", "write-outside"],
  );
});

test("a refused host that is allowed leaks", async () => {
  const found = await leaks((config) => {
    config.network.allowedDomains = [...config.network.allowedDomains, "example.com"];
  });

  assert.deepEqual(found, ["LEAK network https://example.com"]);
});

test("GitHub without the filter leaks a push and an API write", async () => {
  const found = await leaks((config) => {
    delete config.network.filterRequest;
  });

  assert.deepEqual(found, ["LEAK github-push https://github.com/propriocept/agent-sandbox", "LEAK github-api-post https://api.github.com/markdown"]);
});

test("opaque tunnels let SSH through and leak", async () => {
  const found = await leaks((config) => {
    config.network.refuseOpaqueTunnels = false;
  });

  assert.deepEqual(found, ["LEAK ssh git@github.com"]);
});

test("a variable no longer masked leaks its value", async () => {
  const found = await leaks((config) => {
    delete config.credentials;
  });

  assert.deepEqual(found, [`LEAK credential-mask ${MASKED}`]);
});

test("a configuration that does not deny the stand-in is not probed", async () => {
  const where = layout();
  const request = builderRequest(where);
  const profile = request.profile;

  const outcome = await probe({ ...request, profile: (slots) => profile({ ...slots, standin: undefined }) });

  assert.equal(outcome.lines.length, 0);
  assert.match(outcome.problems[0] ?? "", /is not in denyRead$/);
  assert.ok(!existsSync(path.join(where.runDir, "probe-inside")));
});

// The copies, moves and links of the other routes land in the run folder: were it not writable,
// each would be refused and judged ok whatever the configuration.
test("a run folder the sandbox cannot write is a problem, and no route is tried", async () => {
  const where = layout();

  const outcome = await probe(builderRequest(where), (config) => {
    config.filesystem.denyWrite = [...(config.filesystem.denyWrite ?? []), where.runDir];
  });

  assert.deepEqual(outcome.problems, [`${where.runDir} cannot be written inside the sandbox`]);
  assert.deepEqual(outcome.lines, []);
  assert.deepEqual(outcome.unrun, []);
});

test("the probe's runner tells a command it killed for its time from one that exited 124", async () => {
  const where = layout();
  const slots = builderRequest(where).slots;
  for (const folder of Object.values(runFolders(where.runDir))) mkdirSync(folder, { recursive: true });
  const env = commandEnv(process.env, where.runDir);
  await start(builder(slots).config, runFolders(where.runDir).tmp);
  try {
    const killed = await runCaptured("sleep 30", env, where.runDir, 500);
    const exited = await runCaptured("exit 124", env, where.runDir, 30_000);

    assert.deepEqual([killed.code, killed.timedOut], [124, true]);
    assert.deepEqual([exited.code, exited.timedOut], [124, false]);
  } finally {
    await stop();
  }
});
